import assert from "node:assert/strict";
import test from "node:test";
import { formatDemo } from "../src/demo.js";
import { generateSettlementQuest } from "../src/quests/generator.js";
import { goalGroup, ObstacleLog } from "../src/quests/obstacles.js";
import { runReplay, type SettlementSnapshot } from "../src/quests/replay.js";
import { advanceSettlementIntervention, startSettlementIntervention } from "../src/quests/settlement-player.js";
import { createScenario } from "../src/scenario.js";
import type { SettlementConfig } from "../src/scenarios/settlement.js";
import { civicAction, offerAction, orderAction } from "../src/settlement/actions.js";
import { productionAction } from "../src/settlement/production.js";
import { applyStock } from "../src/settlement/stock.js";
import { runSimulation } from "../src/simulation.js";
import type { SimAction, SimulationOptions, WorldState } from "../src/types.js";
import { advanceWorldTick, applyAction, moveAgent } from "../src/world.js";

const defense: SimulationOptions = {
  ai: "gom-htf", scenario: "settlement", seed: "F07", iterations: 34, agents: 16, locations: 12,
  settlement: { threatTicks: [2], treasury: 1, householdStock: { money: 0, tools: 1 },
    warehouseStock: { weapons: 1, wood: 0, medicine: 1 }, illnesses: [], medicineRestocks: [],
    harvestInterval: 18, householdFood: [0, 0] },
};

test("the player decides before the next NPC turn; only on-time completion of the same defense counts", () => {
  let fork: SettlementSnapshot | undefined;
  runSimulation(defense, { onSettlementDecision(snapshot) { fork ??= snapshot; return undefined; } });
  assert.ok(fork);
  assert.equal(fork.world.tick, 3);
  assert.ok(fork.actionResults.every((action) => action.tick < 3));
  assert.ok(fork.controller);
  const replay = runReplay(defense);
  const { main, settlement: report } = replay;
  assert.deepEqual(fork.schedule, main.initialConditions!.schedule);
  assert.deepEqual(fork.turnOrder, main.initialConditions!.turnOrder);
  assert.deepEqual(fork.world.events, main.world.events.slice(0, fork.world.events.length));
  const { obstacle, trial, refusal, quest, reason } = report!.checks[0]!;
  assert.equal(obstacle.taskId, "defense-2");
  assert.equal(obstacle.tick, 2);
  assert.equal(obstacle.deadlineTick, 28);
  assert.equal(obstacle.initialDeficit, true);
  assert.equal(obstacle.condition, "defense_budget");
  assert.equal(obstacle.quantity, 2);
  assert.equal(obstacle.available, 1);
  assert.equal(reason, "help_changed_outcome");
  assert.equal(refusal.completed, false);
  assert.deepEqual(refusal.events, main.world.events.slice(fork.world.events.length).filter((e) => e.tick <= 28));
  assert.equal(trial.completedAtTick, 11);
  assert.equal(trial.status, "delivered");
  assert.equal(trial.aid?.kind, "stock");
  assert.equal(trial.events.filter((e) => e.type === "player_request_accepted").length, 1);
  assert.ok(trial.events.every((e) => e.branchId === trial.branchId && e.tick <= 28));
  assert.equal(quest!.taskId, obstacle.taskId);
  assert.equal(quest!.completionEventId, trial.events.find((e) => e.payload.step === "pay_soldier")!.id);
  assert.equal(quest!.involvement.count, 4);
  assert.deepEqual(quest!.involvement.contributors.map((c) => c.agentId).sort(), ["guard", "ruler", "soldier", "storekeeper"]);
  assert.deepEqual(quest!.structure.filter((step) => step !== "travel"),
    ["report", "initial_shortage", "blockage", "accept_help", "delivery", "approval", "issue", "service", "payment"]);
  assert.equal(quest!.causalLinks.at(-1)!.eventId, quest!.completionEventId);
  const missingDelivery = { ...trial, events: trial.events.filter((e) => e.payload.step !== "player_deliver") };
  assert.equal(generateSettlementQuest(obstacle, refusal, missingDelivery).quest, null);
  assert.deepEqual(report!.quests, [quest]);
  assert.equal(main.world.agents.player, undefined);
  assert.match(formatDemo(replay), /Отказ:[\s\S]*не выполнено к такту 28[\s\S]*Помощь:[\s\S]*выполнено на такте 11/);
});

