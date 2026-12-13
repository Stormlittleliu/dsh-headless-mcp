import assert from "node:assert/strict";
import { test } from "node:test";

import { hasDurableQueuedInput, projectDesktopTurn } from "../turn-result.mjs";

function ev(seq, type, data, extra = {}) {
  return { seq, type, data, ...extra };
}

function user(seq, rpcId, text = "task") {
  return ev(seq, "user/message", {
    id: `user-${seq}`,
    role: "user",
    source: { kind: "user", rpcId },
    content: [{ type: "text", text }],
  });
}

function legacyUser(seq, text = "typed in the desktop") {
  return ev(seq, "user/message", {
    id: `legacy-${seq}`,
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text }],
  });
}

function injection(seq, text = "Current runtime context") {
  return ev(seq, "user/message", {
    id: `injection-${seq}`,
    role: "user",
    source: { kind: "runtime-context", form: "snapshot" },
    content: [{ type: "text", text }],
  });
}

function assistant(seq, turn, blocks) {
  return ev(seq, "assistant/message", {
    turn,
    step: 1,
    message: {
      id: `assistant-${seq}`,
      role: "assistant",
      source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" },
      content: blocks,
    },
    stream: [],
  });
}

function text(value) {
  return { type: "text", text: value };
}

function toolCall() {
  return {
    type: "tool-call",
    id: "call-1",
    name: "pwsh",
    arguments: "{}",
  };
}

function completedTurn(turn, reason = { kind: "completed" }) {
  return ev(100 + turn, "turn/end", { turn, reason });
}

function singleTurn({ turn = 1, admission = "rpc-1", blocks = [text("done")], reason } = {}) {
  return [
    ev(1, "turn/start", { turn }),
    user(2, admission),
    assistant(3, turn, blocks),
    reason === undefined ? completedTurn(turn) : ev(4, "turn/end", { turn, reason }),
  ];
}

test("projects adjacent turns using their own boundaries", () => {
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-first", "first task"),
    assistant(3, 1, [text("first report")]),
    ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ev(5, "turn/start", { turn: 2 }),
    user(6, "rpc-second", "second task"),
    assistant(7, 2, [text("second report")]),
    ev(8, "turn/end", { turn: 2, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-first"), {
    state: "completed",
    turn: 1,
    report: "first report",
  });
  assert.deepEqual(projectDesktopTurn(events, "rpc-second"), {
    state: "completed",
    turn: 2,
    report: "second report",
  });
  assert.deepEqual(projectDesktopTurn(events, "rpc-missing"), { state: "unknown" });
});

test("ignores legacy desktop users, other rpc ids, and synthetic context", () => {
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    legacyUser(2),
    assistant(3, 1, [text("legacy report")]),
    ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ev(5, "turn/start", { turn: 2 }),
    user(6, "rpc-target", "target task"),
    injection(7),
    assistant(8, 2, [text("target report")]),
    ev(9, "turn/end", { turn: 2, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-target"), {
    state: "completed",
    turn: 2,
    report: "target report",
  });
  assert.deepEqual(projectDesktopTurn(events, "rpc-absent"), { state: "unknown" });
});

test("an active matched turn is running even when intermediate output exists", () => {
  const events = [
    ev(1, "turn/start", { turn: 3 }),
    user(2, "rpc-live"),
    assistant(3, 3, [text("intermediate thought"), toolCall()]),
    assistant(4, 3, [text("still working")]),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-live"), {
    state: "running",
    turn: 3,
  });
});

test("completed uses only the latest textual assistant settlement", () => {
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    assistant(3, 1, [text("intermediate")]),
    assistant(4, 1, [text("final report")]),
    ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-1"), {
    state: "completed",
    turn: 1,
    report: "final report",
  });
});

test("a latest assistant with tool calls fails with NO_REPORT and never falls back", () => {
  const withTool = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    assistant(3, 1, [text("intermediate")]),
    assistant(4, 1, [text("partial"), toolCall()]),
    ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(withTool, "rpc-1"), {
    state: "failed",
    turn: 1,
    reason: "NO_REPORT",
  });

  const onlyTool = singleTurn({ blocks: [toolCall()] });
  assert.deepEqual(projectDesktopTurn(onlyTool, "rpc-1"), {
    state: "failed",
    turn: 1,
    reason: "NO_REPORT",
  });
});

