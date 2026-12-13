/**
 * Project one desktop execution request from native DSH 0.2.2-rc.1 Session
 * observation events.
 *
 * The caller passes the complete observation plus the exact prefixed rpc id
 * used for the client run. This module is read-only: it never mutates events,
 * never sends work, and never retries or falls back.
 */

const MAX_REPORT_JSON_BYTES = 4096;

const RELEVANT_EVENT_TYPES = new Set([
  "agent/inbox/spliced",
  "assistant/message",
  "turn/end",
  "turn/start",
  "user/message",
]);

const NATIVE_FAILURE_REASONS = new Set([
  "aborted",
  "blocked",
  "error",
  "forked",
  "interrupted",
  "max-tokens",
]);

const QUEUE_TARGETS = new Set(["next-turn", "next-step"]);

const CONFLICT = Object.freeze({ state: "conflict" });
const UNKNOWN = Object.freeze({ state: "unknown" });
const ADMISSION_UNCONFIRMED = Object.freeze({
  state: "unknown",
  reason: "ADMISSION_UNCONFIRMED",
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSequence(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function positiveTurn(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function turnOf(event) {
  if (!isPlainObject(event.data)) return undefined;
  return positiveTurn(event.data.turn);
}

function sourceOf(message) {
  return isPlainObject(message) ? message.source : undefined;
}

function isTargetMessage(message, rpcId) {
  const source = sourceOf(message);
  return (
    isPlainObject(source) &&
    source.kind === "user" &&
    source.rpcId === rpcId
  );
}

function targetRpcIdOf(event) {
  if (event.type !== "user/message" || !isPlainObject(event.data)) {
    return undefined;
  }
  const source = event.data.source;
  if (!isPlainObject(source)) return undefined;
  return source.rpcId;
}

/**
 * Bound a report so `JSON.stringify(report)` is at most 4096 UTF-8 bytes.
 * Iteration is by code point so a surrogate pair is never split.
 *
 * @param {string} report
 * @returns {string}
 */
function boundReport(report) {
  const whole = JSON.stringify(report);
  if (Buffer.byteLength(whole, "utf8") <= MAX_REPORT_JSON_BYTES) return report;

  let output = "";
  let bytes = 2; // opening and closing quotes
  for (const character of report) {
    const encoded = JSON.stringify(character);
    const add = Buffer.byteLength(encoded, "utf8") - 2;
    if (bytes + add > MAX_REPORT_JSON_BYTES) break;
    output += character;
    bytes += add;
  }
  return output;
}

function failed(turn, reason) {
  return { state: "failed", turn, reason };
}

function collectReport(latestAssistant) {
  if (!isPlainObject(latestAssistant) || !isPlainObject(latestAssistant.data)) {
    return undefined;
  }
  const message = latestAssistant.data.message;
  if (!isPlainObject(message) || !Array.isArray(message.content)) {
    return undefined;
  }

  const text = [];
  for (const block of message.content) {
    if (!isPlainObject(block)) return undefined;
    if (block.type === "tool-call") return undefined;
    if (block.type === "text") {
      if (typeof block.text !== "string") return undefined;
      text.push(block.text);
    }
  }

  const report = text.join("\n");
  if (report.trim().length === 0) return undefined;
  return boundReport(report);
}

/**
 * Fold native inbox splice events into the durable pending-input queues.
 *
 * Returns the two queues plus every message ever observed in a splice, so a
 * caller can tell a removed target from one that was never seen. A malformed
 * history cannot be trusted and callers fail closed (`malformed: true`).
 */
function foldInboxQueues(list) {
  const queues = new Map([
    ["next-turn", []],
    ["next-step", []],
  ]);
  const seen = new Set();

  for (const event of list) {
    if (event.type !== "agent/inbox/spliced") continue;
    const data = event.data;
    if (!isPlainObject(data)) return { malformed: true };
    if (!QUEUE_TARGETS.has(data.target)) continue;

    const queue = queues.get(data.target);
    const start = data.start;
    const removedCount = data.removedCount === undefined ? 0 : data.removedCount;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(removedCount) ||
      removedCount < 0 ||
      !Array.isArray(data.inserted) ||
      start > queue.length ||
      removedCount > queue.length - start
    ) {
      return { malformed: true };
    }

    for (const message of queue.slice(start, start + removedCount)) {
      seen.add(message);
    }
    for (const message of data.inserted) {
      seen.add(message);
    }
    queue.splice(start, removedCount, ...data.inserted);
  }

  return { queues, seen, malformed: false };
}

/**
 * Replay the durable pending-input queues from splice events. A request that
 * is still present in either queue is queued; one that was observed and then
 * removed without a durable user entry is unknown with ADMISSION_UNCONFIRMED.
 */
function projectQueued(list, rpcId) {
  const folded = foldInboxQueues(list);
  if (folded.malformed) return { ...CONFLICT };

  for (const queue of folded.queues.values()) {
    if (queue.some((message) => isTargetMessage(message, rpcId))) {
      return { state: "queued" };
    }
  }
  for (const message of folded.seen) {
    if (isTargetMessage(message, rpcId)) return { ...ADMISSION_UNCONFIRMED };
  }
  return { ...UNKNOWN };
}

/**
 * Whether the durable pending-input queues hold any outstanding ordinary user
 * input, or whether their history is malformed or ambiguous.
 *
 * Native DSH 0.2.2-rc.1 can report `queue: null, active: false` for a cold
 * session even while durable inputs are queued, so consumers fail closed on
 * `true`. Synthetic runtime-context entries never count as user work, and an
 * empty history is false.
 *
 * @param {unknown} events native DSH Session observation events.
 * @returns {boolean}
 */
export function hasDurableQueuedInput(events) {
  if (!Array.isArray(events)) return true;

  const list = [];
  for (const event of events) {
    if (!isPlainObject(event)) continue;
    if (event.type !== "agent/inbox/spliced") continue;
    if (!isSequence(event.seq)) return true;
    list.push(event);
  }
  list.sort((left, right) => left.seq - right.seq);

  // Duplicate queue sequence positions make the splice order ambiguous.
  for (let index = 1; index < list.length; index += 1) {
    if (list[index - 1].seq === list[index].seq) return true;
  }

  const folded = foldInboxQueues(list);
  if (folded.malformed) return true;

  for (const queue of folded.queues.values()) {
    for (const message of queue) {
      if (!isPlainObject(message)) return true;
      const source = message.source;
      if (!isPlainObject(source) || typeof source.kind !== "string") return true;
      if (source.kind === "user") return true;
    }
  }
  return false;
}

/**
 * Project one exact target admission through its containing turn.
 */
function projectAdmission(list, admission, rpcId) {
  const admissionSeq = admission.seq;

  // The latest turn/start before the admission owns the admission. Validate
  // every turn boundary encountered on the way so a malformed boundary cannot
  // silently select the wrong turn.
  let start;
  for (const event of list) {
    if (event.seq >= admissionSeq) break;
    if (event.type === "turn/start") {
      const turn = turnOf(event);
      if (turn === undefined) return { ...CONFLICT };
      start = { event, turn };
    } else if (event.type === "turn/end") {
      if (turnOf(event) === undefined) return { ...CONFLICT };
    }
  }
  if (start === undefined) return { ...CONFLICT };
  const turn = start.turn;

  // An ending for the selected turn cannot precede the admission it owns.
  for (const event of list) {
    if (event.seq <= start.event.seq) continue;
    if (event.seq >= admissionSeq) break;
    if (event.type === "turn/end" && turnOf(event) === turn) {
      return { ...CONFLICT };
    }
  }

  // Find the first later turn/start and this turn's ending. A later start may
  // follow a valid ending, but never precede or replace it.
  let end;
  let laterStart;
  for (const event of list) {
    if (event.seq <= admissionSeq) continue;
    if (event.type === "turn/start") {
      if (turnOf(event) === undefined) return { ...CONFLICT };
      laterStart = event;
      break;
    }
    if (event.type === "turn/end") {
      const endedTurn = turnOf(event);
      if (endedTurn === undefined || endedTurn !== turn) return { ...CONFLICT };
      if (end !== undefined) return { ...CONFLICT };
      end = event;
    }
  }
  if (laterStart !== undefined && end === undefined) {
    return { ...CONFLICT };
  }

  // Exactly one ordinary user input (source kind "user") must be present in
  // this turn, and it is the target admission. Synthetic runtime-context and
  // other non-user sources are ignored; malformed user messages are not.
  const spanEnd = end === undefined ? Infinity : end.seq;
  let ordinaryInputs = 0;
  for (const event of list) {
    if (event.seq <= start.event.seq) continue;
    if (event.seq >= spanEnd) break;
    if (event.type !== "user/message") continue;
    const data = event.data;
    const source = isPlainObject(data) ? data.source : undefined;
    if (!isPlainObject(source) || typeof source.kind !== "string") {
      return { ...CONFLICT };
    }
    if (source.kind === "user") ordinaryInputs += 1;
  }
  if (ordinaryInputs !== 1) return { ...CONFLICT };

  if (end === undefined) {
    return { state: "running", turn };
  }

  const reason = isPlainObject(end.data) ? end.data.reason : undefined;
  if (!isPlainObject(reason) || typeof reason.kind !== "string") {
    return failed(turn, "UNKNOWN_END");
  }
  if (reason.kind !== "completed") {
    return failed(
      turn,
      NATIVE_FAILURE_REASONS.has(reason.kind) ? reason.kind : "UNKNOWN_END",
    );
  }

  // Only the latest assistant settlement in the turn is a candidate final.
  // Earlier steps (including intermediate text) are never returned.
  let latestAssistant;
  for (const event of list) {
    if (event.seq <= admissionSeq) continue;
    if (event.seq >= end.seq) break;
    if (event.type === "assistant/message") latestAssistant = event;
  }

  const report = collectReport(latestAssistant);
  if (report === undefined) return failed(turn, "NO_REPORT");
  return { state: "completed", turn, report };
}

/**
 * Project a request from native Session observation events.
 *
 * @param {unknown} events native DSH Session observation events.
 * @param {string} rpcId exact prefixed rpc id used by the client run.
 * @returns {{state: string, turn?: number, reason?: string, report?: string}}
 */
export function projectDesktopTurn(events, rpcId) {
  if (!Array.isArray(events)) return { ...UNKNOWN };
  if (typeof rpcId !== "string" || rpcId.length === 0) return { ...UNKNOWN };

  const list = [];
  for (const event of events) {
    if (!isPlainObject(event)) continue;
    if (!RELEVANT_EVENT_TYPES.has(event.type)) continue;
    if (!isSequence(event.seq)) return { ...CONFLICT };
    list.push(event);
  }
  list.sort((left, right) => left.seq - right.seq);

  // Sequence is authoritative. A duplicate position makes ordering ambiguous.
  for (let index = 1; index < list.length; index += 1) {
    if (list[index - 1].seq === list[index].seq) return { ...CONFLICT };
  }

  // Duplicate turn boundaries are never produced by native DSH and make the
  // containing turn ambiguous, so fail closed before selecting one.
  const startedTurns = new Set();
  const endedTurns = new Set();
  for (const event of list) {
    if (event.type === "turn/start") {
      const turn = turnOf(event);
      if (turn === undefined || startedTurns.has(turn)) return { ...CONFLICT };
      startedTurns.add(turn);
    } else if (event.type === "turn/end") {
      const turn = turnOf(event);
      if (turn === undefined || endedTurns.has(turn)) return { ...CONFLICT };
      endedTurns.add(turn);
    }
  }

  // Every event carrying the target rpc id must be a well-formed ordinary user
  // admission. More than one is a correlated conflict.
  const admissions = [];
  for (const event of list) {
    if (event.type !== "user/message") continue;
    if (targetRpcIdOf(event) !== rpcId) continue;
    const source = event.data.source;
    if (source.kind !== "user" || !Array.isArray(event.data.content)) {
      return { ...CONFLICT };
    }
    admissions.push(event);
  }
  if (admissions.length > 1) return { ...CONFLICT };

  if (admissions.length === 1) {
    return projectAdmission(list, admissions[0], rpcId);
  }
  return projectQueued(list, rpcId);
}
