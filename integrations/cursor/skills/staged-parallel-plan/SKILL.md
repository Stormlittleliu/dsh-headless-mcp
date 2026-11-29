---
name: staged-parallel-plan
description: Build a staged, modular execution plan with explicit goals and acceptance criteria, audit dependency feasibility and module boundaries, then execute it with parallel subagents. Use when the user asks for a roadmap/plan, asks to parallelize work, assigned a long subagent task, or wants contract-first parallelism without modules fighting each other.
---

# Staged, modular, parallel execution

Treat this as a planning-and-orchestration protocol, not a one-shot answer.

## 1. Establish the shape before parallelizing

1. List the modules/surfaces involved and what each owns.
2. For every module, state its inputs, outputs, and the contract other modules may
   rely on (schema, file, command, API, or data shape).
3. Record the version axes: package, protocol/schema, runtime, and consumer
   versions are separate. Do not force them to move together.
4. Identify explicitly what is a spike or shape-not-yet-fixed. If a later stage
   would depend on that shape, either:
   - freeze a **delivery contract** first, then let downstream work start in
     parallel; or
   - mark the downstream work as blocked until the spike lands.

Contracts are allowed to be revised later. The point is to make parallel work
join correctly, not to predict every detail.

## 2. Write the staged plan

For every stage include:

- **Objective** — one sentence.
- **Deliverables** — concrete files/artifacts.
- **Depends on** — stages or external inputs.
- **Must not depend on** — modules that would create a cycle or coupling.
- **Acceptance criteria** — commands, measurements, or observable behavior.
- **Gate** — what must be true before the next stage starts.
- **Rollback / fallback** — what to do if the stage is infeasible.

Put stages in dependency order. Separate the critical path from parallel lanes.

## 3. Audit the dependency graph

Before executing, check for:

- cycles (A depends on B, B depends on A);
- hidden shared writes (two agents editing the same file or generated output);
- contracts that are only in someone's head;
- optional modules that everything silently depends on;
- version drift (docs, manifests, schemas, package versions);
- a stage whose failure should not block a release.

Define module boundaries so one team can replace a module without editing the
others. Record the audit result in the plan, not only in chat.

## 4. Execute with parallel subagents

When the host supports subagents/spawn:

1. Start independent work in a **single batch** of calls; do not serialize work
   that has no dependency.
2. Give each subagent one task, one write scope, and the exact contract it must
   satisfy.
3. Keep scopes disjoint. If two tasks must touch one file, serialize them or have
   the Lead integrate after both return.
4. Put acceptance commands in each task so the subagent can self-check.
5. While subagents run, the Lead should do integration work that does not overlap
   their scopes, not poll repeatedly.
6. Integrate results, run the full test suite, and verify the contract yourself.

## 5. Re-split obviously long tasks

If one subagent is taking clearly longer than the others:

1. Pause and list its work as independent halves (for example: measurements vs
   implementation; schema vs code; build vs documentation).
2. Keep the current owner on one half.
3. Spawn a second worker for the other half with a disjoint write scope.
4. Rejoin through a contract or a Lead-written summary.
5. Do not add a worker just to duplicate the same work.

## 6. Close the loop

Report:

- what shipped;
- which acceptance criteria passed;
- which contracts changed;
- what remains blocked or deferred;
- the next dependency-ordered action.

## Anti-patterns

- Parallelizing before the contracts are named.
- Two subagents editing the same files.
- Treating a stage gate as optional because "it probably works".
- Making every module share one version number.
- Keeping a long task serial because splitting requires one minute of thought.
- Declaring success from an agent's self-report without independent acceptance.
