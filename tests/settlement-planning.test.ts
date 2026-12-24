import assert from "node:assert/strict";
import test from "node:test";
import { rankGoals } from "../src/gom-htf/goals.js";
import { decomposeGoal } from "../src/gom-htf/methods.js";
import { createAiPlugin, listAiPlugins } from "../src/plugins.js";
import { createScenario } from "../src/scenario.js";
import { candidateActions, createSearchState, goalReached, searchTaskForStep, transition } from "../src/search/domain.js";
import { offerAction, orderAction } from "../src/settlement/actions.js";
import { settlementOptions } from "../src/settlement/methods.js";
import { availableStock } from "../src/settlement/stock.js";
import { runSimulation } from "../src/simulation.js";
import type { AiPluginId, SimAction, Stock, WorldState } from "../src/types.js";
import { advanceWorldTick, applyAction, canApplyAction, moveAgent, snapshotWorld } from "../src/world.js";

const parent = "family-1-adult-1", sibling = "family-1-adult-2", neighbor = "family-2-adult-1";
const child = "family-1-child", meal = `meal-${child}-0`;
const plugins = listAiPlugins().map((entry) => entry.id);

function fixture(stock: Stock, hunger = [child]) {
  const scenario = createScenario({
    seed: "F05", iterations: 30, agentCount: 16, locationCount: 12,
    settlement: { householdFood: [0, 0], householdStock: stock, marketInterval: 1,
      threatTicks: [], illnesses: [], medicineRestocks: [], merchantStock: {} },
  }, "settlement");
  const { world } = scenario;
  for (const agent of Object.values(world.agents)) agent.needs.food = hunger.includes(agent.id) ? 65 : 0;
  advanceWorldTick(world, scenario.onTick!(world));
  return scenario;
}

function apply(world: WorldState, action: SimAction) {
  const result = applyAction(action, world);
  assert.ok(result.success, result.reason);
  return result;
}

function compare({ world, config }: ReturnType<typeof fixture>, actor = parent) {
  const before = structuredClone(world);
  const options = settlementOptions(world, actor);
  assert.ok(options.every((o) => canApplyAction(o.first, world).ok));
  const choices = new Map<AiPluginId, string>();
  for (const ai of plugins) {
    const plugin = createAiPlugin(ai);
    const context = { scenario: config, tick: world.tick };
    const plan = plugin.buildPlan(actor, snapshotWorld(world), context);
    const action = plugin.selectAction(actor, snapshotWorld(world), context);
    assert.deepEqual(world, before, ai);
    assert.deepEqual(settlementOptions(world, actor), options);
    assert.ok(action, ai);
    assert.equal(plan.goalTaskId, action.taskId);
    assert.equal(plan.actions[0]!.id, action.id);
    assert.ok(plan.actions.every((step) => step.agentId === actor && step.cost === 1));
    assert.ok(canApplyAction(action, world).ok);
    const { planId, stepIndex, ...first } = action;
    assert.ok(options.some((o) => o.first.id === action.id));
    assert.deepEqual(first, options.find((o) => o.first.id === action.id)!.first);
    choices.set(ai, action.taskType);
  }
  return choices;
}

test("all six planners see the same primitives, but the scripted reply is not a shared policy", () => {
  const scenario = fixture({ food: 1, grain: 2 });
  const { world } = scenario;
  const offer = offerAction(world, neighbor, { kind: "neighbor", executorId: parent,
    resource: "grain", quantity: 1, deadlineTick: 12 });
  apply(world, offer);
  const options = settlementOptions(world, parent);
  assert.deepEqual(options.map((o) => [o.taskId, o.first.taskType, o.ticks]), [
    [offer.taskId, "order_accept", 1], [offer.taskId, "order_refuse", 1],
    [meal, "feed_dependent", 1], [meal, "cook", 2],
  ]);
  const choices = compare(scenario);
  assert.equal(choices.get("scripted"), "order_accept");
  assert.equal(choices.get("htn"), "feed_dependent");
  assert.equal(choices.get("goap"), "feed_dependent");
  assert.equal(choices.get("ghtn"), "feed_dependent");
  assert.equal(choices.get("ma-htn"), "feed_dependent");
  assert.equal(choices.get("gom-htf"), "feed_dependent");
  assert.deepEqual(world.settlement!.orders[offer.taskId!]!.history.map((h) => h.status), ["offered"]);
});

