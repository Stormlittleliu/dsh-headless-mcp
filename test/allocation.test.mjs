import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  AllocationError,
  allocateTask,
  nextAttempt,
  readyTasks,
  retryPlan,
  validateTaskGraph,
} from "../src/allocation.mjs";

function node(id, extra = {}) {
  return { id, task: `do ${id}`, ...extra };
}

function codes(result) {
  return result.issues.map((issue) => issue.code);
}

test("explicit command request returns an immediate immutable plan without a model", async () => {
  let judgeCalls = 0;
  const result = await allocateTask(
    { kind: "command", commandId: "build:unit", readRoots: ["src"], writeRoots: [] },
    { judge: () => { judgeCalls += 1; throw new Error("judge must not run"); } },
  );

  assert.equal(result.ok, true);
  assert.equal(result.status, "planned");
  assert.equal(result.kind, "command");
  assert.equal(result.model, false);
  assert.equal(judgeCalls, 0);
  assert.equal(result.plan.mode, "command");
  assert.deepEqual(result.plan.ready, ["build:unit"]);
  assert.deepEqual(result.plan.batches, [["build:unit"]]);

  const job = result.plan.jobs[0];
  assert.equal(job.id, "build:unit");
  assert.deepEqual(job.operation, { kind: "command", commandId: "build:unit" });
  assert.deepEqual(job.readRoots, ["src"]);
  assert.deepEqual(job.writeRoots, []);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(job), true);
  assert.throws(() => {
    job.operation.commandId = "other";
  }, TypeError);
});

test("isolated task request returns a supervision plan", async () => {
  const result = await allocateTask({
    kind: "task",
    id: "fix-one",
    task: "Fix one isolated issue.",
    permission: "workspace-write",
    readRoots: ["src/core.mjs"],
    writeRoots: ["src/core.mjs"],
  });

  assert.equal(result.ok, true);
  assert.equal(result.kind, "task");
  assert.equal(result.plan.mode, "supervision");
  assert.deepEqual(result.plan.supervision, { isolated: true, jobId: "fix-one" });
  assert.deepEqual(result.plan.ready, ["fix-one"]);
  assert.equal(result.plan.jobs[0].operation.kind, "task");
  assert.equal(result.plan.jobs[0].operation.task, "Fix one isolated issue.");
  assert.equal(result.plan.jobs[0].permission, "workspace-write");
  assert.deepEqual(result.plan.jobs[0].readRoots, ["src/core.mjs"]);
});

test("invalid typed requests fail closed with bounded-schema issues", async () => {
  const cases = [
    [{ kind: "unknown" }, "INVALID_REQUEST"],
    [{ kind: "task", task: "" }, "INVALID_TEXT"],
    [{ kind: "command", commandId: "has space" }, "INVALID_ID"],
    [{ kind: "task", task: "ok", surprise: true }, "UNKNOWN_FIELD"],
    [{ kind: "task", task: "ok", permission: "root" }, "INVALID_PERMISSION"],
    [{ kind: "task", task: "ok", readRoots: "src" }, "INVALID_ROOTS"],
  ];
  for (const [request, expected] of cases) {
    const result = await allocateTask(request);
    assert.equal(result.ok, false, JSON.stringify(request));
    assert.equal(result.status, "invalid_request");
    assert.equal(result.code, "INVALID_REQUEST");
    assert.ok(codes(result).includes(expected), `${JSON.stringify(request)} -> ${codes(result)}`);
    assert.equal(result.errors.length, result.issues.length);
  }

  const badOptions = await allocateTask({ kind: "task", task: "ok" }, { judge: "not-a-function" });
  assert.equal(badOptions.status, "invalid_request");
  assert.ok(codes(badOptions).includes("INVALID_OPTIONS"));
});