test("refusal, insufficient time, empty inventory and an incomplete observation cannot produce a quest", () => {
  const refused = runReplay(defense, "refuse").settlement!;
  assert.deepEqual(refused.checks[0]!.refusal, refused.checks[0]!.trial);
  assert.equal(refused.quests.length, 0);
  const exhausted = runReplay({ ...defense, settlement: { ...defense.settlement, playerTurns: 1 } }).settlement!;
  assert.equal(exhausted.checks[0]!.reason, "both_failed");
  assert.equal(exhausted.checks[0]!.trial.reason, "turn_budget");
  assert.equal(exhausted.checks[0]!.trial.playerCost, 1);
  const empty = runReplay({ ...defense, settlement: { ...defense.settlement, playerStock: {} } }).settlement!;
  assert.equal(empty.checks.length, 0);
  assert.equal(empty.firstChecked, null);
  assert.equal(empty.firstObstacle!.reason, "no_available_aid");
  assert.equal(empty.noAvailableAid, 1);
  assert.equal(empty.quests.length, 0);
  const short = runReplay({ ...defense, iterations: 28 }).settlement!;
  assert.equal(short.firstObstacle!.reason, "incomplete_observation");
  assert.equal(short.checks.length, 0);
  assert.ok(short.incompleteObservations > 0);
  assert.equal(runReplay({ ...defense, iterations: 29 }).settlement!.quests.length, 1);
});

test("sampling retains other groups and distinguishes a paid but unnecessary delivery", () => {
  const { main, settlement: report } = runReplay({ ...defense, ai: "scripted", iterations: 42,
    settlement: { householdStock: { money: 4 }, householdFood: [0, 0], smithyStock: { iron: 1, wood: 1 },
      treasury: 0, harvestInterval: 12 } });
  const { checks, totalObstacles, remainingObstacles, resolvedBeforeDecision, incompleteObservations,
    noAvailableAid, notSampled, noDecisionWindow, firstObstacle, firstChecked } = report!;
  assert.deepEqual(checks.map((c) => c.obstacle.group), ["production", "household"]);
  const [iron, wood] = main.obstacles!;
  assert.equal(iron!.resource, "iron");
  assert.equal(iron!.exclusionReason, "no_available_aid");
  assert.equal(firstObstacle!.id, iron!.id);
  assert.equal(firstObstacle!.reason, "no_available_aid");
  assert.equal(wood!.resource, "wood");
  assert.equal(wood!.decisionTick, iron!.decisionTick);
  assert.equal(firstChecked!.id, wood!.id);
  assert.equal(checks[0]!.obstacle.id, wood!.id);
  assert.equal(checks[0]!.reason, "help_changed_outcome");
  assert.equal(totalObstacles, main.obstacles!.length);
  assert.equal(remainingObstacles, totalObstacles - checks.length);
  assert.equal(noAvailableAid, 2);
  assert.equal(remainingObstacles, resolvedBeforeDecision + incompleteObservations + noAvailableAid + notSampled + noDecisionWindow);
  assert.ok(resolvedBeforeDecision > 0 && notSampled > 0);
  for (const { obstacle, refusal, trial, sharedEventCount } of checks) {
    assert.deepEqual(refusal.events, main.world.events.slice(sharedEventCount).filter((e) => e.tick <= obstacle.deadlineTick));
    assert.ok(trial.events.every((e) => e.payload.obstacleId === undefined || e.payload.obstacleId === obstacle.id ||
      e.type === "goal_unblocked"));
  }
  const meal = checks[1]!;
  assert.equal(meal.reason, "independent_success");
  assert.equal(meal.quest, null);
  assert.equal(meal.trial.status, "delivered");
  assert.equal(meal.trial.completedAtTick, 11);
  assert.equal(meal.refusal.completedAtTick, 11);
  const purchase = meal.trial.events.find((e) => e.payload.step === "player_buy")!;
  const changes = purchase.payload.changes as { ownerId: string; resource: string; before: number; after: number }[];
  assert.deepEqual(changes.filter((c) => c.resource === "money").map((c) => [c.ownerId, c.after - c.before]),
    [["player", -2], ["merchant", 2]]);
  assert.ok(meal.trial.events.some((e) => e.payload.step === "player_deliver" && e.taskId === meal.obstacle.taskId));
});

