import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { decomposeGoal } from "../src/gom-htf/methods.js";
import { createScenario } from "../src/scenario.js";
import { bfs } from "../src/search/bfs.js";
import { createSearchState } from "../src/search/domain.js";
import { applyAction } from "../src/world.js";

function delivery() {
  const { world } = createScenario({ seed: "a", iterations: 18, agentCount: 4, locationCount: 6 }, "medicine-control");
  const actor = world.guildOrders["guild-delivery"]!.courierId!;
  const goal = rankGoals(world, actor).goals.find((entry) => entry.source === "guild")!;
  const { taskId, constraints } = decomposeGoal(world, actor, goal);
  return createSearchState(world, { actor, taskId, goal: world.tasks[taskId]!.goal, constraints });
}

test("BFS finds and replays the shortest delivery, including the return to the starting location", () => {
  const initial = delivery();
  const before = structuredClone(initial);
  const limits = { maxDepth: 4, maxExpansions: 100 };
  const result = bfs(initial, limits);
  assert.equal(result.status, "found");
  assert.deepEqual(result.plan.map((step) => step.actionType), ["move", "collect", "move", "complete"]);
  assert.deepEqual(bfs(initial, limits), result);
  assert.deepEqual(initial, before);

  const replay = structuredClone(initial);
  for (const step of result.plan) {
    assert.ok(applyAction(step, replay.world).success);
    replay.world.tick++;
  }
  assert.equal(replay.world.guildOrders[initial.task.taskId]?.status, "fulfilled");
  const done = bfs(replay, { maxDepth: 0, maxExpansions: 0 });
  assert.equal(done.status, "already_satisfied");
  assert.deepEqual(done.plan, []);
  assert.deepEqual(done.stats, { calls: 1, expansions: 0, actionChecks: 0, cycles: 0 });
});

test("BFS distinguishes both limits from exhaustion and keeps separate paths around a ring", () => {
  const initial = delivery();
  assert.equal(bfs(initial, { maxDepth: 3, maxExpansions: 100 }).status, "depth_limit");
  const limited = bfs(initial, { maxDepth: 8, maxExpansions: 1 });
  assert.equal(limited.status, "expansion_limit");
  assert.equal(limited.stats.expansions, 1);
  assert.equal(limited.stats.actionChecks, 4); // two roads, pickup and delivery
  assert.throws(() => bfs(initial, { maxDepth: -1, maxExpansions: 10 }), RangeError);

  initial.task.constraints.allowedActions = ["move"];
  const exhausted = bfs(initial, { maxDepth: 8, maxExpansions: 100 });
  assert.equal(exhausted.status, "exhausted");
  assert.deepEqual(exhausted.plan, []);
  // Start plus five locations in each direction. No global deduplication.
  assert.deepEqual(exhausted.stats, { calls: 1, expansions: 11, actionChecks: 22, cycles: 12 });
});
