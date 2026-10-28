import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { runSimulation } from "../src/simulation.js";
import type { SimAction } from "../src/types.js";
import { applyAction, applyEffect, finishWorldTick, moveAgent, taskIsAvailable, transferItemToAgent } from "../src/world.js";

test("local supply covers both deliveries, while the first collector determines the blocked goal in a shortage", () => {
  const options = { ai: "ghtn", iterations: 12, agents: 4, locations: 6, seed: "a" } as const;
  const control = runSimulation({ ...options, scenario: "medicine-control" });
  assert.equal(control.conflicts.detected, 0);
  assert.equal(control.world.guildOrders["guild-delivery"]?.status, "fulfilled");
  assert.equal(control.world.tasks["watch-delivery"]?.status, "completed");
  assert.equal(control.world.tasks["family-care"]?.status, "completed");
  assert.ok(!control.world.events.some((event) => event.type === "task_blocked"));

  for (const [seed, winner, blocked] of [
    ["a", "watch-delivery", "guild-delivery"],
    ["b", "guild-delivery", "watch-delivery"],
  ] as const) {
    const { world, conflicts } = runSimulation({ ...options, seed, scenario: "medicine-shortage" });
    const collected = world.events.find((event) => event.type === "item_collected");
    const obstacles = world.events.filter((event) => event.type === "task_blocked");
    assert.equal(collected?.taskId, winner);
    assert.deepEqual(obstacles.map((event) => event.taskId), [blocked]);
    assert.ok(collected && collected.tick < obstacles[0]!.tick);
    assert.equal(conflicts.open, 1);
    assert.equal(world.tasks[winner]?.status, "completed");
    assert.equal(world.tasks[blocked]?.status, "blocked");
    assert.equal(world.tasks["family-care"]?.status, "completed");
    assert.equal(world.items["dose-2"]?.quantity, 1);
    assert.equal(world.items["dose-2"]?.locationId, "loc-3");
  }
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