function fixture(settings: Partial<SettlementConfig> = {}) {
  const scenario = createScenario({ seed: "F07", iterations: 40, agentCount: 16, locationCount: 12,
    settlement: { threatTicks: [0], illnesses: [], medicineRestocks: [], warehouseStock: { weapons: 1, wood: 0 },
      ...settings } }, "settlement");
  const { world, config } = scenario;
  for (const agent of Object.values(world.agents)) agent.needs.food = 0;
  advanceWorldTick(world, scenario.onTick!(world));
  const log = new ObstacleLog(scenario.initialConditions!.world.settlement!.stocks, config.settlement!.observationTicks);
  return { world, log, settings: config.settlement!, onTick: scenario.onTick! };
}

function apply(world: WorldState, action: SimAction) {
  const result = applyAction(action, world);
  assert.ok(result.success, result.reason);
  return result.events;
}

test("a threshold crossing, not the closest event, starts an interval; replenishment ends it", () => {
  const { world, log } = fixture({ treasury: 2 });
  apply(world, civicAction(world, "guard", "defense-0", "report"));
  const change = (id: string, spend: boolean, owner = "treasury") => {
    const event = applyStock(world, "ruler", { kind: "stockOperation", operationId: id,
      movements: [spend ? { kind: "consume", from: owner, resource: "money", quantity: 1 }
        : { kind: "produce", to: owner, resource: "money", quantity: 1 }] });
    assert.ok(event);
    world.events.push(event);
    return event.id;
  };
  const debit = change("wage", true);
  change("unrelated", true, "family-1");
  log.observe(world);
  log.observe(world);
  assert.equal(log.history.length, 1);
  assert.equal(log.history[0]!.cause, "consumption");
  assert.deepEqual(log.history[0]!.eventIds, [debit, log.history[0]!.id]);
  change("tax", false);
  log.observe(world);
  world.tick++;
  assert.deepEqual(log.decisions(world, 40), []);
  assert.equal(log.history[0]!.resolvedBeforeDecision, true);
  const next = change("second-wage", true);
  log.observe(world);
  world.tick++;
  log.observe(world);
  assert.equal(log.history.length, 2);
  assert.equal(log.decisions(world, 40)[0]!.eventIds[0], next);
});

function forge() {
  const { world, settings } = fixture({ threatTicks: [], smithyStock: { iron: 1, wood: 1 },
    warehouseStock: { wood: 1 }, playerStock: { money: 4 } });
  const orders = (["tools", "weapons"] as const).map((resource, index) => {
    const offer = offerAction(world, `family-${index + 1}-adult-1`, { kind: "forge", executorId: "smith",
      resource, quantity: 1, deadlineTick: 18 });
    apply(world, offer);
    return offer.taskId!;
  });
  for (const id of orders) {
    world.tick++;
    apply(world, orderAction(world, "smith", id, "accept"));
  }
  world.tick++;
  return { world, settings, orders };
}

test("aid is checked at the decision tick, and only the first available obstacle uses the slot", () => {
  const { world, orders } = forge();
  const log = new ObstacleLog(structuredClone(world.settlement!.stocks), 8);
  apply(world, productionAction(world, "smith", "forge_tool", orders[0]));
  log.observe(world);
  const [iron, wood] = log.history;
  assert.deepEqual(log.history.map((o) => o.resource), ["iron", "wood"]);
  world.tick++;
  world.settlement!.stocks.player!.iron = 1;
  log.observe(world);
  const before = structuredClone(world);
  assert.deepEqual(log.decisions(world, 40), [iron]);
  assert.equal(wood!.exclusionReason, "not_sampled");
  assert.deepEqual(world, before);
});

test("two valid first choices of the smith block different orders on the very same snapshot", () => {
  const { world, orders } = forge();
  for (const [index, recipe] of (["forge_tool", "forge_weapon"] as const).entries()) {
    const branch = structuredClone(world);
    const log = new ObstacleLog(world.settlement!.stocks, 8);
    log.observe(branch);
    assert.equal(log.history.length, 0);
    const events = apply(branch, productionAction(branch, "smith", recipe, orders[index]));
    const debit = events.find((e) => e.type === "stock_changed")!;
    log.observe(branch);
    assert.deepEqual(log.history.map((o) => o.resource), ["iron", "wood"]);
    for (const obstacle of log.history) {
      assert.equal(obstacle.taskId, orders[1 - index]);
      assert.equal(obstacle.sourceTaskId, orders[index]);
      assert.equal(obstacle.eventIds[0], debit.id);
      assert.equal(obstacle.cause, "consumption");
      assert.equal(obstacle.ownerId, "smithy");
    }
  }
  assert.deepEqual(world.settlement!.stocks.smithy, { iron: 1, wood: 1 });
});

