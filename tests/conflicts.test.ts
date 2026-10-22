import assert from "node:assert/strict";
import test from "node:test";
import { summarizeConflicts } from "../src/metrics.js";
import { createScenario } from "../src/scenario.js";
import { runSimulation } from "../src/simulation.js";
import { advanceWorldTick, applyEffect, finishWorldTick } from "../src/world.js";

function sharedItem() {
  const { world } = createScenario({ iterations: 5, agentCount: 2, locationCount: 3, seed: "conflicts" });
  const item = world.items["item-0"]!;
  const first = world.tasks["task-0"]!;
  const second = world.tasks["task-2"]!;
  world.tasks = { [first.id]: first, [second.id]: second };
  for (const task of [first, second]) {
    task.taskType = "deliver_item";
    task.targetEntityIds = [item.id];
  }
  return { world, item, first, second };
}

test("three observations share one episode; renewed demand starts another", () => {
  const { world, item, first } = sharedItem();
  for (world.tick = 0; world.tick < 3; world.tick++) {
    advanceWorldTick(world);
    finishWorldTick(world);
  }
  assert.deepEqual(world.events.map((e) => e.type), ["conflict_detected", "conflict_persisted", "conflict_persisted"]);
  const id = world.events[0]!.conflictId;
  assert.ok(id && world.events.every((e) => e.conflictId === id));
  assert.equal(applyEffect({ kind: "resolveConflict", key: "other" }, world), null);
  assert.equal(applyEffect({ kind: "resolveConflict", key: item.id }, world), null);
  assert.equal(world.counters.conflictsResolved, 0);

  first.status = "completed";
  item.ownerId = first.assignedAgentIds[0];
  assert.equal(advanceWorldTick(world)[0]?.type, "conflict_persisted");
  delete item.ownerId;
  const [closed] = finishWorldTick(world);
  assert.equal(closed?.type, "conflict_resolved");
  assert.equal(closed?.conflictId, id);
  world.tick++;
  first.status = "open";
  const [next] = advanceWorldTick(world);
  assert.equal(next?.type, "conflict_detected");
  assert.notEqual(next?.conflictId, id);
  assert.deepEqual(summarizeConflicts(world.events), { detected: 2, resolved: 1, failed: 0, open: 1, resolutionRatio: 0.5 });
});

test("losing the target item does not resolve a pending conflict", () => {
  const { world, item, first } = sharedItem();
  advanceWorldTick(world);
  first.status = "completed";
  delete world.items[item.id];
  assert.deepEqual(finishWorldTick(world), []);
  assert.equal(summarizeConflicts(world.events).open, 1);
});

test("a failed task ends contention without a successful resolution", () => {
  const { world, first } = sharedItem();
  advanceWorldTick(world);
  first.status = "failed";
  assert.equal(finishWorldTick(world)[0]?.type, "conflict_failed");
  assert.deepEqual(summarizeConflicts(world.events), { detected: 1, resolved: 0, failed: 1, open: 0, resolutionRatio: 0 });
});

test("only matching resolutions count, once per episode", () => {
  const { world, item, second } = sharedItem();
  item.quantity = 2;
  assert.deepEqual(advanceWorldTick(world), []);
  item.state.reservedBy = second.assignedAgentIds[0];
  const opened = advanceWorldTick(world)[0]!;
  delete item.state.reservedBy;
  const closed = finishWorldTick(world)[0]!;
  const unmatched = [opened, { ...closed, conflictId: "other" }, { ...closed, payload: { key: "other" } }];
  assert.equal(summarizeConflicts(unmatched).open, 1);
  assert.equal(summarizeConflicts([...unmatched, closed, closed]).resolved, 1);
});

test("empty simulations retain the numeric benchmark and report no episode ratio", () => {
  const result = runSimulation({ ai: "goap", iterations: 0, agents: 2, locations: 3, seed: "empty" });
  assert.equal(result.conflicts.resolutionRatio, null);
  assert.equal(result.metrics.conflictResolutionRatio, 1);
});