test("validateTaskGraph normalizes an immutable DAG with roots, order, and batches", () => {
  const nodes = [
    node("a", { readRoots: ["src/a"], writeRoots: ["src/a"] }),
    node("b", { dependsOn: ["a"], writeRoots: ["src/b"] }),
    node("c", { writeRoots: ["src/c"] }),
    node("d", { dependsOn: ["b", "c"], writeRoots: ["src/d"] }),
  ];
  const graph = validateTaskGraph(nodes);

  assert.equal(graph.valid, true);
  assert.deepEqual(graph.errors, []);
  assert.deepEqual(graph.roots, ["a", "c"]);
  assert.deepEqual(graph.order, ["a", "c", "b", "d"]);
  assert.deepEqual(graph.batches, [["a", "c"], ["b"], ["d"]]);
  assert.deepEqual(graph.nodes[0].readRoots, ["src/a"]);
  assert.equal(graph.nodes[1].dependsOn[0], "a");
  assert.deepEqual(graph.nodes[1].operation, { kind: "task", task: "do b" });
  assert.equal(graph.graph.nodes, graph.nodes);
  assert.equal(Object.isFrozen(graph), true);
  assert.equal(Object.isFrozen(graph.nodes), true);
  assert.equal(Object.isFrozen(graph.nodes[0].dependsOn), true);

  nodes[0].task = "mutated after validation";
  assert.equal(graph.nodes[0].operation.task, "do a");
});

test("graph validation rejects duplicate ids, unknown dependencies, self edges, and cycles", () => {
  const duplicate = validateTaskGraph([node("a"), node("a")]);
  assert.equal(duplicate.valid, false);
  assert.ok(codes(duplicate).includes("DUPLICATE_NODE_ID"));
  assert.equal(duplicate.nodes, null);

  const unknown = validateTaskGraph([node("a", { dependsOn: ["missing"] })]);
  assert.equal(unknown.valid, false);
  assert.ok(codes(unknown).includes("UNKNOWN_DEPENDENCY"));

  const self = validateTaskGraph([node("a", { dependsOn: ["a"] })]);
  assert.equal(self.valid, false);
  assert.ok(codes(self).includes("DEPENDENCY_SELF"));

  const cycle = validateTaskGraph([
    node("a", { dependsOn: ["b"] }),
    node("b", { dependsOn: ["a"] }),
  ]);
  assert.equal(cycle.valid, false);
  assert.ok(codes(cycle).includes("DEPENDENCY_CYCLE"));
  assert.match(cycle.errors.join("; "), /a -> b -> a|b -> a -> b/);

  const ambiguous = validateTaskGraph([{ id: "a", task: "x", commandId: "y" }]);
  assert.equal(ambiguous.valid, false);
  assert.ok(codes(ambiguous).includes("AMBIGUOUS_OPERATION"));

  assert.equal(validateTaskGraph([]).valid, false);
  assert.equal(validateTaskGraph(null).valid, false);
});

test("overlapping lexical write roots require a dependency path ordering", () => {
  const conflict = validateTaskGraph([
    node("left", { writeRoots: [path.join("src", "shared")] }),
    node("right", { writeRoots: [path.join("src", "shared", "child")] }),
  ]);
  assert.equal(conflict.valid, false);
  assert.ok(codes(conflict).includes("WRITE_ROOT_CONFLICT"));
  assert.deepEqual(conflict.issues.find((entry) => entry.code === "WRITE_ROOT_CONFLICT").nodeIds, [
    "left",
    "right",
  ]);

  const directOrder = validateTaskGraph([
    node("left", { writeRoots: [path.join("src", "shared")] }),
    node("right", { dependsOn: ["left"], writeRoots: [path.join("src", "shared")] }),
  ]);
  assert.equal(directOrder.valid, true);

  const transitiveOrder = validateTaskGraph([
    node("a", { writeRoots: [path.join("src", "shared")] }),
    node("b", { dependsOn: ["a"], writeRoots: [path.join("src", "shared")] }),
    node("c", { dependsOn: ["b"], writeRoots: [path.join("src", "shared")] }),
  ]);
  assert.equal(transitiveOrder.valid, true);

  const disjoint = validateTaskGraph([
    node("a", { writeRoots: [path.join("src", "a")] }),
    node("b", { writeRoots: [path.join("src", "b")] }),
  ]);
  assert.equal(disjoint.valid, true);

  const readOverlap = validateTaskGraph([
    node("a", { readRoots: [path.join("src", "shared")] }),
    node("b", { writeRoots: [path.join("src", "shared")] }),
  ]);
  assert.equal(readOverlap.valid, true);
});

