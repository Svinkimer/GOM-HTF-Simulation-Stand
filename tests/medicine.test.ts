import assert from "node:assert/strict";
import test from "node:test";
import { createAiPlugin } from "../src/plugins.js";
import { traceSituations } from "../src/quests/situations.js";
import { createScenario } from "../src/scenario.js";
import { issueReserveAction } from "../src/scenarios/medicine.js";
import { runSimulation } from "../src/simulation.js";
import type { SimAction } from "../src/types.js";
import { advanceWorldTick, applyAction, applyEffect, finishWorldTick, moveAgent, taskIsAvailable, transferItemToAgent } from "../src/world.js";

test("all baseline planners complete the control and report a missing dose without a delivery plan", () => {
  for (const ai of ["scripted", "goap", "htn", "ghtn", "ma-htn"] as const) {
    const control = runSimulation({ ai, scenario: "medicine-control", seed: "a", iterations: 12, agents: 4, locations: 6 });
    assert.ok(Object.values(control.world.tasks).every((task) => task.status === "completed"), ai);
    assert.equal(control.diagnostics.failedActions, 0, ai);

    const { world, config } = createScenario({ seed: "a", iterations: 12, agentCount: 4, locationCount: 6 }, "medicine-control");
    const task = world.tasks["watch-delivery"]!;
    const actor = task.assignedAgentIds[0]!;
    const plugin = createAiPlugin(ai);
    plugin.initialize(world, config);
    delete world.items[task.requiredDoseId!];
    const events = advanceWorldTick(world);
    assert.equal(events.find((e) => e.type === "task_blocked" && e.taskId === task.id)?.payload.reason, "missing_dose", ai);
    const action = plugin.selectAction(actor, world, { scenario: config, tick: 0 });
    assert.equal(action?.actionType, "wait", ai);
    assert.equal(applyEffect(task.effects[0]!, world, actor), null);
    assert.equal(task.status, "blocked");
  }
});

test("scripted NPC follows the delivery sequence and waits at a blocked pickup", () => {
  const options = { ai: "scripted", seed: "a", iterations: 8, agents: 4, locations: 6 } as const;
  const control = runSimulation({ ...options, scenario: "medicine-control" });
  const delivery = control.actionResults.filter(({ action }) => action.taskId === "guild-delivery");
  assert.deepEqual(delivery.map(({ action }) => action.actionType), ["move", "collect", "move", "complete"]);
  assert.equal(delivery[1]?.action.targetItemId, "dose-1");
  assert.ok(delivery.every(({ success, action }) => success && action.agentId === "agent-1"));

  const shortage = runSimulation({ ...options, scenario: "medicine-shortage" });
  const obstacle = shortage.world.events.find((event) => event.type === "task_blocked");
  assert.equal(obstacle?.taskId, "guild-delivery");
  assert.equal(obstacle?.payload.step, "collect");
  const turns = shortage.actionResults.filter(({ action }) => action.agentId === "agent-1");
  assert.equal(turns.length, options.iterations);
  assert.ok(turns.every(({ action }) => action.actionType === "wait" && action.taskId === "guild-delivery"));
  assert.match(turns[0]!.action.name, /collect .*dose_unavailable/);
});

test("unreachable tasks recover when the route reopens and cannot be completed remotely", () => {
  const { world } = createScenario({ seed: "a", iterations: 12, agentCount: 4, locationCount: 6 }, "medicine-control");
  const task = world.tasks["family-care"]!;
  const actor = task.assignedAgentIds[0]!;
  const origin = world.locations[world.agents[actor]!.locationId]!;
  assert.equal(applyEffect(task.effects[0]!, world, actor), null);
  const roads = origin.neighbors;
  origin.neighbors = [];
  const blocked = advanceWorldTick(world).find((event) => event.taskId === task.id);
  assert.equal(blocked?.payload.reason, "no_route_to_goal");
  assert.equal(task.status, "blocked");
  origin.neighbors = roads;
  world.tick++;
  assert.ok(advanceWorldTick(world).some((event) => event.type === "task_unblocked" && event.taskId === task.id));
  assert.equal(task.status, "open");
});