test("reserve release requires a permit and transfers the exact quantity to the smithy", () => {
  const { world, orders, settings } = forge();
  const log = new ObstacleLog(structuredClone(world.settlement!.stocks), 8);
  apply(world, productionAction(world, "smith", "forge_tool", orders[0]));
  log.observe(world);
  const obstacle = log.history.find((o) => o.resource === "wood")!;
  world.tick++;
  const player = startSettlementIntervention(world, obstacle, "help");
  assert.equal(player.aid?.kind, "reserve");
  while (player.status === "active" && !player.permitId) {
    advanceSettlementIntervention(world, player, settings);
    world.tick++;
  }
  const invalid = structuredClone(world);
  const wrongPermit = { ...structuredClone(player), permitId: "unrelated" };
  for (; wrongPermit.status === "active"; invalid.tick++) advanceSettlementIntervention(invalid, wrongPermit, settings);
  assert.equal(wrongPermit.reason, "invalid_permit");
  assert.equal(invalid.settlement!.stocks.warehouse!.wood, 1);
  const empty = structuredClone(world);
  const interrupted = structuredClone(player);
  const spent = applyStock(empty, "storekeeper", { kind: "stockOperation", operationId: "other-recipient",
    movements: [{ kind: "consume", from: "warehouse", resource: "wood", quantity: 1 }] });
  assert.ok(spent);
  empty.events.push(spent);
  for (; interrupted.status === "active"; empty.tick++) advanceSettlementIntervention(empty, interrupted, settings);
  assert.equal(interrupted.reason, "stock_unavailable");
  assert.equal(empty.settlement!.stocks.smithy!.wood, 0);
  for (; player.status === "active"; world.tick++) advanceSettlementIntervention(world, player, settings);
  assert.equal(player.status, "delivered");
  const permit = world.events.find((e) => e.type === "player_authorized")!;
  const issue = world.events.find((e) => e.payload.step === "player_issue")!;
  assert.equal(issue.payload.permitId, permit.id);
  assert.ok(permit.tick < issue.tick);
  assert.equal(world.settlement!.stocks.warehouse!.wood, 0);
  assert.equal(world.settlement!.stocks.smithy!.wood, 1);
  assert.equal(world.settlement!.stocks.player!.wood, 0);
});

test("a refusal is linked to its own defense obligation, not to an unrelated shortage", () => {
  const { world, log } = fixture({ warehouseStock: {} });
  apply(world, civicAction(world, "guard", "defense-0", "report"));
  const offer = offerAction(world, "ruler", { kind: "forge", executorId: "smith", resource: "weapons",
    quantity: 1, deadlineTick: 10, defenseId: "defense-0" });
  apply(world, offer);
  const denial = apply(world, orderAction(world, "smith", offer.taskId!, "refuse")).find((e) => e.type === "order_refused")!;
  log.observe(world);
  const obstacle = log.history[0]!;
  assert.equal(obstacle.group, "civic");
  assert.equal(obstacle.cause, "refusal");
  assert.equal(obstacle.taskId, "defense-0");
  assert.equal(obstacle.sourceTaskId, offer.taskId);
  assert.equal(obstacle.eventIds[0], denial.id);
});