test("declared roots are kept exactly and are not filesystem-checked in this layer", () => {
  const declared = path.join("__dsh_no_such_directory__", "..", "not-created");
  const graph = validateTaskGraph([
    node("a", { readRoots: [declared], writeRoots: [declared] }),
  ]);
  assert.equal(graph.valid, true);
  assert.deepEqual(graph.nodes[0].readRoots, [declared]);
  assert.deepEqual(graph.nodes[0].writeRoots, [declared]);
});

test("readyTasks requires explicit independent verification and keeps independent branches moving", () => {
  const nodes = [
    node("a"),
    node("b", { dependsOn: ["a"] }),
    node("c"),
    node("d", { dependsOn: ["b"] }),
    node("e", { dependsOn: ["c"] }),
  ];
  const graph = validateTaskGraph(nodes);
  assert.equal(graph.valid, true);

  assert.deepEqual(readyTasks(nodes), ["a", "c"]);
  assert.deepEqual(readyTasks(graph, {}), ["a", "c"]);
  assert.deepEqual(readyTasks(nodes, { a: "verified" }), ["b", "c"]);

  // Plain completion/success is not independent verification and cannot unlock
  // a dependent; only the explicit `verified` state does.
  assert.deepEqual(readyTasks(nodes, { a: "completed", c: "pending" }), ["c"]);
  assert.deepEqual(readyTasks(nodes, { a: "succeeded", c: "pending" }), ["c"]);
  assert.deepEqual(readyTasks(nodes, { a: "passed", c: "pending" }), ["c"]);

  // A failed branch does not stall unrelated roots, but it does block dependents.
  assert.deepEqual(readyTasks(nodes, { a: "failed", c: "ready" }), ["c"]);
  assert.deepEqual(readyTasks(nodes, { a: { state: "verified" }, c: { state: "failed" } }), ["b"]);

  // Running or terminal nodes are not re-emitted, and unknown states fail closed.
  assert.deepEqual(readyTasks(nodes, { a: "verified", b: "running" }), ["c"]);
  assert.deepEqual(readyTasks(nodes, { a: "weird" }), ["c"]);
  assert.deepEqual(readyTasks(nodes, new Map([["a", "verified"]])), ["b", "c"]);
  assert.deepEqual(readyTasks(nodes, new Map([["a", "passed"]])), ["c"]);

  assert.throws(
    () => readyTasks([{ id: "missing-operation" }], {}),
    (error) => error instanceof AllocationError && error.code === "INVALID_GRAPH",
  );
});

test("an unverified sibling keeps a join blocked until independently verified", () => {
  const nodes = [
    node("left"),
    node("right"),
    node("join", { dependsOn: ["left", "right"] }),
    node("free"),
  ];

  assert.deepEqual(readyTasks(nodes, { left: "verified", right: "completed", free: "pending" }), ["free"]);
  assert.deepEqual(readyTasks(nodes, { left: "verified", right: "succeeded", free: "pending" }), ["free"]);
  assert.deepEqual(readyTasks(nodes, { left: "verified", right: "verified", free: "pending" }), [
    "join",
    "free",
  ]);
});

test("decision without a judge returns needs_decision and never invents work", async () => {
  const result = await allocateTask({ kind: "decision", summary: "Choose between two approaches." });
  assert.equal(result.ok, false);
  assert.equal(result.status, "needs_decision");
  assert.equal(result.kind, "decision");
  assert.equal(result.code, "NEEDS_DECISION");
  assert.equal(result.reason, "judge_required");
  assert.equal(result.judgeUsed, false);
  assert.equal(result.needsDecision, true);
  assert.equal(result.decision.kind, "decision");
  assert.equal(result.decision.summary, "Choose between two approaches.");
  assert.equal("plan" in result, false);
});

test("decision invokes an injected judge exactly once and validates its allocation", async () => {
  const calls = [];
  const judge = async (payload) => {
    calls.push(payload);
    return { kind: "command", commandId: "inspect" };
  };
  const result = await allocateTask({ kind: "decision", summary: "Only inspect.", context: "read-only" }, { judge });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "decision");
  assert.equal(calls[0].summary, "Only inspect.");
  assert.equal(Object.isFrozen(calls[0]), true);
  assert.equal(result.ok, true);
  assert.equal(result.kind, "command");
  assert.equal(result.judgeUsed, true);
  assert.equal(result.plan.ready[0], "inspect");
});