test("local supply covers both deliveries, while the first collector determines the blocked goal in a shortage", () => {
  const options = { ai: "ghtn", iterations: 12, agents: 4, locations: 6, seed: "a" } as const;
  const control = runSimulation({ ...options, scenario: "medicine-control" });
  assert.equal(control.conflicts.detected, 0);
  assert.deepEqual(control.situations, []);
  assert.equal(control.world.guildOrders["guild-delivery"]?.status, "fulfilled");
  assert.equal(control.world.tasks["watch-delivery"]?.status, "completed");
  assert.equal(control.world.tasks["family-care"]?.status, "completed");
  assert.ok(!control.world.events.some((event) => event.type === "task_blocked"));

  for (const [seed, winner, blocked] of [
    ["a", "watch-delivery", "guild-delivery"],
    ["b", "guild-delivery", "watch-delivery"],
  ] as const) {
    const { world, conflicts, situations } = runSimulation({ ...options, seed, scenario: "medicine-shortage" });
    const collected = world.events.find((event) => event.type === "item_collected");
    const obstacles = world.events.filter((event) => event.type === "task_blocked");
    assert.equal(collected?.taskId, winner);
    assert.deepEqual(obstacles.map((event) => event.taskId), [blocked]);
    assert.ok(collected && collected.tick < obstacles[0]!.tick);
    assert.equal(situations.length, 1);
    const [situation] = situations;
    assert.equal(situation?.cause, "competition");
    assert.equal(situation?.taskId, blocked);
    assert.equal(situation?.competingTaskId, winner);
    assert.deepEqual(situation?.eventIds.slice(-2), [collected.id, obstacles[0]!.id]);
    assert.deepEqual(traceSituations([...world.events, { ...obstacles[0]!, id: "repeat" }]), situations);
    const unrelated = { ...collected, payload: { itemId: "dose-2" } };
    assert.deepEqual(traceSituations([unrelated, obstacles[0]!]), []);
    assert.equal(conflicts.open, 1);
    assert.equal(world.tasks[winner]?.status, "completed");
    assert.equal(world.tasks[blocked]?.status, "blocked");
    assert.equal(world.tasks["family-care"]?.status, "completed");
    assert.equal(world.items["dose-2"]?.quantity, 1);
    assert.equal(world.items["dose-2"]?.locationId, "loc-3");
  }
});

test("supply shifts follow the initial schedule across planners and trigger replanning", () => {
  const options = { scenario: "medicine-disruption", seed: "c", iterations: 10, agents: 4, locations: 6 };
  const first = runSimulation({ ...options, ai: "ghtn" });
  const second = runSimulation({ ...options, ai: "ma-htn" });
  const gom = runSimulation({ ...options, ai: "gom-htf" });
  const initial = first.initialConditions!;
  assert.deepEqual(initial, second.initialConditions);
  assert.equal(initial.world.items["dose-1"]?.locationId, "loc-0");
  for (const { world, diagnostics, situations } of [first, second, gom]) {
    const shifts = world.events.filter((event) => event.type === "resource_shifted");
    assert.deepEqual(shifts.map(({ tick, payload }) => ({ tick, ...payload })), initial.schedule);
    const plans = diagnostics.plans.filter((plan) => plan.goalTaskId === "guild-delivery");
    assert.ok(plans[0]!.createdAtTick < shifts[0]!.tick);
    assert.equal(plans[1]?.createdAtTick, shifts[0]!.tick);
    assert.equal(situations.length, 1);
    assert.equal(situations[0]?.cause, "resource_shifted");
    assert.equal(situations[0]?.planId, plans[0]!.id);
    assert.equal(situations[0]?.eventIds.at(-1), shifts[0]!.id);
    assert.equal(world.guildOrders["guild-delivery"]?.status, "fulfilled");
  }
  // GOAP is still caring for the relative when the dose moves.
  const later = runSimulation({ ...options, ai: "goap", seed: "a" });
  assert.deepEqual(later.situations, []);
  const [original, replacement] = gom.diagnostics.plans.filter((p) => p.goalTaskId === "guild-delivery");
  assert.deepEqual(replacement?.planning?.replan, {
    previousPlanId: original!.id, tick: initial.schedule[0]!.tick, reason: "resource_shifted",
  });
  assert.equal(gom.diagnostics.plans.filter((p) => p.goalTaskId === "watch-delivery").length, 1);
  const pickups = gom.actionResults.filter(({ action }) => action.targetItemId === "dose-1");
  assert.deepEqual(pickups.map(({ action }) => action.targetLocationId), ["loc-3"]);
  assert.equal(gom.diagnostics.failedActions, 0);
  const other = runSimulation({ ...options, ai: "ghtn", seed: "b" }).initialConditions!;
  assert.notEqual(other.world.agents["agent-1"]!.locationId, initial.world.agents["agent-1"]!.locationId);
  assert.notEqual(other.world.tasks["guild-delivery"]!.deadlineTick, initial.world.tasks["guild-delivery"]!.deadlineTick);
  assert.notDeepEqual(other.schedule, initial.schedule);
});