test("GOAP compares complete local costs while HTN follows the first assignment", () => {
  const scenario = fixture({ food: 1, grain: 2 });
  const { world, config } = scenario;
  const offer = offerAction(world, neighbor, { kind: "neighbor", executorId: parent,
    resource: "grain", quantity: 1, deadlineTick: 12 });
  apply(world, offer);
  apply(world, orderAction(world, parent, offer.taskId!, "accept"));
  world.tasks[offer.taskId!]!.priority = world.tasks[meal]!.priority;
  world.agents[parent]!.activeTasks = [offer.taskId!, meal];
  const choices = compare(scenario);
  assert.equal(choices.get("htn"), "move");
  assert.equal(choices.get("goap"), "feed_dependent");
  // With the cheaper path removed, the costed plan includes both edges and the actual transfer.
  const onlyDelivery = structuredClone(world);
  apply(onlyDelivery, settlementOptions(onlyDelivery, sibling).find((o) => o.name === "serve_meal")!.first);
  const plan = createAiPlugin("goap").buildPlan(parent, onlyDelivery, { scenario: config, tick: 0 });
  assert.deepEqual(plan.taskTypes, ["move", "move", "order_deliver"]);
  assert.equal(plan.actions.reduce((cost, a) => cost + a.cost, 0), 3);
  assert.equal(onlyDelivery.settlement!.orders[offer.taskId!]!.status, "accepted");
});

test("changing only a soft deadline changes urgency, not the set of actions or HTN method order", () => {
  const scenario = fixture({ food: 1, grain: 1 }, [child, parent]);
  const { world } = scenario;
  const before = compare(scenario);
  const options = settlementOptions(world, parent).map((o) => o.first);
  world.tasks[`meal-${parent}-0`]!.deadlineTick = world.tick;
  const after = compare(scenario);
  assert.deepEqual(settlementOptions(world, parent).map((o) => o.first), options);
  for (const ai of ["ghtn", "gom-htf"] as const) {
    assert.equal(before.get(ai), "feed_dependent");
    assert.equal(after.get(ai), "eat");
  }
  assert.equal(after.get("htn"), before.get("htn"));
  assert.equal(after.get("scripted"), before.get("scripted"));
});

test("changing only the food balance switches the method without advancing time or consuming grain", () => {
  const scenario = fixture({ food: 1, grain: 1 });
  const { world, config } = scenario;
  const before = compare(scenario);
  world.settlement!.stocks["family-1"]!.food = 0;
  const after = compare(scenario);
  for (const ai of plugins) {
    assert.equal(before.get(ai), "feed_dependent");
    assert.equal(after.get(ai), "cook");
  }
  for (const ai of ["goap", "gom-htf"] as const) {
    const plan = createAiPlugin(ai).buildPlan(parent, world, { scenario: config, tick: world.tick });
    assert.deepEqual(plan.taskTypes, ["cook", "feed_dependent"]);
  }
  assert.equal(world.settlement!.stocks["family-1"]!.grain, 1);
});

