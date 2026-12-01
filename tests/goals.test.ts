import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { createScenario } from "../src/scenario.js";

function healerScenario() {
  const { world } = createScenario({ seed: "goals", iterations: 20, agentCount: 4, locationCount: 6 }, "medicine-control");
  const order = world.guildOrders["guild-delivery"]!;
  const healer = world.agents[order.courierId!]!;
  healer.needs.duty = 10;
  healer.needs.social = 90;
  healer.relations[order.issuerId] = { trust: 0, conflict: 0 };
  healer.relations[world.tasks["family-care"]!.targetEntityIds[0]!] = { trust: 0, conflict: 0 };
  return { world, healer, order };
}

test("an approaching deadline moves guild duty ahead of family care", () => {
  const { world, healer, order } = healerScenario();
  const initial = rankGoals(world, healer.id);
  assert.deepEqual(initial.goals.map((goal) => [goal.source, goal.score]), [["family", 21], ["guild", 18]]);
  assert.equal(initial.selectedTaskId, "family-care");
  assert.deepEqual(rankGoals(world, healer.id), initial);

  world.tasks[order.id]!.deadlineTick = order.deadlineTick = 5;
  const urgent = rankGoals(world, healer.id);
  assert.equal(urgent.selectedTaskId, order.id);
  assert.equal(urgent.goals[0]!.components.urgency, 5);
  world.tasks[order.id]!.status = "blocked";
  const blocked = rankGoals(world, healer.id);
  assert.equal(blocked.goals[0]!.available, false);
  assert.equal(blocked.selectedTaskId, "family-care");
});

test("social need changes the choice and ties are independent of assignment order", () => {
  const { world, healer, order } = healerScenario();
  healer.needs.social = 20;
  assert.equal(rankGoals(world, healer.id).selectedTaskId, order.id);
  healer.needs.social = 90;
  assert.equal(rankGoals(world, healer.id).selectedTaskId, "family-care");

  healer.relations[order.issuerId]!.trust = 6;
  const tied = rankGoals(world, healer.id);
  assert.equal(tied.goals[0]!.score, tied.goals[1]!.score);
  assert.equal(tied.selectedTaskId, order.id);
  healer.activeTasks.reverse();
  assert.deepEqual(rankGoals(world, healer.id), tied);
  world.tasks["family-care"]!.deadlineTick = order.deadlineTick;
  assert.equal(rankGoals(world, healer.id).selectedTaskId, "family-care");
});