test("decision context is cloned before freezing and caller input remains mutable", async () => {
  const context = { choice: { name: "safe" }, tags: ["a"] };
  let received;
  const result = await allocateTask(
    { kind: "decision", summary: "Pick safely.", context },
    {
      judge: async (payload) => {
        received = payload;
        return { kind: "command", commandId: "inspect" };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(Object.isFrozen(context), false);
  assert.equal(Object.isFrozen(context.choice), false);
  assert.equal(Object.isFrozen(received.context), true);

  context.choice.name = "mutated";
  context.tags.push("b");
  assert.equal(received.context.choice.name, "safe");
  assert.deepEqual(received.context.tags, ["a"]);

  const directContext = { nested: { value: 1 } };
  const direct = await allocateTask({ kind: "decision", summary: "Pick directly.", context: directContext });
  assert.equal(Object.isFrozen(directContext), false);
  assert.equal(Object.isFrozen(direct.decision.context), true);
  directContext.nested.value = 2;
  assert.equal(direct.decision.context.nested.value, 1);
});

test("a judge returning another decision is not called recursively", async () => {
  let calls = 0;
  const result = await allocateTask(
    { kind: "decision", summary: "Still ambiguous." },
    {
      judge: async () => {
        calls += 1;
        return { kind: "decision", summary: "Judge could not decide." };
      },
    },
  );

  assert.equal(calls, 1);
  assert.equal(result.status, "needs_decision");
  assert.equal(result.reason, "judge_returned_decision");
  assert.equal(result.judgeUsed, true);
  assert.equal(result.summary, "Judge could not decide.");
});

test("judge output is schema-checked and judge failures are contained", async () => {
  const emptyTask = await allocateTask(
    { kind: "decision", summary: "Pick." },
    { judge: async () => ({ kind: "task", task: "" }) },
  );
  assert.equal(emptyTask.status, "invalid_judge");
  assert.equal(emptyTask.code, "INVALID_JUDGE");
  assert.equal(emptyTask.judgeUsed, true);

  const unknownField = await allocateTask(
    { kind: "decision", summary: "Pick." },
    { judge: async () => ({ kind: "command", commandId: "ok", terminal: true }) },
  );
  assert.equal(unknownField.status, "invalid_judge");
  assert.ok(codes(unknownField).includes("UNKNOWN_FIELD"));

  const badGraph = await allocateTask(
    { kind: "decision", summary: "Pick." },
    {
      judge: async () => ({
        kind: "graph",
        nodes: [node("a", { writeRoots: ["src/shared"] }), node("b", { writeRoots: ["src/shared"] })],
      }),
    },
  );
  assert.equal(badGraph.status, "invalid_judge");
  assert.ok(codes(badGraph).includes("WRITE_ROOT_CONFLICT"));

  const thrown = await allocateTask(
    { kind: "decision", summary: "Pick." },
    {
      judge: async () => {
        throw new Error("judge unavailable");
      },
    },
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, "judge_failed");
  assert.equal(thrown.code, "JUDGE_FAILED");
  assert.equal(thrown.error, "judge unavailable");
});

test("graph requests allocate only after the whole DAG validates", async () => {
  const good = await allocateTask({
    kind: "graph",
    nodes: [node("a"), node("b", { dependsOn: ["a"] }), node("c")],
  });
  assert.equal(good.ok, true);
  assert.equal(good.kind, "graph");
  assert.equal(good.plan.mode, "graph");
  assert.deepEqual(good.plan.ready, ["a", "c"]);
  assert.deepEqual(good.plan.batches, [["a", "c"], ["b"]]);

  const cyclic = await allocateTask({
    kind: "graph",
    nodes: [node("a", { dependsOn: ["b"] }), node("b", { dependsOn: ["a"] })],
  });
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.status, "invalid_request");
  assert.ok(codes(cyclic).includes("DEPENDENCY_CYCLE"));
});

test("retryPlan is affected-only, readiness-filtered, and never reruns validated jobs", () => {
  const nodes = [
    node("a"),
    node("b", { dependsOn: ["a"] }),
    node("c"),
    node("d", { dependsOn: ["b", "c"] }),
  ];
  const graph = validateTaskGraph(nodes);
  assert.equal(graph.valid, true);

  const first = retryPlan(nodes, { a: "failed", b: "pending", c: "verified" });
  assert.deepEqual(first.affected, ["a", "b", "d"]);
  assert.deepEqual(first.run, ["a"]);
  assert.deepEqual(first.ready, ["a"]);
  assert.deepEqual(first.blocked, [
    { id: "b", reason: "not_ready" },
    { id: "d", reason: "not_ready" },
  ]);
  assert.deepEqual(first.skipped, [{ id: "c", reason: "not_affected" }]);
  assert.deepEqual(first.attempts, { a: 1 });
  assert.equal(first.plan.mode, "retry");
  assert.deepEqual(first.plan.order, ["a"]);
  assert.deepEqual(first.plan.ready, ["a"]);
  assert.equal(Object.isFrozen(first), true);

  const withValidatedB = retryPlan(nodes, { a: "failed", b: "verified", c: "verified" }, { failed: ["a"] });
  assert.deepEqual(withValidatedB.run, ["a", "d"]);
  assert.ok(withValidatedB.skipped.some((entry) => entry.id === "b" && entry.reason === "validated"));
  assert.equal(withValidatedB.attempts.b, undefined);
  assert.deepEqual(
    withValidatedB.plan.dependencies.map((dependency) => dependency.id),
    ["c", "b"],
  );
  assert.deepEqual(withValidatedB.plan.immutable, ["c", "b"]);
  assert.deepEqual(withValidatedB.plan.jobs.find((job) => job.id === "d").dependsOn, ["b", "c"]);
  assert.equal(Object.isFrozen(withValidatedB.plan.dependencies[0]), true);

  const explicit = retryPlan(nodes, { a: { state: "failed", attempt: 3 } }, { failed: "a" });
  assert.equal(explicit.attempts.a, 4);

  const none = retryPlan(nodes, { a: "verified", b: "verified", c: "verified", d: "verified" });
  assert.deepEqual(none.affected, []);
  assert.deepEqual(none.run, []);
  assert.deepEqual(none.attempts, {});

  assert.throws(
    () => retryPlan(nodes, {}, { failed: ["missing"] }),
    (error) => error instanceof AllocationError && error.code === "INVALID_RETRY",
  );

  assert.equal(nextAttempt(undefined), 1);
  assert.equal(nextAttempt({ state: "failed" }), 1);
  assert.equal(nextAttempt({ state: "failed", attempt: 2 }), 3);
  assert.equal(nextAttempt({ state: "failed", generation: 4 }), 5);
});

test("retryPlan blocks active, cancel-requested, and unknown descendants until the current generation is stopped", () => {
  const nodes = [node("a"), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["b"] })];
  const graph = validateTaskGraph(nodes);

  const running = retryPlan(graph, { a: "failed", b: { state: "running", generation: 2 } }, { failed: ["a"] });
  assert.deepEqual(running.run, ["a"]);
  assert.deepEqual(running.blocked, [
    { id: "b", reason: "awaiting_stop" },
    { id: "c", reason: "not_ready" },
  ]);
  assert.equal(running.attempts.b, undefined);

  const cancelRequested = retryPlan(
    graph,
    { a: "verified", b: { state: "cancel_requested" } },
    { failed: ["b"] },
  );
  assert.deepEqual(cancelRequested.run, []);
  assert.deepEqual(cancelRequested.blocked, [
    { id: "b", reason: "awaiting_stop" },
    { id: "c", reason: "not_ready" },
  ]);

  const unknown = retryPlan(graph, { a: "verified", b: "mystery" }, { failed: ["b"] });
  assert.deepEqual(unknown.run, []);
  assert.equal(unknown.blocked.find((entry) => entry.id === "b").reason, "unknown_state");

  const stopped = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stoppedGeneration: 2 } },
    { failed: ["b"] },
  );
  assert.deepEqual(stopped.run, ["b"]);
  assert.equal(stopped.attempts.b, 3);
  assert.deepEqual(stopped.blocked, [{ id: "c", reason: "not_ready" }]);

  const stoppedViaOption = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2 } },
    { failed: ["b"], stopped: { b: 2 } },
  );
  assert.deepEqual(stoppedViaOption.run, ["b"]);

  const stoppedViaGenerations = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2 } },
    { failed: ["b"], stoppedGenerations: new Map([["b", 2]]) },
  );
  assert.deepEqual(stoppedViaGenerations.run, ["b"]);

  const stoppedViaFlag = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stopConfirmed: true, confirmedStoppedGeneration: 2 } },
    { failed: ["b"] },
  );
  assert.deepEqual(stoppedViaFlag.run, ["b"]);
});