test("completed without textual report fails with NO_REPORT", () => {
  assert.deepEqual(projectDesktopTurn(singleTurn({ blocks: [] }), "rpc-1"), {
    state: "failed",
    turn: 1,
    reason: "NO_REPORT",
  });
  assert.deepEqual(
    projectDesktopTurn(singleTurn({ blocks: [{ type: "reasoning", text: "hidden" }] }), "rpc-1"),
    { state: "failed", turn: 1, reason: "NO_REPORT" },
  );
  assert.deepEqual(projectDesktopTurn(singleTurn({ blocks: [text("   \n")] }), "rpc-1"), {
    state: "failed",
    turn: 1,
    reason: "NO_REPORT",
  });
});

test("dual ordinary user input in one turn is a conflict", () => {
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    user(3, "rpc-other"),
    assistant(4, 1, [text("ambiguous")]),
    ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-1"), { state: "conflict" });
  assert.deepEqual(projectDesktopTurn(events, "rpc-other"), { state: "conflict" });
});

test("duplicate exact admissions and duplicate sequence positions conflict", () => {
  const duplicateAdmission = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    user(3, "rpc-1"),
    ev(4, "turn/end", { turn: 1, reason: { kind: "aborted" } }),
  ];
  assert.deepEqual(projectDesktopTurn(duplicateAdmission, "rpc-1"), {
    state: "conflict",
  });

  const duplicateSeq = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    assistant(3, 1, [text("one")]),
    assistant(3, 1, [text("two")]),
  ];
  assert.deepEqual(projectDesktopTurn(duplicateSeq, "rpc-1"), {
    state: "conflict",
  });
});

test("terminal failures use only allowlisted native reasons", () => {
  const reasons = ["aborted", "blocked", "error", "max-tokens", "interrupted", "forked"];
  for (const kind of reasons) {
    const events = singleTurn({ reason: { kind } });
    assert.deepEqual(projectDesktopTurn(events, "rpc-1"), {
      state: "failed",
      turn: 1,
      reason: kind,
    });
  }

  assert.deepEqual(
    projectDesktopTurn(singleTurn({ reason: { kind: "something-new" } }), "rpc-1"),
    { state: "failed", turn: 1, reason: "UNKNOWN_END" },
  );
  assert.deepEqual(projectDesktopTurn(singleTurn({ reason: {} }), "rpc-1"), {
    state: "failed",
    turn: 1,
    reason: "UNKNOWN_END",
  });
  const projected = projectDesktopTurn(singleTurn({ reason: { kind: "error" } }), "rpc-1");
  assert.equal(Object.hasOwn(projected, "error"), false);
});

test("queued evidence folds target, start, removedCount, and inserted", () => {
  const target = {
    id: "queued-target",
    role: "user",
    source: { kind: "user", rpcId: "rpc-queued" },
    content: [{ type: "text", text: "queued" }],
  };
  const other = {
    id: "queued-other",
    role: "user",
    source: { kind: "runtime-context", form: "snapshot" },
    content: [{ type: "text", text: "context" }],
  };

  const stillQueued = [
    ev(1, "agent/inbox/spliced", {
      target: "next-turn",
      start: 0,
      inserted: [other],
    }),
    ev(2, "agent/inbox/spliced", {
      target: "next-turn",
      start: 1,
      inserted: [target],
    }),
    ev(3, "agent/inbox/spliced", {
      target: "next-turn",
      start: 0,
      removedCount: 1,
      inserted: [],
    }),
  ];
  assert.deepEqual(projectDesktopTurn(stillQueued, "rpc-queued"), {
    state: "queued",
  });

  const removed = [
    ev(1, "agent/inbox/spliced", {
      target: "next-turn",
      start: 0,
      inserted: [target],
    }),
    ev(2, "agent/inbox/spliced", {
      target: "next-turn",
      start: 0,
      removedCount: 1,
      inserted: [],
    }),
  ];
  assert.deepEqual(projectDesktopTurn(removed, "rpc-queued"), {
    state: "unknown",
    reason: "ADMISSION_UNCONFIRMED",
  });

  assert.deepEqual(projectDesktopTurn([], "rpc-queued"), { state: "unknown" });
});

test("orders events by sequence, never by time", () => {
  const events = [
    ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }, { time: 1 }),
    ev(2, "user/message", {
      id: "u",
      role: "user",
      source: { kind: "user", rpcId: "rpc-order" },
      content: [{ type: "text", text: "task" }],
    }, { time: 9 }),
    ev(1, "turn/start", { turn: 1 }, { time: 8 }),
    ev(3, "assistant/message", {
      turn: 1,
      step: 1,
      message: {
        id: "a",
        role: "assistant",
        source: { kind: "model", provider: "p", model: "m" },
        content: [text("ordered report")],
      },
      stream: [],
    }, { time: 2 }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-order"), {
    state: "completed",
    turn: 1,
    report: "ordered report",
  });
});