test("supply inherits the defense obligation and a reserved item is not a physical debit", () => {
  const { world, log } = fixture({ warehouseStock: {}, smithyStock: { wood: 0, iron: 1 } });
  apply(world, civicAction(world, "guard", "defense-0", "report"));
  const offer = offerAction(world, "ruler", { kind: "forge", executorId: "smith", resource: "weapons",
    quantity: 1, deadlineTick: 10, defenseId: "defense-0" });
  apply(world, offer);
  apply(world, orderAction(world, "smith", offer.taskId!, "accept"));
  const supply = offerAction(world, "smith", { kind: "supply", executorId: "woodcutter", resource: "wood",
    quantity: 1, deadlineTick: 10, originTaskId: offer.taskId });
  apply(world, supply);
  assert.equal(goalGroup(world, world.tasks[supply.taskId!]!), "civic");
  const refusal = apply(world, orderAction(world, "woodcutter", supply.taskId!, "refuse")).find((e) => e.type === "order_refused")!;
  log.observe(world);
  assert.equal(log.history[0]!.taskId, offer.taskId);
  assert.equal(log.history[0]!.cause, "refusal");
  assert.equal(log.history[0]!.eventIds[0], refusal.id);

  const other = fixture({ merchantStock: { food: 1 } });
  const buy = (actor: string) => offerAction(other.world, actor, { kind: "buy", executorId: "merchant",
    resource: "food", quantity: 1, deadlineTick: 12 });
  const first = buy("family-1-adult-1"), second = buy("family-2-adult-1");
  apply(other.world, first);
  apply(other.world, second);
  const reservation = apply(other.world, orderAction(other.world, "merchant", first.taskId!, "accept"))
    .find((e) => e.type === "order_accepted")!;
  other.log.observe(other.world);
  const block = other.log.history[0]!;
  assert.equal(block.taskId, second.taskId);
  assert.equal(block.cause, "reservation");
  assert.equal(block.eventIds[0], reservation.id);
  assert.equal(other.world.settlement!.stocks.merchant!.food, 1);
});

test("a denied purchase for one meal never becomes evidence for another family member", () => {
  const { world, log, onTick } = fixture({ threatTicks: [], householdFood: [0, 0], householdStock: { money: 4 } });
  const actor = "family-1-adult-1", child = "family-1-child";
  world.settlement!.nextHarvestTick["family-1"] = 20;
  for (const id of [actor, child]) world.agents[id]!.needs.food = 65;
  world.tick++;
  advanceWorldTick(world, onTick(world));
  const meal = `meal-${child}-1`;
  const buy = offerAction(world, actor, { kind: "buy", executorId: "merchant", resource: "food",
    quantity: 1, deadlineTick: 10, originTaskId: meal });
  apply(world, buy);
  const denial = apply(world, orderAction(world, "merchant", buy.taskId!, "refuse")).find((e) => e.type === "order_refused")!;
  log.observe(world);
  assert.equal(log.history.length, 2);
  assert.equal(log.history.find((o) => o.taskId === meal)!.eventIds[0], denial.id);
  const other = log.history.find((o) => o.taskId !== meal)!;
  assert.equal(other.cause, "initial_shortage");
  assert.ok(!other.eventIds.includes(denial.id));
});

test("taking over a loaded trip frees the courier and transports one unit without duplicating it", () => {
  const { world, log, settings, onTick } = fixture({ warehouseStock: { weapons: 1, wood: 1 },
    playerStock: {}, playerTurns: 14, mealDeadlineTicks: 15 });
  const worker = "family-1-adult-1", trip = "transport-defense-0";
  apply(world, civicAction(world, "guard", "defense-0", "report"));
  world.tick++;
  apply(world, civicAction(world, "ruler", "defense-0", "authorize"));
  world.tick++;
  const called = apply(world, civicAction(world, "ruler", "defense-0", "call_worker", worker))
    .find((e) => e.payload.transportId === trip)!;
  moveAgent(world, worker, "warehouse");
  apply(world, civicAction(world, "storekeeper", trip, "load"));
  world.agents[worker]!.needs.food = 65;
  world.tick++;
  advanceWorldTick(world, onTick(world));
  log.observe(world);
  const obstacle = log.history.find((o) => o.agentId === worker)!;
  assert.equal(obstacle.cause, "occupation");
  assert.equal(obstacle.sourceTaskId, trip);
  assert.equal(obstacle.eventIds[0], called.id);
  world.tick++;
  const player = startSettlementIntervention(world, obstacle, "help");
  assert.equal(player.aid?.kind, "takeover");
  for (; player.status === "active"; world.tick++) advanceSettlementIntervention(world, player, settings);
  assert.equal(player.status, "delivered");
  assert.equal(world.agents[worker]!.occupation, undefined);
  assert.ok(!world.agents[worker]!.activeTasks.includes(trip));
  assert.equal(world.settlement!.stocks[worker]!.wood, 0);
  assert.equal(world.settlement!.stocks.outpost!.wood, 1);
  assert.equal(world.settlement!.stocks.player!.wood, 0);
  apply(world, civicAction(world, "ruler", trip, "pay_worker"));
  assert.equal(world.settlement!.stocks.player!.money, 1);
});