test("a promise of two units protects both from cooking, while an extra unit is usable", () => {
  const { world } = fixture({ grain: 2 });
  const state = world.settlement!;
  state.nextHarvestTick["family-1"] = 10;
  state.stocks["family-2"]!.grain = 0;
  const offer = offerAction(world, neighbor, { kind: "neighbor", executorId: parent,
    resource: "grain", quantity: 2, deadlineTick: 12 });
  apply(world, offer);
  apply(world, orderAction(world, parent, offer.taskId!, "accept"));
  assert.equal(availableStock(world, "family-1", "grain"), 0);
  assert.equal(rankGoals(world, parent).goals.find((g) => g.taskId === meal)?.blockedReason, "reserved_stock");
  assert.ok(!settlementOptions(world, parent).some((o) => o.first.taskType === "cook"));
  state.stocks["family-1"]!.grain = 3;
  const goal = rankGoals(world, parent).goals.find((g) => g.taskId === meal)!;
  assert.equal(goal.available, true);
  const method = decomposeGoal(world, parent, goal);
  assert.equal(method.name, "cook_meal");
  const search = createSearchState(world, searchTaskForStep(meal, method.children[0]!));
  const [cook] = candidateActions(search);
  assert.ok(cook);
  assert.equal(goalReached(search), false);
  assert.equal(transition(search, { ...cook, agentId: sibling }), null);
  const cooked = transition(search, cook)!;
  assert.ok(goalReached(cooked));
  assert.equal(cooked.world.settlement!.stocks["family-1"]!.grain, 2);
  assert.equal(state.stocks["family-1"]!.grain, 3);
  assert.equal(state.orders[offer.taskId!]!.status, "accepted");
});

test("MA-HTN assigns a shared meal to one parent and waits for the other actor's real turn", () => {
  const { world, config } = fixture({ grain: 1 });
  const plugin = createAiPlugin("ma-htn");
  const ctx = { scenario: config, tick: 0 };
  assert.equal(plugin.selectAction(sibling, world, ctx), null);
  const cook = plugin.selectAction(parent, world, ctx)!;
  assert.equal(cook.taskType, "cook");
  assert.equal(world.settlement!.stocks["family-1"]!.grain, 1);
  assert.equal(world.tasks[meal]!.status, "open");
  plugin.onActionResult(apply(world, cook), world);
  assert.equal(world.settlement!.stocks["family-1"]!.food, 2);
  assert.equal(world.tasks[meal]!.status, "open");
});

test("only an independent supplier can accept, extract and hand over a requested batch", () => {
  for (const ai of plugins) {
    const { world, config } = fixture({ money: 4 }, []);
    world.settlement!.stocks.smithy = {};
    const plugin = createAiPlugin(ai);
    const turn = (actor: string) => {
      const action = plugin.selectAction(actor, world, { scenario: config, tick: world.tick });
      if (action) {
        assert.equal(action.agentId, actor);
        plugin.onActionResult(apply(world, action), world);
      }
      world.tick++;
      return action;
    };
    assert.equal(turn(parent)?.taskType, "order_offer");
    assert.equal(turn("smith")?.taskType, "order_accept");
    assert.equal(turn("smith")?.taskType, "order_offer");
    assert.equal(turn("smith")?.taskType, "order_offer");
    assert.equal(turn("smith"), null);
    assert.deepEqual(world.settlement!.stocks.smithy, {});
    assert.equal(turn("miner")?.taskType, "order_accept");
    assert.equal(turn("miner")?.taskType, "mine_iron");
    assert.equal(turn("miner")?.taskType, "move");
    assert.equal(turn("miner")?.taskType, "order_deliver");
    assert.equal(world.settlement!.stocks.smithy.iron, 1);
    assert.equal(turn("smith"), null);
    assert.equal(world.settlement!.stocks.smithy.tools, undefined);
  }
});

test("GOM-HTF replaces a meal method after a sale and keeps the reason for the change", () => {
  const { world, config, onTick } = fixture({ food: 1, grain: 1 });
  const plugin = createAiPlugin("gom-htf");
  moveAgent(world, parent, "field");
  const context = () => ({ scenario: config, tick: world.tick });
  const home = plugin.selectAction(parent, world, context())!;
  assert.equal(home.taskType, "move");
  plugin.onActionResult(apply(world, home), world);
  const sale = offerAction(world, sibling, { kind: "sell", executorId: "merchant",
    resource: "food", quantity: 1, deadlineTick: 5 });
  world.settlement!.stocks.merchant!.money = 1;
  apply(world, sale);
  apply(world, orderAction(world, "merchant", sale.taskId!, "accept"));
  world.tick++;
  advanceWorldTick(world, onTick!(world));
  moveAgent(world, sibling, "market");
  const transfer = apply(world, orderAction(world, "merchant", sale.taskId!, "deliver"));
  for (const event of transfer.events) plugin.onWorldEvent(event, world);
  assert.equal(plugin.selectAction(parent, world, context())?.taskType, "cook");
  const next = plugin.getDiagnostics().plans.at(-1)!;
  assert.equal(next.goalTaskId, meal);
  assert.equal(next.planning?.change?.reason, "sale");
  assert.equal(next.planning?.methods[0]?.name, "cook_meal");
  assert.equal(world.tasks[meal]!.status, "open");
});