test("only the storekeeper can hand the reserve to a visitor at the warehouse", () => {
  const { world } = createScenario({ seed: "c", iterations: 10, agentCount: 5, locationCount: 6 }, "medicine-storekeeper");
  const visitor = "agent-1";
  const issue = issueReserveAction(world, visitor);
  const reserve = world.items["dose-2"]!;
  assert.equal(applyAction(issue, world).success, false);
  moveAgent(world, visitor, "loc-3");
  assert.equal(applyAction({ ...issue, agentId: visitor, preconditions: [] }, world).success, false);
  assert.equal(reserve.ownerId, issue.agentId);
  const result = applyAction(issue, world);
  assert.ok(result.success);
  const transfer = result.events.find((event) => event.type === "item_transferred");
  assert.equal(transfer?.executorId, issue.agentId);
  assert.deepEqual(transfer?.payload, { itemId: reserve.id, recipientId: visitor });
  assert.equal(reserve.ownerId, visitor);
  assert.equal(applyAction(issue, world).success, false);
});

function delivery() {
  const { world } = createScenario({ iterations: 4, agentCount: 2, locationCount: 4, seed: "dose" }, "static");
  const dose = Object.values(world.items).find((item) => item.tags.includes("medicine"))!;
  dose.singleUse = true;
  const task = world.tasks["task-0"]!;
  world.tasks = { [task.id]: task };
  task.requiredDoseId = dose.id;
  task.targetEntityIds = [dose.id];
  task.taskType = "deliver_item";
  task.targetLocationId = dose.locationId;
  task.deadlineTick = 2;
  const courier = world.agents[task.assignedAgentIds[0]!]!;
  moveAgent(world, courier.id, dose.locationId!);
  const action: SimAction = {
    id: "deliver", name: "Deliver medicine", actionType: "complete", agentId: courier.id,
    taskId: task.id, taskType: task.taskType, targetAgentIds: [], semanticTags: [], preconditions: [],
    cost: 1, narrativeRisk: 0, expectedLiterals: [],
    effects: [{ kind: "addFact", fact: { key: "reward", weight: 1 } }, { kind: "completeTask", taskId: task.id }],
  };
  return { world, dose, task, courier, action };
}

test("delivery needs a held dose and consumes it exactly once, including on the last tick", () => {
  const { world, dose, task, courier, action } = delivery();
  assert.equal(applyAction(action, world).success, false);
  assert.equal(task.status, "open");
  assert.ok(!world.facts.some((fact) => fact.key === "reward"));

  const other = Object.values(world.agents).find((agent) => agent.id !== courier.id)!;
  moveAgent(world, other.id, dose.locationId!);
  assert.ok(transferItemToAgent(world, dose.id, other.id));
  assert.equal(transferItemToAgent(world, dose.id, courier.id), false);
  assert.ok(transferItemToAgent(world, dose.id, courier.id, other.id));
  const second = { ...task, id: "second", pluginData: {} };
  world.tasks[second.id] = second;
  world.tick = 2;
  const result = applyAction(action, world);
  assert.ok(result.success);
  assert.equal(result.events.at(-1)?.payload.consumedItemId, dose.id);
  assert.equal(dose.quantity, 0);
  assert.ok(!courier.inventory.includes(dose.id));
  assert.ok(Object.values(world.locations).every((location) => !location.items.includes(dose.id)));
  assert.equal(transferItemToAgent(world, dose.id, courier.id), false);
  assert.equal(applyEffect({ kind: "completeTask", taskId: second.id }, world, courier.id), null);
  assert.equal(second.status, "open");
  finishWorldTick(world);
  assert.equal(task.status, "completed");
  assert.equal(second.status, "failed");
});

test("an expired delivery cannot consume a dose even when replayed without the expiry event", () => {
  const { world, dose, task, courier, action } = delivery();
  assert.ok(transferItemToAgent(world, dose.id, courier.id));
  world.tick = 2;
  const replay = structuredClone(world);
  const expired = finishWorldTick(world).filter((event) => event.type === "task_expired");
  assert.deepEqual(expired.map((event) => event.taskId), [task.id]);
  assert.equal(task.status, "failed");
  for (const state of [world, replay]) {
    state.tick = 3;
    assert.equal(taskIsAvailable(state.tasks[task.id]!, state), false);
    assert.equal(applyAction(action, state).success, false);
    assert.equal(state.items[dose.id]!.quantity, 1);
    assert.equal(state.items[dose.id]!.ownerId, courier.id);
  }
});
