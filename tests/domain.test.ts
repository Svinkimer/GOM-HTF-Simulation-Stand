import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { acquireDose, decomposeGoal, type MethodNode } from "../src/gom-htf/methods.js";
import { createScenario } from "../src/scenario.js";
import { candidateActions, createSearchState, goalReached, searchTaskForStep, transition } from "../src/search/domain.js";
import type { WorldState } from "../src/types.js";
import { applyAction, moveAgent } from "../src/world.js";

function fixture(scenario: string) {
  const { world } = createScenario({ seed: "a", iterations: 18, agentCount: 4, locationCount: 6 }, scenario);
  const actor = world.guildOrders["guild-delivery"]!.courierId!;
  const goal = rankGoals(world, actor).goals.find((g) => g.source === "guild")!;
  return { world, actor, tree: decomposeGoal(world, actor, goal) };
}

function checkStep(world: WorldState, step: MethodNode) {
  const state = createSearchState(world, searchTaskForStep("guild-delivery", step));
  const before = structuredClone(state);
  assert.equal(goalReached(state), false);
  const candidates = candidateActions(state);
  const chosen = candidates.find((action) => step.action !== "move" || action.targetLocationId === step.locationId);
  assert.ok(chosen);
  for (const action of candidates) {
    const actual = structuredClone(world);
    assert.ok(applyAction(action, actual).success);
    actual.tick++;
    const trial = transition(state, action);
    assert.ok(trial);
    assert.deepEqual(trial.world, { ...actual, events: [] });
  }
  assert.deepEqual(state, before);
  const next = transition(state, chosen)!;
  assert.ok(goalReached(next));
  return next.world;
}

test("trial moves, pickup and delivery match execution without changing the source world", () => {
  const { world, tree } = fixture("medicine-control");
  const before = structuredClone(world);
  const steps = tree.children.flatMap((node) => node.children.length ? node.children : [node]);
  assert.deepEqual(steps.map((step) => step.action), ["move", "collect", "move", "complete"]);
  const result = steps.reduce(checkStep, world);
  assert.equal(result.guildOrders[tree.taskId]?.status, "fulfilled");
  assert.equal(result.items["dose-1"]?.quantity, 0);
  assert.deepEqual(world, before);
});

test("trial handover targets the recipient and respects promises, protected facts and the deadline", () => {
  const { world, actor, tree } = fixture("medicine-storekeeper");
  moveAgent(world, actor, "loc-3");
  const issue = acquireDose(world, actor, "dose-2", tree.constraints).children.at(-1)!;
  const before = structuredClone(world);
  assert.equal(checkStep(world, issue).items["dose-2"]?.ownerId, actor);
  const task = searchTaskForStep(tree.taskId, issue);
  const [action] = candidateActions(createSearchState(world, task));
  assert.ok(action);
  for (const restriction of [
    { protectedItems: ["dose-2"] },
    { deadlineTick: world.tick - 1 },
    { protectedFacts: [{ kind: "hasItem" as const, itemId: "dose-2", agentId: issue.actor }] },
  ]) {
    const state = createSearchState(world, { ...task, constraints: { ...task.constraints, ...restriction } });
    assert.deepEqual(candidateActions(state), []);
    assert.equal(transition(state, action), null);
    assert.equal(state.world.items["dose-2"]?.ownerId, issue.actor);
  }
  assert.deepEqual(world, before);
});