test("retry stop evidence must identify the current generation; booleans and Sets are stale", () => {
  const nodes = [node("a"), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["b"] })];
  const graph = validateTaskGraph(nodes);
  const currentStates = { a: "verified", b: { state: "running", generation: 2 } };

  const staleOptions = [
    { failed: ["b"], stopped: true },
    { failed: ["b"], stopConfirmed: true },
    { failed: ["b"], confirmedStopped: true },
    { failed: ["b"], stopped: new Set(["b"]) },
    { failed: ["b"], stoppedGenerations: new Set(["b"]) },
    { failed: ["b"], stopped: { b: true } },
    { failed: ["b"], stopped: { b: 1 } },
    { failed: ["b"], stopped: { b: "stopped" } },
    { failed: ["b"], stopped: { b: { stopped: true } } },
    { failed: ["b"], stopped: { b: { stoppedGeneration: 1 } } },
  ];
  for (const options of staleOptions) {
    const result = retryPlan(graph, currentStates, options);
    assert.deepEqual(result.run, [], JSON.stringify(options));
    assert.equal(result.blocked.find((entry) => entry.id === "b").reason, "awaiting_stop");
    assert.equal(result.attempts.b, undefined);
  }

  const staleEntryFlags = [
    { stopped: true },
    { stopConfirmed: true },
    { confirmedStopped: true },
    { oldGenerationStopped: true },
    { generationStopped: true },
    { active: false },
  ];
  for (const extra of staleEntryFlags) {
    const result = retryPlan(
      graph,
      { a: "verified", b: { state: "running", generation: 2, ...extra } },
      { failed: ["b"] },
    );
    assert.deepEqual(result.run, [], JSON.stringify(extra));
    assert.equal(result.blocked.find((entry) => entry.id === "b").reason, "awaiting_stop");
  }

  const staleStateEntry = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stopped: true } },
    { failed: ["b"] },
  );
  assert.deepEqual(staleStateEntry.run, []);
  assert.equal(staleStateEntry.blocked.find((entry) => entry.id === "b").reason, "awaiting_stop");

  const wrongGeneration = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stoppedGeneration: 1 } },
    { failed: ["b"] },
  );
  assert.deepEqual(wrongGeneration.run, []);
  assert.equal(wrongGeneration.blocked.find((entry) => entry.id === "b").reason, "awaiting_stop");

  const currentGeneration = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stoppedGeneration: 2 } },
    { failed: ["b"] },
  );
  assert.deepEqual(currentGeneration.run, ["b"]);
  assert.equal(currentGeneration.attempts.b, 3);
});