test("an explicit refusal releases payment and prompts a new intention, not a fictional delivery", () => {
  const { world, config, onTick } = fixture({ money: 3, food: 1 }, []);
  const plugin = createAiPlugin("gom-htf");
  const offer = plugin.selectAction(parent, world, { scenario: config, tick: 0 })!;
  assert.equal(offer.taskType, "order_offer");
  plugin.onActionResult(apply(world, offer), world);
  assert.equal(availableStock(world, "family-1", "money"), 0);
  const refused = apply(world, orderAction(world, "smith", offer.taskId!, "refuse"));
  for (const event of refused.events) plugin.onWorldEvent(event, world);
  world.tick++;
  world.agents[child]!.needs.food = 65;
  advanceWorldTick(world, onTick!(world));
  const next = plugin.selectAction(parent, world, { scenario: config, tick: world.tick });
  assert.equal(next?.taskType, "feed_dependent");
  assert.equal(plugin.getDiagnostics().plans.at(-1)?.planning?.change?.reason, "order_refused");
  assert.equal(availableStock(world, "family-1", "money"), 3);
  assert.equal(world.settlement!.stocks["family-1"]!.tools, undefined);
});

test("GOM-HTF resumes a courier's interrupted obligation without loading or unloading twice", () => {
  const id = "transport-defense-0";
  const progress: { tick: number; steps: number; status: string }[] = [];
  const result = runSimulation({
    ai: "gom-htf", scenario: "settlement", seed: "full", iterations: 30, agents: 16, locations: 12,
    settlement: { threatTicks: [0], treasury: 5, householdFood: [0, 0], householdStock: { money: 2 },
      merchantStock: { money: 0, food: 1 }, warehouseStock: { weapons: 0, wood: 1, medicine: 1 },
      smithyStock: {}, illnesses: [{ tick: 13, agentId: neighbor }], medicineRestocks: [], harvestInterval: 18 },
  }, {
    onPlanningRequest({ world, intentions, scenario }) {
      assert.deepEqual(scenario.settlement!.illnesses, []);
      assert.deepEqual(scenario.settlement!.threatTicks, []);
      const trip = intentions.intentions[id];
      if (intentions.agentId === neighbor && trip) progress.push({ tick: world.tick, steps: trip.completedSteps.length, status: trip.status });
    },
  });
  const plans = result.diagnostics.plans.filter((p) => p.agentId === neighbor);
  const interrupted = plans.find((p) => p.planning?.change?.reason === "illness_started")!;
  const resumed = plans.find((p) => p.planning?.change?.resumed)!;
  assert.equal(interrupted.planning?.change?.from, id);
  assert.equal(resumed.planning?.change?.reason, "recovered");
  assert.equal(resumed.goalTaskId, id);
  const paused = progress.filter((p) => p.tick > interrupted.createdAtTick && p.tick <= resumed.createdAtTick);
  assert.ok(paused.length > 0 && paused.every((p) => p.status === "blocked" && p.steps === paused[0]!.steps));
  assert.equal(progress.find((p) => p.tick === resumed.createdAtTick + 1)?.steps, paused[0]!.steps + 1);
  const steps = result.actionResults.filter(({ action }) => action.taskId === id);
  assert.deepEqual(steps.filter(({ action }) => action.taskType !== "move").map(({ action }) => action.taskType),
    ["load", "unload", "return_home", "pay_worker"]);
  assert.equal(result.world.tasks[id]!.status, "completed");
  assert.equal(result.world.settlement!.stocks.outpost!.wood, 1);
  assert.ok(result.actionResults.every((r) => r.success));
});
