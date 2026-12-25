import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { decomposeGoal } from "../src/gom-htf/methods.js";
import { createScenario } from "../src/scenario.js";
import { bfs, search, type SearchMode } from "../src/search/bfs.js";
import { actionOptions, createSearchState, goalReached, stateKey, transition } from "../src/search/domain.js";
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
  const optimized = bfs(initial, limits, "bfs-visited");
  assert.equal(optimized.status, result.status);
  assert.deepEqual(optimized.plan, result.plan);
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
  assert.deepEqual(done.stats, { calls: 1, directChecks: 0, expansions: 0, actionChecks: 0, cycles: 0, duplicates: 0 });
});

test("BFS distinguishes limits from exhaustion and keeps different forbidden returns around a ring", () => {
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
  assert.deepEqual(exhausted.stats, { calls: 1, directChecks: 0, expansions: 11, actionChecks: 22, cycles: 12, duplicates: 0 });
  const optimized = bfs(initial, { maxDepth: 8, maxExpansions: 100 }, "bfs-visited");
  assert.equal(optimized.status, exhausted.status);
  assert.deepEqual(optimized.stats, exhausted.stats);
  const left = new Set(["start", "a", "end"]);
  const right = new Set(["start", "b", "end"]);
  assert.notEqual(stateKey(initial, left), stateKey(initial, right));
  assert.equal(stateKey(initial, left), stateKey(initial, new Set(["a", "start", "end"])));

  const changed = structuredClone(initial);
  const key = stateKey(initial);
  changed.world.tick++;
  assert.notEqual(stateKey(changed), key);
  changed.world.tick = initial.world.tick;
  changed.task.constraints.deadlineTick = 1;
  assert.notEqual(stateKey(changed), key);
  changed.task = initial.task;
  const dose = changed.world.items["dose-1"]!;
  dose.ownerId = initial.task.actor;
  assert.notEqual(stateKey(changed), key);
  delete dose.ownerId;
  dose.state.reservedBy = initial.task.actor;
  assert.notEqual(stateKey(changed), key);
});

const modes: SearchMode[] = ["bfs", "bfs-visited", "direct", "direct-neighbor"];
const limits = { maxDepth: 8, maxExpansions: 100 };

test("direct checks only a forced non-move; direct-neighbor also checks the exact adjacent destination", () => {
  const initial = delivery();
  const travel = structuredClone(initial);
  travel.task.goal = { kind: "agentAt", locationId: "loc-0" };
  travel.task.constraints.allowedActions = ["move"];
  const route = search(travel, limits);
  assert.ok(route.finalState);
  const pickup = structuredClone(route.finalState);
  pickup.task.goal = { kind: "hasItem", agentId: initial.task.actor, itemId: "dose-1" };
  pickup.task.constraints.allowedActions = ["collect"];
  pickup.task.constraints.deadlineTick = pickup.world.tick;
  for (const [state, expected] of [[travel, [1, 1, 1, 0]], [pickup, [1, 1, 0, 0]]] as const) {
    const before = structuredClone(state);
    const baseline = search(state, limits);
    for (const [i, mode] of modes.entries()) {
      let transitions = 0;
      const result = search(state, limits, mode, {
        actionOptions,
        transition(s, action) {
          transitions++;
          return transition(s, action);
        },
      });
      assert.equal(result.status, "found", mode);
      assert.deepEqual(result.plan, baseline.plan);
      assert.deepEqual(result.finalState, baseline.finalState);
      assert.equal(result.stats.calls, expected[i]);
      assert.equal(result.stats.directChecks, 1 - expected[i]!);
      assert.equal(result.stats.expansions, expected[i]);
      if (!expected[i]) assert.equal(transitions, 1);
      assert.deepEqual(state, before);
    }
  }
  travel.task.goal = { kind: "agentAt", locationId: "loc-3" };
  const distant = search(travel, limits, "direct-neighbor");
  assert.deepEqual(distant.plan, search(travel, limits).plan);
  assert.equal(distant.plan.length, 2);
  assert.equal(distant.stats.directChecks, 0);
  assert.equal(distant.stats.calls, 1);
});

test("direct probes respect zero budgets, satisfied goals, deadlines and protected facts", () => {
  const state = delivery();
  state.task.goal = { kind: "agentAt", locationId: "loc-0" };
  state.task.constraints.allowedActions = ["move"];
  const zero = { maxDepth: 0, maxExpansions: 0 };
  for (const mode of modes) {
    const depth = search(state, zero, mode);
    const expansions = search(state, { ...zero, maxDepth: 1 }, mode);
    assert.equal(depth.status, "depth_limit");
    assert.equal(expansions.status, "expansion_limit");
    assert.equal(depth.stats.directChecks + expansions.stats.directChecks, 0);
    assert.throws(() => search(state, { ...limits, maxExpansions: -1 }, mode), RangeError);
    const done = search(state, limits, mode).finalState!;
    const satisfied = search(done, zero, mode);
    assert.equal(satisfied.status, "already_satisfied");
    assert.equal(satisfied.stats.directChecks, 0);
    assert.equal(satisfied.stats.expansions, 0);
  }
  for (const constraint of [
    { deadlineTick: state.world.tick - 1 },
    { protectedFacts: [{ kind: "agentAt" as const, locationId: "loc-1" }] },
  ]) {
    const restricted = structuredClone(state);
    Object.assign(restricted.task.constraints, constraint);
    const before = structuredClone(restricted);
    const fallback = search(restricted, limits, "direct-neighbor");
    assert.equal(fallback.status, "exhausted");
    assert.equal(fallback.stats.directChecks, 1);
    assert.equal(fallback.stats.calls, 1);
    assert.equal(fallback.stats.actionChecks, search(restricted, limits).stats.actionChecks);
    assert.deepEqual(restricted, before);
  }
});