test("retry blocks failed, timeout, and cancelled cleanup only when cleanupConfirmed is false", () => {
  const nodes = [node("a"), node("b", { dependsOn: ["a"] })];
  const graph = validateTaskGraph(nodes);

  for (const state of ["failed", "timeout", "cancelled", "canceled"]) {
    const result = retryPlan(
      graph,
      { a: "verified", b: { state, generation: 2, cleanupConfirmed: false } },
      { failed: ["b"] },
    );
    assert.deepEqual(result.run, [], state);
    assert.deepEqual(result.blocked, [{ id: "b", reason: "awaiting_stop" }], state);
    assert.equal(result.attempts.b, undefined, state);
  }

  const confirmed = retryPlan(
    graph,
    { a: "verified", b: { state: "failed", generation: 2, cleanupConfirmed: true } },
    { failed: ["b"] },
  );
  assert.deepEqual(confirmed.run, ["b"]);
  assert.equal(confirmed.attempts.b, 3);

  const unconfirmedWins = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, stoppedGeneration: 2, cleanupConfirmed: false } },
    { failed: ["b"], stopped: { b: 2 } },
  );
  assert.deepEqual(unconfirmedWins.run, []);
  assert.deepEqual(unconfirmedWins.blocked, [{ id: "b", reason: "awaiting_stop" }]);

  const cleanupOnly = retryPlan(
    graph,
    { a: "verified", b: { state: "running", generation: 2, cleanupConfirmed: true } },
    { failed: ["b"] },
  );
  assert.deepEqual(cleanupOnly.run, []);
  assert.deepEqual(cleanupOnly.blocked, [{ id: "b", reason: "awaiting_stop" }]);
});

