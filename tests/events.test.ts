import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { runSimulation } from "../src/simulation.js";
import { applyAction, finishWorldTick, makeEvent, taskIsAvailable } from "../src/world.js";
import type { SimAction } from "../src/types.js";

test("a task without a dose expires after its last turn and rejects late effects even on replay", () => {
  const { world } = createScenario({ iterations: 3, agentCount: 3, locationCount: 4, seed: "deadline" }, "static");
  const task = world.tasks["task-0"]!;
  task.taskType = "help_ally";
  task.deadlineTick = 0;
  const action: SimAction = {
    id: "help", agentId: task.assignedAgentIds[0]!, taskId: task.id, taskType: task.taskType,
    actionType: "complete", name: task.name, targetAgentIds: [], semanticTags: [], preconditions: [],
    expectedLiterals: [], cost: 1, narrativeRisk: 0,
    effects: [{ kind: "addFact", fact: { key: "reward", weight: 1 } }, { kind: "completeTask", taskId: task.id }],
  };
  assert.ok(taskIsAvailable(task, world));
  const onTime = structuredClone(world);
  assert.ok(applyAction(action, onTime).success);
  assert.equal(finishWorldTick(onTime).some((e) => e.taskId === task.id), false);
  const replay = structuredClone(world);
  assert.deepEqual(finishWorldTick(world).filter((e) => e.type === "task_expired").map((e) => e.taskId), [task.id]);
  assert.equal(task.status, "failed");
  replay.tick++;
  assert.equal(taskIsAvailable(replay.tasks[task.id]!, replay), false);
  assert.equal(applyAction(action, replay).success, false);
  assert.ok(!replay.facts.some((f) => f.key === "reward"));
});

test("actions and their effects receive distinct, reproducible event IDs", () => {
  const options = { ai: "goap", iterations: 8, agents: 6, locations: 4, seed: "baseline" } as const;
  const { world, actionResults } = runSimulation(options);
  assert.ok(actionResults.some(({ events }) => events.filter((event) => event.effectIndex !== undefined).length >= 2));
  const ids = world.events.map((event) => event.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, world.events.map(({ tick }, i) => `event-${tick}-${i + 1}`));
  assert.deepEqual(runSimulation(options).world.events.map((event) => event.id), ids);
});

test("branches inherit the event counter and identify new events independently", () => {
  const { world } = createScenario({ iterations: 1, agentCount: 3, locationCount: 4, seed: "branch" });
  world.events.push(makeEvent(world, "request", "Request received"));
  const help = structuredClone(world);
  const refusal = structuredClone(world);
  help.branchId = "help";
  refusal.branchId = "refusal";

  const accepted = makeEvent(help, "accepted", "Player accepted");
  const declined = makeEvent(refusal, "declined", "Player declined");
  assert.equal(accepted.id, "event-0-2");
  assert.equal(declined.id, accepted.id);
  assert.equal(accepted.branchId, "help");
  assert.equal(declined.branchId, "refusal");
  assert.equal(help.events[0]?.branchId, "main");
  assert.equal(world.counters.eventsCreated, 1);
});

test("executed steps and facts trace back to the original plan across ticks", () => {
  const { world, diagnostics, actionResults } = runSimulation({
    ai: "ma-htn", iterations: 12, agents: 6, locations: 4, seed: "trace",
  });
  const plans = new Map(diagnostics.plans.map((plan) => [plan.id, plan]));
  const built = world.events.filter((event) => event.type === "plan_built");
  assert.deepEqual(built.map((event) => event.planId), [...plans.keys()]);
  assert.ok(actionResults.some((result) => (result.stepIndex ?? 0) > 0));
  for (const result of actionResults) {
    assert.ok(result.planId && result.stepIndex !== undefined);
    const step = plans.get(result.planId)?.actions[result.stepIndex];
    assert.deepEqual(step, result.action);
    assert.equal(result.events[0]?.type, "action_attempted");
    assert.equal(result.events[1]?.type, result.success ? "action_applied" : "action_failed");
    for (const event of result.events) {
      assert.equal(event.planId, result.planId);
      assert.equal(event.stepIndex, result.stepIndex);
      assert.equal(event.actionId, result.action.id);
      assert.equal(event.executorId, result.action.agentId);
    }
  }

  const fact = world.events.find((event) => event.type === "fact_added");
  assert.ok(fact?.planId && fact.stepIndex !== undefined && fact.effectIndex !== undefined);
  const effect = plans.get(fact.planId)?.actions[fact.stepIndex]?.effects[fact.effectIndex];
  assert.ok(effect?.kind === "addFact");
  assert.equal(fact.payload.key, effect.fact.key);
  assert.ok(world.facts.some(({ key }) => key === fact.payload.key));
});

test("a rejected step records its reason without applying or logging effects", () => {
  const { world } = createScenario({ iterations: 1, agentCount: 3, locationCount: 4, seed: "failure" });
  const before = structuredClone(world.facts);
  const result = applyAction({
    id: "action", planId: "plan", stepIndex: 2, agentId: Object.keys(world.agents)[0]!,
    name: "Report", actionType: "social", taskType: "report", targetAgentIds: [],
    semanticTags: [], cost: 1, narrativeRisk: 0, expectedLiterals: [],
    preconditions: [{ kind: "factPresent", key: "missing" }],
    effects: [{ kind: "addFact", fact: { key: "reported", weight: 1 } }],
  }, world);

  assert.equal(result.success, false);
  assert.equal(result.reason, "Unsatisfied precondition: factPresent");
  assert.deepEqual(world.events.map((event) => event.type), ["action_attempted", "action_failed"]);
  assert.equal(world.events[1]?.payload.reason, result.reason);
  assert.ok(world.events.every((event) => event.planId === "plan" && event.stepIndex === 2 && event.effectIndex === undefined));
  assert.deepEqual(world.facts, before);
});