test("bounds the report by its escaped JSON size without splitting multibyte code points", () => {
  const huge = `prefix:${"😀漢".repeat(4000)}`;
  const events = singleTurn({ blocks: [text(huge)] });
  const projected = projectDesktopTurn(events, "rpc-1");

  assert.equal(projected.state, "completed");
  assert.equal(projected.turn, 1);
  assert.ok(projected.report.startsWith("prefix:"));
  assert.ok(projected.report.length < huge.length);
  assert.ok(Buffer.byteLength(JSON.stringify(projected.report), "utf8") <= 4096);

  for (const character of projected.report) {
    const codePoint = character.codePointAt(0);
    assert.ok(codePoint < 0xd800 || codePoint > 0xdfff);
  }
});

test("malformed user input inside the matched turn is conservative", () => {
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    user(2, "rpc-1"),
    ev(3, "user/message", {
      id: "malformed",
      role: "user",
      content: [{ type: "text", text: "no source" }],
    }),
    ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(projectDesktopTurn(events, "rpc-1"), { state: "conflict" });

  const malformedTarget = [
    ev(1, "turn/start", { turn: 1 }),
    ev(2, "user/message", {
      id: "malformed-target",
      role: "user",
      source: { kind: "user", rpcId: "rpc-1" },
    }),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];
  assert.deepEqual(projectDesktopTurn(malformedTarget, "rpc-1"), {
    state: "conflict",
  });
});

function queuedUser(id, rpcId) {
  return {
    id,
    role: "user",
    source: { kind: "user", rpcId },
    content: [{ type: "text", text: "queued" }],
  };
}

function queuedContext(id) {
  return {
    id,
    role: "user",
    source: { kind: "runtime-context", form: "snapshot" },
    content: [{ type: "text", text: "context" }],
  };
}

function splice(seq, target, { start = 0, removedCount, inserted = [] } = {}) {
  const data = { target, start, inserted };
  if (removedCount !== undefined) data.removedCount = removedCount;
  return ev(seq, "agent/inbox/spliced", data);
}

test("hasDurableQueuedInput reports an inserted then removed input as empty", () => {
  const target = queuedUser("queued-target", "rpc-queued");
  const insert = splice(1, "next-turn", { inserted: [target] });
  const remove = splice(2, "next-turn", { removedCount: 1 });

  assert.equal(hasDurableQueuedInput([insert, remove]), false);
  // Sequence, not array position, decides whether the input is outstanding.
  assert.equal(hasDurableQueuedInput([remove, insert]), false);
});

test("hasDurableQueuedInput tracks multiple ids across both queue targets", () => {
  const first = queuedUser("first", "rpc-first");
  const second = queuedUser("second", "rpc-second");
  const events = [
    splice(1, "next-turn", { inserted: [first] }),
    splice(2, "next-step", { inserted: [second] }),
    splice(3, "next-turn", { removedCount: 1 }),
  ];

  assert.equal(hasDurableQueuedInput(events), true);
  assert.equal(
    hasDurableQueuedInput([...events, splice(4, "next-step", { removedCount: 1 })]),
    false,
  );
});

test("hasDurableQueuedInput ignores synthetic context and empty history", () => {
  assert.equal(hasDurableQueuedInput([]), false);
  assert.equal(
    hasDurableQueuedInput([
      splice(1, "next-turn", { inserted: [queuedContext("context")] }),
      splice(2, "next-step", { inserted: [queuedContext("more-context")] }),
    ]),
    false,
  );
});

test("hasDurableQueuedInput fails closed on malformed or ambiguous history", () => {
  const ordinary = queuedUser("ordinary", "rpc-1");

  assert.equal(hasDurableQueuedInput(undefined), true);
  assert.equal(hasDurableQueuedInput(null), true);
  assert.equal(hasDurableQueuedInput({ events: [] }), true);
  assert.equal(hasDurableQueuedInput([ev(1, "agent/inbox/spliced", null)]), true);
  assert.equal(
    hasDurableQueuedInput([splice(1, "next-turn", { inserted: "not-an-array" })]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([splice(1, "next-turn", { start: 1, inserted: [ordinary] })]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([splice(1, "next-turn", { removedCount: 1 })]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([ev(undefined, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [] })]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([
      splice(1, "next-turn", { inserted: [ordinary] }),
      splice(1, "next-turn", { removedCount: 1 }),
    ]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([
      splice(1, "next-turn", { inserted: [{ id: "no-source", role: "user" }] }),
    ]),
    true,
  );
  assert.equal(
    hasDurableQueuedInput([
      splice(1, "next-turn", {
        inserted: [{ id: "bad-source", role: "user", source: null }],
      }),
    ]),
    true,
  );
});