test("failed root anchors are retained across retry calls through options.failed", () => {
  const nodes = [node("a"), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["b"] }), node("free")];
  const graph = validateTaskGraph(nodes);

  const anchored = retryPlan(
    graph,
    { a: "verified", b: "failed", c: "pending", free: "verified" },
    { failed: ["a"] },
  );
  assert.deepEqual(anchored.affected, ["a", "b", "c"]);
  assert.deepEqual(anchored.skipped, [
    { id: "a", reason: "validated" },
    { id: "free", reason: "not_affected" },
  ]);
  assert.deepEqual(anchored.run, ["b"]);
  assert.equal(anchored.attempts.a, undefined);

  // Re-deriving only from current states loses the original root once it is
  // verified. The caller must retain and pass the anchor on later retries.
  const rederived = retryPlan(graph, { a: "verified", b: "failed", c: "pending", free: "verified" });
  assert.deepEqual(rederived.affected, ["b", "c"]);
  assert.deepEqual(rederived.skipped, [
    { id: "a", reason: "not_affected" },
    { id: "free", reason: "not_affected" },
  ]);
});

test("retryPlan fails closed on generation exhaustion and invalid generation metadata", () => {
  const nodes = [node("a"), node("b", { dependsOn: ["a"] })];
  const graph = validateTaskGraph(nodes);
  const max = Number.MAX_SAFE_INTEGER;

  const exhausted = retryPlan(
    graph,
    { a: "verified", b: { state: "failed", generation: max } },
    { failed: ["b"] },
  );
  assert.deepEqual(exhausted.run, []);
  assert.deepEqual(exhausted.blocked, [{ id: "b", reason: "generation_exhausted" }]);
  assert.equal(exhausted.attempts.b, undefined);
  assert.throws(
    () => nextAttempt({ state: "failed", generation: max }),
    (error) => error instanceof AllocationError && error.code === "GENERATION_EXHAUSTED",
  );

  const invalid = retryPlan(
    graph,
    { a: "verified", b: { state: "failed", generation: "3" } },
    { failed: ["b"] },
  );
  assert.deepEqual(invalid.run, []);
  assert.deepEqual(invalid.blocked, [{ id: "b", reason: "invalid_generation" }]);
});

test("retry readiness uses the original graph and current states, not planned descendants", () => {
  const nodes = [node("left"), node("right"), node("join", { dependsOn: ["left", "right"] }), node("free")];
  const graph = validateTaskGraph(nodes);

  const first = retryPlan(
    graph,
    { left: "failed", right: "completed", free: "pending" },
    { failed: ["left"] },
  );
  assert.deepEqual(first.affected, ["left", "join"]);
  assert.deepEqual(first.run, ["left"]);
  assert.deepEqual(first.blocked, [{ id: "join", reason: "not_ready" }]);
  assert.deepEqual(first.skipped, [
    { id: "right", reason: "not_affected" },
    { id: "free", reason: "not_affected" },
  ]);

  const leftVerified = retryPlan(
    graph,
    { left: "verified", right: "completed", free: "pending" },
    { failed: ["join"] },
  );
  assert.deepEqual(leftVerified.run, []);
  assert.deepEqual(leftVerified.blocked, [{ id: "join", reason: "not_ready" }]);

  const bothVerified = retryPlan(
    graph,
    { left: "verified", right: "verified", free: "pending" },
    { failed: ["join"] },
  );
  assert.deepEqual(bothVerified.run, ["join"]);
  assert.deepEqual(
    bothVerified.plan.dependencies.map((dependency) => dependency.id),
    ["left", "right"],
  );
});

