import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { acquireDose, decomposeGoal, type MethodTrace } from "../src/gom-htf/methods.js";
import { createScenario } from "../src/scenario.js";
import { applyAction, moveAgent, transferItemToAgent } from "../src/world.js";
import { issueReserveAction } from "../src/scenarios/medicine.js";

function scenario(name: string) {
  const { world } = createScenario({ seed: "a", iterations: 18, agentCount: 4, locationCount: 6 }, name);
  const actor = world.guildOrders["guild-delivery"]!.courierId!;
  const { goals } = rankGoals(world, actor);
  return { world, actor, guild: goals.find((g) => g.source === "guild")!, family: goals.find((g) => g.source === "family")! };
}

test("role trees propagate action, promise and deadline constraints without executing a step", () => {
  const { world, actor, guild, family } = scenario("medicine-control");
  const before = structuredClone(world);
  const journal: MethodTrace[] = [];
  const delivery = decomposeGoal(world, actor, guild, {}, journal);
  assert.ok(delivery.feasible);
  assert.equal(delivery.roleId, "healer");
  assert.equal(delivery.taskId, guild.taskId);
  assert.deepEqual(delivery.children.map((n) => n.name), ["direct_pickup", "travel", "deliver"]);
  const pickup = delivery.children[0]!.children.at(-1)!;
  assert.deepEqual(pickup.constraints.allowedActions, ["collect"]);
  assert.equal(pickup.constraints.deadlineTick, guild.deadlineTick);
  assert.ok(pickup.constraints.preconditions.some((p) => p.kind === "itemAvailable" && p.itemId === "dose-1"));
  assert.equal(decomposeGoal(world, actor, guild, { allowedActions: ["move", "complete"] }).reason, "action_forbidden");
  assert.equal(decomposeGoal(world, actor, guild, { deadlineTick: delivery.ticks - 2 }).reason, "deadline");
  assert.ok(decomposeGoal(world, actor, guild, { deadlineTick: delivery.ticks - 1 }).feasible);
  const limits = { protectedItems: ["dose-1"] };
  assert.equal(decomposeGoal(world, actor, guild, limits, journal).reason, "item_promised");
  const care = decomposeGoal(world, actor, family, limits, journal);
  assert.deepEqual(journal.map((entry) => [entry.name, entry.reason]), [
    ["deliver_medicine", undefined], ["deliver_medicine", "item_promised"], ["family_care", undefined],
  ]);
  assert.equal(decomposeGoal(world, actor, family, {
    protectedFacts: [{ kind: "agentAt", locationId: world.agents[actor]!.locationId }],
  }).reason, "protected_location");
  assert.ok(care.feasible);
  assert.equal(care.roleId, "family");
  assert.deepEqual(care.children.map((n) => n.name), ["travel", "care"]);
  assert.deepEqual(care.children.at(-1)?.constraints.protectedItems, ["dose-1"]);
  assert.deepEqual(world, before);
});

test("restricted stock blocks self-service but still permits a handover by the storekeeper", () => {
  const { world, actor, guild } = scenario("medicine-shortage");
  const limits = decomposeGoal(world, actor, guild).constraints;
  const warehouse = world.locations["loc-3"]!;
  assert.ok(acquireDose(world, actor, "dose-2", limits).feasible);
  warehouse.access.push({ requiredRole: "storekeeper" });
  assert.equal(acquireDose(world, actor, "dose-2", limits).reason, "pickup_restricted");
  assert.ok(decomposeGoal(world, actor, guild).feasible);
  moveAgent(world, actor, warehouse.id);
  assert.equal(transferItemToAgent(world, "dose-2", actor), false);

  const guarded = scenario("medicine-storekeeper");
  guarded.world.locations[warehouse.id]!.access = warehouse.access;
  const handover = acquireDose(guarded.world, actor, "dose-2", limits);
  assert.ok(handover.feasible);
  assert.equal(handover.name, "storekeeper_issue");
  const issue = issueReserveAction(guarded.world, actor);
  assert.equal(handover.children.at(-1)?.actor, issue.agentId);
  moveAgent(guarded.world, actor, warehouse.id);
  assert.ok(applyAction(issue, guarded.world).success);
  assert.equal(acquireDose(guarded.world, actor, "dose-2", limits).name, "already_held");
});