test("only graphs produced by validation are trusted; forged graph metadata is revalidated", () => {
  const raw = [node("a"), node("b", { dependsOn: ["a"] })];
  const forged = {
    valid: true,
    errors: [],
    issues: [],
    nodes: raw,
    graph: { nodes: raw },
    order: ["b", "a"],
    roots: ["b"],
    batches: [["b"], ["a"]],
    cwd: path.resolve("forged-cwd"),
  };

  assert.deepEqual(readyTasks(forged, {}), ["a"]);
  assert.deepEqual(readyTasks(forged, { a: "completed" }), []);

  const retry = retryPlan(forged, { a: "failed" }, { failed: ["a"] });
  assert.deepEqual(retry.affected, ["a", "b"]);
  assert.deepEqual(retry.run, ["a"]);

  const forgedInvalid = {
    valid: true,
    nodes: [node("a", { dependsOn: ["missing"] })],
    graph: { nodes: [] },
  };
  assert.throws(
    () => readyTasks(forgedInvalid, {}),
    (error) => error instanceof AllocationError && error.code === "INVALID_GRAPH",
  );
});

test("graph cwd is retained and materialized consistently for checking and dispatch", async () => {
  const cwd = path.resolve("dsh-allocation-graph-cwd");
  const raw = [
    node("a", { writeRoots: ["src/shared"] }),
    node("b", { dependsOn: ["a"], writeRoots: ["src/shared"] }),
  ];
  const graph = validateTaskGraph(raw, { cwd });
  assert.equal(graph.valid, true);
  assert.equal(graph.cwd, cwd);
  assert.equal(graph.graph.cwd, cwd);
  assert.equal(graph.nodes[0].cwd, cwd);
  assert.equal(graph.nodes[1].cwd, cwd);
  assert.deepEqual(graph.nodes[0].writeRoots, ["src/shared"]);
  assert.deepEqual(graph.nodes[1].dependsOn, ["a"]);

  const nested = validateTaskGraph([node("a", { cwd: "pkg" }), node("b", { cwd: "pkg" })], { cwd });
  assert.equal(nested.nodes[0].cwd, path.resolve(cwd, "pkg"));
  assert.equal(nested.nodes[1].cwd, path.resolve(cwd, "pkg"));

  const result = await allocateTask({ kind: "graph", cwd, nodes: raw });
  assert.equal(result.ok, true);
  assert.equal(result.plan.cwd, cwd);
  assert.equal(result.plan.jobs[0].cwd, cwd);
  assert.equal(result.plan.jobs[1].cwd, cwd);

  const disjoint = validateTaskGraph(
    [
      node("left", { cwd: "left", writeRoots: ["shared"] }),
      node("right", { cwd: "right", writeRoots: ["shared"] }),
    ],
    { cwd },
  );
  assert.equal(disjoint.valid, true);
});

test("single command/task cwd is resolved once and retained", async () => {
  const relative = path.join("nested", "workspace");
  const expected = path.resolve(process.cwd(), relative);
  const doubleResolved = path.resolve(expected, relative);

  const task = await allocateTask({ kind: "task", task: "Do isolated work.", cwd: relative });
  assert.equal(task.ok, true);
  assert.equal(task.plan.cwd, expected);
  assert.equal(task.plan.jobs[0].cwd, expected);
  assert.notEqual(task.plan.jobs[0].cwd, doubleResolved);

  const command = await allocateTask({ kind: "command", commandId: "inspect", cwd: relative });
  assert.equal(command.ok, true);
  assert.equal(command.plan.cwd, expected);
  assert.equal(command.plan.jobs[0].cwd, expected);
  assert.notEqual(command.plan.jobs[0].cwd, doubleResolved);

  const absolute = path.resolve("absolute-single-cwd");
  const absoluteTask = await allocateTask({ kind: "task", task: "Do absolute work.", cwd: absolute });
  assert.equal(absoluteTask.plan.cwd, absolute);
  assert.equal(absoluteTask.plan.jobs[0].cwd, absolute);
});
