import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, parseCliArgs } from "../src/cli.js";
import { createAiPlugin, listAiPlugins, normalizePluginId } from "../src/plugins.js";
import { createScenario } from "../src/scenario.js";
import { civicAction, moveStep, offerAction, orderAction } from "../src/settlement/actions.js";
import { productionAction, type Recipe } from "../src/settlement/production.js";
import { availableStock, prepareStock } from "../src/settlement/stock.js";
import { advanceWorldTick, applyAction, canApplyAction, finishWorldTick, moveAgent, taskIsActive, taskIsAvailable } from "../src/world.js";
import { runSimulation } from "../src/simulation.js";
import type { AiPluginId, BenchmarkMetrics, SimAction, SimulationOptions, SimulationProgress, StockOperation } from "../src/types.js";

const implementedPlugins: AiPluginId[] = ["scripted", "goap", "htn", "ghtn", "ma-htn", "gom-htf"];

test("registry exposes all six AI plugins", () => {
  const plugins = listAiPlugins();
  assert.deepEqual(
    plugins.filter((plugin) => plugin.implemented).map((plugin) => plugin.id).sort(),
    [...implementedPlugins].sort(),
  );
  assert.equal(createAiPlugin("gom-htf").architecture, "GOM_HTF");
});

test("GOM-HTF repeats a delivery and reports unavailable goals without counting idle turns", () => {
  const options = { ai: "gom-htf", scenario: "medicine-control", seed: "a", iterations: 18, agents: 4, locations: 6 } as const;
  const { world, diagnostics } = runSimulation(options);
  assert.deepEqual(world.events, runSimulation(options).world.events);
  assert.equal(world.guildOrders["guild-delivery"]?.status, "fulfilled");
  const delivery = diagnostics.plans.find((plan) => plan.goalTaskId === "guild-delivery");
  assert.deepEqual(delivery?.actions.map((action) => action.actionType), ["move", "collect", "move", "complete"]);
  assert.equal(delivery?.planning?.methods[0]?.name, "deliver_medicine");
  assert.ok(delivery?.planning?.searches.some((search) => search.status === "found"));
  assert.equal(diagnostics.plansBuilt, diagnostics.plans.length);
  assert.ok(diagnostics.plans.every((plan) => plan.actions.some((action) => action.actionType !== "wait")));
  assert.ok(diagnostics.selections.some((s) => !s.planId && s.refusal?.reason === "no_active_goal"));

  const shortage = runSimulation({ ...options, scenario: "medicine-shortage" });
  assert.equal(shortage.diagnostics.selections.filter((s) => !s.planId && s.refusal?.reason === "missing_dose").length, 1);
});

test("CLI separates simulation options from output flags", () => {
  const { simulation, json, quiet, verbose } = parseCliArgs([
    "--ai=MA_HTN", "--iterations=12", "--agents=7", "--locations=5", "--seed=abc", "--json", "--verbose",
  ]);
  assert.equal(simulation.ai, "ma-htn");
  assert.equal(simulation.iterations, 12);
  assert.equal(simulation.agents, 7);
  assert.equal(simulation.locations, 5);
  assert.equal(simulation.seed, "abc");
  assert.ok(json && quiet && verbose);
  assert.ok(parseCliArgs(["--no-progress"]).quiet);
  assert.equal(normalizePluginId("gomhtf"), "gom-htf");
});

test("scenario selection preserves the default sandbox and isolates static runs", () => {
  const args = ["--ai=ghtn", "--iterations=28", "--agents=4", "--locations=5", "--seed=control"];
  const original = runSimulation(parseArgs(args));
  const sandbox = runSimulation(parseArgs([...args, "--scenario=sandbox"]));
  const fixed = runSimulation(parseArgs([...args, "--scenario=static"]));

  assert.deepEqual(sandbox.world, original.world);
  assert.equal(fixed.config.id, "static");
  for (const type of ["task_spawned", "resource_shifted"]) {
    assert.ok(sandbox.world.events.some((event) => event.type === type));
    assert.ok(!fixed.world.events.some((event) => event.type === type));
  }
  assert.throws(() => runSimulation(parseArgs([...args, "--scenario=missing"])), /Unknown scenario "missing"/);
});

test("settlement preserves households, supplies, turn order and calendar across planners", () => {
  const options = { scenario: "settlement", iterations: 12, agents: 16, locations: 12, seed: "village" };
  const first = runSimulation({ ...options, ai: "scripted" });
  const repeat = runSimulation({ ...options, ai: "gom-htf" });
  const initial = first.initialConditions!;
  assert.deepEqual(repeat.initialConditions, initial);
  assert.deepEqual(repeat.world.events.filter((e) => e.type === "market_day").map((e) => e.tick),
    initial.schedule.map((e) => e.tick));
  assert.deepEqual(initial.world.events, []);
  assert.equal(Object.keys(initial.world.agents).length, 16);
  assert.equal(Object.keys(initial.world.locations).length, 12);
  assert.deepEqual(Object.values(initial.world.settlement!.households).map((h) => [h.adults.length, h.children.length]),
    [[2, 1], [2, 1]]);
  assert.deepEqual(first.diagnostics.selections.filter((s) => s.tick === 0).map((s) => s.agentId), initial.turnOrder);
  assert.deepEqual(first.world.events.filter((e) => e.type === "market_day").map((e) => e.tick),
    initial.schedule.map((e) => e.tick));
  const changed = runSimulation({ ...options, ai: "scripted", settlement: { marketInterval: 3 } }).initialConditions!;
  assert.deepEqual(changed.world, initial.world);
  assert.deepEqual(changed.turnOrder, initial.turnOrder);
  assert.equal(changed.schedule.length, 4);
});

function simulateMeals(seed: string, iterations: number, settlement: SimulationOptions["settlement"]) {
  return runSimulation({
    ai: "scripted", scenario: "settlement", agents: 16, locations: 12, seed, iterations,
    settlement: { householdFood: [0, 0], householdStock: {}, ...settlement },
  });
}

test("scripted cooking uses stored grain and the last turn of the deadline remains playable", () => {
  const { world, actionResults } = simulateMeals("route", 2, {
    householdStock: { grain: 1 }, mealDeadlineTicks: 1, marketInterval: 1,
  });
  const meal = world.tasks["meal-family-1-adult-1-0"]!;
  const steps = actionResults.filter(({ action }) => action.taskId === meal.id);
  assert.deepEqual(steps.map(({ tick, action }) => [tick, action.taskType]), [[0, "cook"], [1, "eat"]]);
  assert.equal(meal.pluginData.completedAtTick, meal.deadlineTick);
  assert.equal(meal.deadlineMissedAtTick, undefined);
  assert.deepEqual(world.settlement!.stocks["family-1"], { grain: 0, food: 1 });
  assert.deepEqual(world.events.filter((e) => e.type === "market_day").map((e) => e.tick), [0, 1]);
  assert.ok(steps.every(({ success, action }) => success && action.agentId === "family-1-adult-1"));
});

test("a shared meal links the round trip, harvest, cooking and one serving to the same goal", () => {
  const { world, actionResults, diagnostics } = simulateMeals("food", 4, { householdStock: { tools: 1 } });
  const meal = world.tasks["meal-family-1-child-1"]!;
  const steps = actionResults.filter(({ action }) => action.taskId === meal.id);
  assert.deepEqual(steps.map(({ tick, action }) => [tick, action.taskType, action.targetLocationId]), [
    [1, "move", "field"], [2, "harvest", undefined], [2, "cook", undefined],
    [3, "move", "home1"], [3, "feed_dependent", "home1"],
  ]);
  assert.equal(steps[0]!.action.agentId, steps[3]!.action.agentId);
  assert.equal(world.agents[steps[0]!.action.agentId]!.locationId, "home1");
  assert.equal(meal.status, "completed");
  assert.deepEqual(world.settlement!.stocks["family-1"], { tools: 0, grain: 2, food: 1 });
  for (const id of meal.assignedAgentIds) assert.ok(!world.agents[id]!.activeTasks.includes(meal.id));
  assert.ok(!world.locations.home1!.tasks.includes(meal.id));
  for (const plan of diagnostics.plans) {
    assert.ok(plan.goalTaskId && world.tasks[plan.goalTaskId]);
    assert.ok(plan.actions.every((action) => action.taskId === plan.goalTaskId));
  }
  assert.ok(actionResults.every((r) => r.success && r.action.actionType !== "wait"));
  assert.equal(new Set(actionResults.map((r) => `${r.tick}:${r.action.agentId}`)).size, actionResults.length);
});

test("a missed meal stays assigned until served, then hunger can create a new task", () => {
  const settings = { harvestInterval: 14 };
  const { world: before, config } = simulateMeals("food", 17, settings);
  const late = before.tasks["meal-family-1-child-10"]!;
  assert.equal(late.status, "open");
  assert.equal(late.deadlineMissedAtTick, 14);
  for (const id of late.assignedAgentIds) assert.ok(before.agents[id]!.activeTasks.includes(late.id));
  // The portion is ready now. A planner must not discard the goal just because its target time passed.
  const plugin = createAiPlugin("gom-htf");
  plugin.initialize(before, config);
  const farmer = late.assignedAgentIds.find((id) => before.agents[id]!.locationId === "field")!;
  const plan = plugin.buildPlan(farmer, before, { tick: before.tick, scenario: config });
  assert.equal(plan.goalTaskId, late.id);
  assert.deepEqual(plan.actions.map((a) => a.taskType), ["move", "feed_dependent"]);
  const { world, actionResults } = simulateMeals("food", 21, settings);
  const meals = Object.values(world.tasks).filter((task) => task.targetEntityIds.includes("family-1-child"));
  assert.deepEqual(meals.map((task) => [task.status, task.pluginData.completedAtTick]),
    [["completed", 3], ["completed", 17], ["open", undefined]]);
  assert.equal(meals[1]!.deadlineMissedAtTick, 14);
  const outcomes = world.events.filter((e) => e.taskId === late.id &&
    ["meal_deadline_missed", "task_expired", "task_completed"].includes(e.type));
  assert.deepEqual(outcomes.map((e) => [e.tick, e.type]), [[14, "meal_deadline_missed"], [17, "task_completed"]]);
  for (const id of late.assignedAgentIds) {
    assert.ok(!world.agents[id]!.activeTasks.includes(late.id));
    assert.ok(world.agents[id]!.activeTasks.includes(meals[2]!.id));
  }
  const servings = actionResults.filter(({ action }) => action.taskId === late.id && action.actionType === "complete");
  assert.equal(servings.length, 1);
  assert.deepEqual(servings[0]!.events.find((e) => e.type === "stock_changed")!.payload.changes,
    [{ ownerId: "family-1", resource: "food", before: 2, spent: 1, received: 0, after: 1 }]);
});

test("parents share one recurring meal task and spend one serving per child feeding", () => {
  const { world, config, onTick } = createScenario({ seed: "meals", iterations: 12, agentCount: 16,
    locationCount: 12, settlement: { householdFood: [0, 0] } }, "settlement");
  const child = world.agents["family-1-child"]!;
  const parents = world.settlement!.households["family-1"]!.adults;
  const stock = world.settlement!.stocks["family-1"]!;
  for (const id of parents) world.agents[id]!.needs.food = 20;
  child.needs.food = 65;
  onTick!(world);
  onTick!(world);
  assert.equal(child.needs.food, 70);
  const plugin = createAiPlugin("scripted");
  plugin.initialize(world, config);
  const task = world.tasks[world.agents[parents[0]!]!.activeTasks[0]!]!;
  assert.ok(taskIsActive(task, world, parents[0]));
  assert.ok(!taskIsAvailable(task, world, parents[0]));
  const before = structuredClone(world);
  const cook = plugin.buildPlan(parents[0]!, world, { tick: world.tick, scenario: config }).actions[0]!;
  assert.equal(cook.taskType, "cook");
  assert.deepEqual(world, before);
  stock.food = 2;
  const plans = parents.map((id) => plugin.buildPlan(id, world, { tick: world.tick, scenario: config }).actions[0]!);
  assert.equal(plans[0]!.taskId, plans[1]!.taskId);
  assert.ok(!applyAction({ ...plans[0]!, agentId: "family-2-adult-1" }, world).success);
  assert.ok(!applyAction({ ...plans[0]!, effects: plans[0]!.effects.slice(1) }, world).success);
  assert.ok(applyAction(plans[1]!, world).success);
  assert.ok(!applyAction(plans[0]!, world).success);
  assert.ok(!applyAction(cook, world).success);
  assert.equal(stock.food, 1);
  assert.equal(child.needs.food, 25);
  assert.equal(world.tasks[plans[0]!.taskId!]!.status, "completed");
  for (const id of parents) assert.deepEqual(world.agents[id]!.activeTasks, []);
  for (world.tick = 1; world.tick <= 10; world.tick++) onTick!(world);
  const meals = Object.values(world.tasks).filter((t) => t.targetEntityIds.includes(child.id));
  assert.deepEqual(meals.map((t) => t.status), ["completed", "open"]);
  const next = plugin.buildPlan(parents[0]!, world, { tick: world.tick, scenario: config }).actions[0]!;
  assert.ok(applyAction(next, world).success);
  assert.equal(child.needs.food, 30);
  assert.equal(stock.food, 0);
});

test("settlement production balances raw materials, shared tool wear and meals", () => {
  const { world } = createScenario({ seed: "production", iterations: 20, agentCount: 16, locationCount: 12,
    settlement: { harvestInterval: 1, householdFood: [0, 0], householdStock: { money: 3 }, smithyStock: {} } }, "settlement");
  const { stocks, toolUsesLeft } = world.settlement!;
  const family = stocks["family-1"]!;
  const first = "family-1-adult-1", second = "family-1-adult-2";
  const work = (actor: string, recipe: Recipe) => applyAction(productionAction(world, actor, recipe), world);
  assert.equal(work("miner", "forge_tool").reason, "wrong_role");
  assert.ok(work("miner", "mine_iron").success);
  assert.ok(work("woodcutter", "chop_wood").success);
  function transfer(issuer: string, executorId: string, resource: "iron" | "wood" | "tools") {
    const request = offerAction(world, issuer, {
      kind: resource === "tools" ? "forge" : "supply", executorId, resource, quantity: 1, deadlineTick: 19,
    });
    assert.ok(applyAction(request, world).success);
    const id = request.taskId!;
    assert.ok(applyAction(orderAction(world, executorId, id, "accept"), world).success);
    const traveler = resource === "tools" ? issuer : executorId;
    while (world.agents[traveler]!.locationId !== "smithy") {
      world.tick++;
      assert.ok(applyAction(moveStep(world, traveler, id, "smithy")!, world).success);
    }
    world.tick++;
    assert.ok(applyAction(orderAction(world, executorId, id, "deliver"), world).success);
    world.tick++;
  }
  world.tick++;
  transfer("smith", "miner", "iron");
  transfer("smith", "woodcutter", "wood");
  const alternative = structuredClone(world);
  assert.ok(applyAction(productionAction(alternative, "smith", "forge_weapon"), alternative).success);
  assert.deepEqual(alternative.settlement!.stocks.smithy, { iron: 0, wood: 0, weapons: 1 });
  assert.ok(work("smith", "forge_tool").success);
  world.tick++;
  assert.equal(work("smith", "forge_weapon").reason, "insufficient_stock");
  assert.deepEqual(stocks.smithy, { iron: 0, wood: 0, tools: 1 });
  transfer(first, "smith", "tools");
  assert.deepEqual(stocks.smithy, { iron: 0, wood: 0, tools: 0, money: 3 });
  assert.equal(work(first, "harvest").reason, "wrong_location");
  moveAgent(world, first, "field");
  moveAgent(world, second, "field");
  for (const actor of [first, second, first]) {
    world.tick++;
    assert.ok(work(actor, "harvest").success);
  }
  assert.equal(toolUsesLeft["family-1"], 0);
  assert.deepEqual(family, { tools: 0, grain: 9, food: 0, money: 0 });
  world.tick++;
  assert.ok(work(second, "harvest").success);
  assert.equal(family.grain, 10);
  moveAgent(world, first, "home1");
  world.tick++;
  assert.ok(work(first, "cook").success);
  assert.deepEqual(family, { tools: 0, grain: 9, food: 2, money: 0 });
});

test("one harvest per plot survives either turn order and leaves the other plot available", () => {
  const { world } = createScenario({ seed: "plots", iterations: 10, agentCount: 16, locationCount: 12,
    settlement: { harvestInterval: 3, householdTools: { "family-2": 0 } } }, "settlement");
  const state = world.settlement!;
  const adults = state.households["family-1"]!.adults;
  const neighbor = state.households["family-2"]!.adults[0]!;
  for (const id of [...adults, neighbor]) moveAgent(world, id, "field");
  const balances = [];
  for (const order of [adults, [...adults].reverse()]) {
    const copy = structuredClone(world);
    const plot = copy.settlement!;
    const [first, second] = order.map((id) => productionAction(copy, id, "harvest"));
    assert.ok(canApplyAction(first!, copy).ok && canApplyAction(second!, copy).ok);
    const result = applyAction(first!, copy);
    assert.ok(result.success);
    const event = result.events.find((e) => e.type === "stock_changed")!;
    assert.equal(event.payload.nextHarvestTick, 3);
    assert.equal(event.payload.toolUsesLeft, 2);
    const after = structuredClone(plot);
    assert.equal(applyAction(second!, copy).reason, "harvest_not_ready");
    assert.deepEqual(plot, after);
    assert.ok(applyAction(productionAction(copy, neighbor, "harvest"), copy).success);
    assert.equal(plot.stocks["family-2"]!.grain, 3);
    assert.equal(plot.stocks["family-2"]!.tools, 0);
    copy.tick = 2;
    assert.equal(applyAction(productionAction(copy, order[1]!, "harvest"), copy).reason, "harvest_not_ready");
    assert.equal(plot.nextHarvestTick["family-1"], 3);
    copy.tick = 3;
    assert.ok(applyAction(productionAction(copy, order[1]!, "harvest"), copy).success);
    assert.equal(plot.toolUsesLeft["family-1"], 1);
    assert.equal(plot.nextHarvestTick["family-1"], 6);
    assert.deepEqual(plot.stocks["family-1"], { food: state.stocks["family-1"]!.food, grain: 8, tools: 0, money: 4 });
    balances.push(plot.stocks);
  }
  assert.deepEqual(balances[0], balances[1]);
});

test("invalid farming settings and a rejected harvest cannot change the crop or tool", () => {
  const options = { seed: "invalid-plot", iterations: 10, agentCount: 16, locationCount: 12 };
  for (const harvestInterval of [0, -1, 1.5, Infinity]) {
    assert.throws(() => createScenario({ ...options, settlement: { harvestInterval } }, "settlement"),
      /Invalid farming configuration/);
  }
  const invalidTools: Record<string, number>[] = [{ "family-1": -1 }, { "family-2": 0.5 }, { "family-3": 1 }];
  for (const householdTools of invalidTools) {
    assert.throws(() => createScenario({ ...options, settlement: { householdTools } }, "settlement"),
      /Invalid stock|Unknown household/);
  }
  const { world } = createScenario({ ...options, settlement: { householdStock: { grain: Number.MAX_SAFE_INTEGER, tools: 1 } } }, "settlement");
  const actor = "family-1-adult-1";
  moveAgent(world, actor, "field");
  const before = structuredClone(world.settlement);
  assert.equal(applyAction(productionAction(world, actor, "harvest"), world).reason, "stock_overflow");
  assert.deepEqual(world.settlement, before);
});

test("a tool lets a family feed all three residents before the next harvest", () => {
  const { world, config, initialConditions, onTick } = createScenario({
    seed: "family-food", iterations: 6, agentCount: 16, locationCount: 12,
    settlement: { harvestInterval: 8, harvestYield: 2, manualYield: 1, householdFood: [0, 0],
      householdStock: {}, householdTools: { "family-1": 1, "family-2": 0 } },
  }, "settlement");
  const state = world.settlement!;
  const plugin = createAiPlugin("scripted");
  plugin.initialize(world, config);
  for (const { adults, children } of Object.values(state.households)) {
    for (const id of adults) world.agents[id]!.needs.food = 60;
    world.agents[children[0]!]!.needs.food = 65;
  }

  for (let tick = 0; tick < config.iterations; tick++) {
    world.tick = tick;
    advanceWorldTick(world, onTick!(world));
    for (const id of initialConditions!.turnOrder!) {
      const action = plugin.selectAction(id, world, { tick, scenario: config });
      if (!action) continue;
      const result = applyAction(action, world);
      assert.ok(result.success);
      plugin.onActionResult(result, world);
    }
    finishWorldTick(world);
  }

  const meals = (family: string) => Object.values(world.tasks).filter((task) => task.ownerId === family);
  assert.deepEqual(meals("family-1").map((task) => task.status), ["completed", "completed", "completed"]);
  assert.deepEqual(meals("family-2").map((task) => task.status), ["completed", "completed", "open"]);
  assert.equal(state.stocks["family-1"]!.food, 1);
  assert.equal(state.stocks["family-2"]!.food, 0);
  assert.deepEqual(state.nextHarvestTick, { "family-1": 9, "family-2": 9 });
});

test("stock accounting rejects overdrawn batches and actions cannot debit the treasury directly", () => {
  const { world } = createScenario({ seed: "stock", iterations: 2, agentCount: 16, locationCount: 12,
    settlement: { householdFood: [0, 0], merchantStock: { food: 1, money: 0 } } }, "settlement");
  const state = world.settlement!;
  const before = structuredClone(state);
  const batch: StockOperation = { kind: "stockOperation", operationId: "overdraw", movements: [
    { kind: "transfer", from: "family-1", to: "merchant", resource: "money", quantity: 2 },
    { kind: "transfer", from: "merchant", to: "family-1", resource: "food", quantity: 1 },
    { kind: "transfer", from: "merchant", to: "family-2", resource: "food", quantity: 1 },
  ] };
  assert.equal(prepareStock(world, "merchant", batch), "insufficient_stock");
  const debit: StockOperation = { kind: "stockOperation", operationId: "debit", movements: [
    { kind: "transfer", from: "treasury", to: "family-1", resource: "money", quantity: 1 },
  ] };
  for (const agentId of ["family-1-child", "family-1-adult-1", "merchant"]) {
    const action: SimAction = {
      id: "debit", agentId, name: "Debit", actionType: "trade", taskType: "transfer",
      targetAgentIds: [], semanticTags: [], preconditions: [], expectedLiterals: [], cost: 1, narrativeRisk: 0,
      effects: [{ kind: "addFact", fact: { key: "reward", weight: 1 } }, debit],
    };
    assert.deepEqual(canApplyAction(action, world), { ok: false, reason: "unauthorized_stock" });
    assert.ok(!applyAction(action, world).success);
  }
  assert.deepEqual(state, before);
  assert.ok(!world.facts.some((f) => f.key === "reward"));
});

test("scripted supply travels from the source to the smithy before the family pays for a tool", () => {
  const options = { householdStock: { money: 4 }, smithyStock: {}, merchantStock: {} };
  const partial = simulateMeals("chain", 5, options).world.settlement!;
  assert.equal(partial.stocks.miner!.iron, 1);
  assert.equal(partial.stocks.woodcutter!.wood, 1);
  assert.deepEqual(partial.stocks.smithy, {});
  assert.equal(partial.stocks["family-1"]!.money, 4);
  const { world, actionResults } = simulateMeals("chain", 13, options);
  assert.deepEqual(world.events, simulateMeals("chain", 13, options).world.events);
  const state = world.settlement!;
  const orders = Object.values(state.orders);
  const tool = orders.find((o) => o.kind === "forge" && o.status === "fulfilled")!;
  const supplies = orders.filter((o) => o.kind === "supply" && o.status === "fulfilled");
  assert.deepEqual(supplies.map((o) => o.resource), ["iron", "wood"]);
  for (const order of [...supplies, tool]) {
    const steps = actionResults.filter((r) => r.action.taskId === order.id);
    assert.deepEqual(order.history.map((h) => h.status), ["offered", "accepted", "fulfilled"]);
    assert.ok(order.history.every((h) => world.events.some((e) => e.id === h.eventId && e.taskId === order.id)));
    const handover = steps.find((r) => r.action.taskType === "order_deliver")!;
    assert.equal(handover.tick, order.history.at(-1)!.tick);
    assert.equal(handover.action.agentId, order.executorId);
    if (order.kind === "supply") {
      const travel = steps.filter((r) => r.action.actionType === "move");
      assert.deepEqual(travel.map((r) => r.action.targetLocationId), order.resource === "iron" ? ["smithy"] : ["mine", "smithy"]);
      assert.ok(steps.some((r) => r.action.taskType === (order.resource === "iron" ? "mine_iron" : "chop_wood")));
    }
  }
  assert.equal(state.stocks[tool.to]!.money, 1);
  assert.equal(state.stocks.smithy!.money, 3);
  assert.equal(state.toolUsesLeft[tool.to], 2);
  assert.equal(orders.find((o) => o.kind === "forge" && o.id !== tool.id)!.status, "expired");
  assert.equal(availableStock(world, "family-2", "money"), 4);
  assert.ok(actionResults.every((r) => r.success && r.action.taskId && world.tasks[r.action.taskId]));
});

test("the scripted merchant buys surplus on market days and sells only the stock on hand", () => {
  const selling = simulateMeals("market", 8, {
    householdStock: { grain: 3, tools: 1, money: 4 }, merchantStock: { money: 8, food: 1, grain: 2 }, marketInterval: 4,
  });
  const sale = Object.values(selling.world.settlement!.orders).find((o) => o.kind === "sell")!;
  assert.equal(sale.status, "fulfilled");
  assert.ok(selling.world.events.some((e) => e.type === "market_day" && e.tick === sale.history.at(-1)!.tick));
  assert.deepEqual(selling.world.settlement!.stocks.merchant, { money: 7, food: 1, grain: 3 });
  assert.equal(selling.world.settlement!.stocks[sale.from]!.money, 5);
  const buying = simulateMeals("food", 24, {
    householdStock: { money: 2 }, merchantStock: { food: 1, money: 0 }, harvestInterval: 18,
  });
  const purchases = Object.values(buying.world.settlement!.orders).filter((o) => o.kind === "buy");
  assert.equal(purchases.length, 1);
  assert.equal(purchases[0]!.status, "fulfilled");
  assert.deepEqual(buying.world.settlement!.stocks.merchant, { food: 0, money: 2 });
  assert.equal(buying.world.settlement!.stocks[purchases[0]!.to]!.money, 0);
});

const civicBase = {
  threatTicks: [0], illnesses: [], medicineRestocks: [], householdFood: [0, 0] as [number, number],
  householdStock: {}, merchantStock: {}, warehouseStock: { weapons: 1 },
};

test("paired settlement worlds preserve the reserve, calendar and turn order across all planners", () => {
  const reserves = new Set<number>();
  for (const seed of ["village", "chain"]) {
    const options = { scenario: "settlement", iterations: 40, agents: 16, locations: 12, seed };
    const first = runSimulation({ ...options, ai: "scripted" }).initialConditions!;
    reserves.add(first.world.settlement!.stocks.warehouse!.weapons!);
    for (const ai of implementedPlugins) {
      assert.deepEqual(runSimulation({ ...options, ai }).initialConditions, first);
    }
    const scheduled = first.schedule.map((e) => "type" in e ? e.type : undefined);
    for (const type of ["threat", "illness", "medicine_restock"] as const) assert.ok(scheduled.includes(type));
  }
  assert.deepEqual(reserves, new Set([0, 1]));
});

test("the last iron goes to a family tool, delaying the city's weapon until the miner delivers", () => {
  function run(iron: number) {
    return simulateMeals("chain", 20, {
      ...civicBase, warehouseStock: { weapons: 0 }, householdStock: { money: 4 },
      householdTools: { "family-1": 0, "family-2": 1 }, smithyStock: { iron, wood: 2 },
    });
  }
  const scarce = run(1), ample = run(2);
  for (const result of [scarce, ample]) {
    const orders = Object.values(result.world.settlement!.orders);
    const tool = orders.find((o) => o.resource === "tools")!;
    const weapon = orders.find((o) => o.resource === "weapons")!;
    assert.equal(tool.status, "fulfilled");
    assert.equal(weapon.status, "fulfilled");
    assert.equal(weapon.payer, "treasury");
    assert.equal(weapon.recipientId, "soldier");
    assert.ok(tool.history.at(-1)!.tick < weapon.history.at(-1)!.tick);
    assert.equal(result.world.settlement!.stocks.outpost!.weapons, 1);
  }
  const forgeTick = (r: typeof scarce) => r.actionResults.find((a) => a.action.taskType === "forge_weapon")!.tick;
  assert.ok(forgeTick(scarce) > forgeTick(ample));
  assert.ok(!ample.actionResults.some((a) => a.action.taskType === "mine_iron"));
  const mining = scarce.actionResults.filter((r) => r.action.agentId === "miner");
  assert.deepEqual(mining.map((r) => r.action.taskType), ["order_accept", "mine_iron", "move", "order_deliver"]);
  assert.equal(mining[2]!.action.targetLocationId, "smithy");
  assert.ok(mining[3]!.tick <= forgeTick(scarce));
  assert.ok(mining[3]!.tick > mining[1]!.tick);
});

test("a tax payment changes who can buy the last portion, while adequate funds avoid the levy", () => {
  const run = (treasury: number) => simulateMeals("chain", 22, {
    ...civicBase, treasury, householdStock: { money: 2 }, merchantStock: { food: 1, money: 0 }, harvestInterval: 18,
  });
  const taxed = run(0), funded = run(2);
  const buyer = (r: typeof taxed) => Object.values(r.world.settlement!.orders).find((o) => o.kind === "buy")!.to;
  assert.equal(buyer(taxed), "family-2");
  assert.equal(buyer(funded), "family-1");
  const actions = taxed.actionResults.filter((r) => ["levy", "demand", "pay_tax", "authorize", "equip", "serve", "pay_soldier"]
    .includes(r.action.taskType));
  assert.deepEqual(actions.map((a) => a.action.taskType),
    ["levy", "demand", "pay_tax", "authorize", "equip", "serve", "pay_soldier"]);
  assert.ok(!funded.actionResults.some((a) => a.action.taskType === "levy"));
  assert.equal(taxed.world.settlement!.stocks.treasury!.money, 0);
  assert.equal(taxed.world.settlement!.stocks.soldier!.money, 2);
  assert.equal(taxed.world.settlement!.stocks.warehouse!.weapons, 0);
  assert.equal(taxed.world.settlement!.stocks.outpost!.weapons, 1);
  const service = actions.find((a) => a.action.taskType === "serve")!;
  const end = taxed.world.events.find((e) => e.type === "service_ended")!;
  assert.equal(end.tick - service.tick, taxed.config.settlement!.serviceTicks);
  assert.ok(!taxed.actionResults.some((a) => a.action.agentId === "soldier" && a.tick > service.tick && a.tick < end.tick));
});

test("a worker supplying the outpost cannot also cook, and resumes work on return", () => {
  const run = (wood: number) => simulateMeals("chain", 18, { ...civicBase, warehouseStock: { weapons: 1, wood } });
  const busy = run(1), free = run(0);
  const id = "transport-defense-0", trip = busy.world.settlement!.civic[id]!;
  assert.ok(trip.kind === "transport");
  assert.equal(trip.phase, "paid");
  const worker = trip.worker;
  const steps = busy.actionResults.filter((r) => r.action.taskId === id);
  const returned = steps.find((r) => r.action.taskType === "return_home")!;
  const dispatched = busy.actionResults.find((r) => r.action.taskType === "call_worker")!;
  const work = busy.actionResults.filter((r) => r.action.agentId === worker && r.action.taskId !== id);
  assert.ok(work.every((r) => r.tick < dispatched.tick || r.tick > returned.tick));
  assert.ok(work.some((r) => r.tick > returned.tick && r.action.taskType === "cook"));
  assert.equal(busy.world.agents[worker]!.occupation, undefined);
  assert.equal(busy.world.settlement!.stocks[trip.family]!.money, 1);
  assert.equal(busy.world.settlement!.stocks.outpost!.wood, 1);
  assert.equal(busy.world.settlement!.stocks.warehouse!.wood, 0);
  const feeding = (r: typeof busy) => r.actionResults.find((a) =>
    a.action.taskType === "feed_dependent" && a.action.agentId.startsWith(trip.family))!.tick;
  assert.ok(feeding(busy) > feeding(free));
  assert.ok(!free.world.settlement!.civic[id]);
});

test("a busy healer declines another visit, and scheduled replenishment supplies exactly one further dose", () => {
  const run = (quantity: number) => simulateMeals("chain", 25, {
    ...civicBase, threatTicks: [], warehouseStock: { medicine: quantity }, illnessTicks: 12,
    illnesses: [{ tick: 0, agentId: "family-1-adult-1" }, { tick: 2, agentId: "family-2-adult-1" },
      { tick: 12, agentId: "family-1-adult-2" }],
    medicineRestocks: [{ tick: 10, quantity: 1 }],
  });
  const treated = run(1), noReserve = run(0);
  const results = treated.world.events;
  const visits = results.filter((e) => e.payload.step === "treat");
  assert.deepEqual(visits.map((e) => e.payload.patient), ["family-1-adult-1", "family-1-adult-2"]);
  assert.ok(visits.every((e) => e.payload.step === "treat" && e.type === "stock_changed"));
  assert.equal(results.find((e) => e.type === "refuse_visit")!.payload.reason, "occupied");
  assert.equal(results.filter((e) => e.payload.source === "scheduled_restock").length, 1);
  assert.equal(treated.world.settlement!.stocks.warehouse!.medicine, 0);
  assert.equal(treated.world.settlement!.stocks.healer!.medicine, 0);
  assert.equal(noReserve.world.events.filter((e) => e.payload.step === "treat").length, 1);
  const recovered = (r: typeof treated) => r.world.events.find((e) => e.type === "recovered" && e.agentId === "family-1-adult-1")!.tick;
  assert.ok(recovered(treated) < recovered(noReserve));
  const care = treated.actionResults.find((a) => a.action.taskType === "care" && a.action.agentId === "family-1-adult-2")!;
  assert.equal(treated.actionResults.filter((r) => r.tick === care.tick && r.action.agentId === care.action.agentId).length, 1);
  assert.ok(!treated.actionResults.some((r) => r.action.agentId === "family-1-adult-1" &&
    r.tick < recovered(treated) && r.action.taskType !== "call_healer"));
});

test("illness interrupts a loaded courier and the same shipment resumes after recovery", () => {
  const { world, actionResults } = simulateMeals("chain", 24, {
    ...civicBase, warehouseStock: { weapons: 1, wood: 1 }, illnessTicks: 4,
    illnesses: [{ tick: 5, agentId: "family-1-adult-1" }],
  });
  const id = "transport-defense-0", patient = "family-1-adult-1";
  const started = world.events.find((e) => e.type === "illness_started")!;
  const recovered = world.events.find((e) => e.type === "recovered")!;
  assert.equal(started.payload.interruptedTaskId, id);
  assert.equal(recovered.payload.resumedTaskId, id);
  assert.equal(recovered.tick, 9);
  const steps = actionResults.filter((r) => r.action.taskId === id);
  assert.ok(steps.every((r) => r.tick < started.tick || r.tick >= recovered.tick));
  assert.equal(steps.find((r) => r.tick >= recovered.tick)!.action.targetLocationId, "outpost");
  assert.deepEqual(steps.filter((r) => r.action.actionType !== "move").map((r) => r.action.taskType),
    ["load", "unload", "return_home", "pay_worker"]);
  assert.equal(world.settlement!.stocks[patient]!.wood, 0);
  assert.equal(world.settlement!.stocks.outpost!.wood, 1);
  assert.equal(world.agents[patient]!.occupation, undefined);
});

test("an empty treasury and insolvent families postpone spending without creating a repeated demand", () => {
  const { world, actionResults } = simulateMeals("unfunded", 30, { ...civicBase, treasury: 0 });
  const decisions = actionResults.filter((r) => r.action.agentId === "ruler");
  assert.deepEqual(decisions.map((r) => r.action.taskType), ["postpone"]);
  assert.equal(world.tasks["defense-0"]!.status, "failed");
  assert.equal(world.settlement!.stocks.warehouse!.weapons, 1);
  assert.equal(world.settlement!.stocks.treasury!.money, 0);
  assert.equal(world.settlement!.stocks.soldier!.money, undefined);
});

test("civic authority, a real treasury balance and occupation are checked before effects", () => {
  const { world, onTick } = createScenario({ seed: "authority", iterations: 12, agentCount: 16, locationCount: 12,
    settlement: { ...civicBase, treasury: 0, householdStock: { grain: 1 }, illnesses: [{ tick: 0, agentId: "family-1-adult-1" }] },
  }, "settlement");
  advanceWorldTick(world, onTick!(world));
  const id = "defense-0";
  const before = structuredClone(world.settlement);
  assert.equal(applyAction(productionAction(world, "family-1-adult-1", "cook"), world).reason, "occupied");
  assert.ok(!applyAction(civicAction(world, "storekeeper", id, "equip"), world).success);
  assert.ok(!applyAction(civicAction(world, "ruler", id, "authorize"), world).success);
  assert.ok(applyAction(civicAction(world, "guard", id, "report"), world).success);
  assert.equal(applyAction(civicAction(world, "ruler", id, "authorize"), world).reason, "insufficient_payment");
  assert.equal(applyAction(offerAction(world, "ruler", {
    kind: "forge", executorId: "smith", defenseId: id, quantity: 1, resource: "weapons", deadlineTick: 10,
  }), world).reason, "insufficient_payment");
  assert.deepEqual(world.settlement!.stocks, before!.stocks);
  assert.deepEqual(world.settlement!.appliedOperations, []);
});

test("one scripted world exercises every role and records a deferral before payment", () => {
  const settings = { ...civicBase, treasury: 5, householdStock: { money: 2 }, merchantStock: { money: 0, food: 1 },
    warehouseStock: { weapons: 0, wood: 1, medicine: 1 }, smithyStock: {}, harvestInterval: 18,
    illnesses: [{ tick: 13, agentId: "family-2-adult-1" }] };
  const { world, actionResults } = simulateMeals("full", 40, settings);
  const participants = new Set(actionResults.map((a) => a.action.agentId));
  for (const actor of Object.values(world.agents)) {
    if (actor.roles.some((r) => r.id === "child")) {
      assert.ok(world.events.some((e) => e.type === "task_completed" && world.tasks[e.taskId!]?.targetEntityIds.includes(actor.id)));
    } else assert.ok(participants.has(actor.id), actor.id);
  }
  const tax = actionResults.filter((r) => r.action.taskId === "tax-defense-0-family-1");
  assert.deepEqual(tax.filter((r) => r.action.actionType !== "move").map((r) => r.action.taskType),
    ["demand", "defer", "demand", "pay_tax"]);
  assert.equal(world.settlement!.stocks.treasury!.money, 0);
  assert.equal(world.settlement!.stocks.smithy!.money, 4);
  assert.equal(world.settlement!.stocks.soldier!.money, 2);
  assert.ok(actionResults.every((r) => r.success && r.action.taskId && world.tasks[r.action.taskId]));
  assert.equal(new Set(actionResults.map((r) => `${r.tick}:${r.action.agentId}`)).size, actionResults.length);
  assert.deepEqual(world.events, simulateMeals("full", 40, settings).world.events);
});

for (const ai of implementedPlugins) {
  test(`${ai} produces valid metrics and repeats the simulation with a fixed seed`, () => {
    const options = { ai, iterations: 12, agents: 9, locations: 6, seed: "test-seed" };
    const result = runSimulation(options);
    assert.equal(result.pluginId, ai);
    assert.equal(result.config.iterations, options.iterations);
    assert.ok(result.diagnostics.plansBuilt > 0);
    assert.ok(result.diagnostics.actionsSelected > 0);
    assert.ok(result.actionResults.length > 0);
    assert.ok(result.metrics.plansAnalyzed > 0);
    assert.ok(result.metrics.worldEvents > 0);
    assertFiniteMetrics(result.metrics);

    const repeat = runSimulation(options);
    assert.deepEqual(repeat.world.events, result.world.events);
    assert.deepEqual(repeat.actionResults, result.actionResults);
    assert.equal(repeat.metrics.completedTaskRatio, result.metrics.completedTaskRatio);
    assert.equal(repeat.metrics.averageQuestDistance, result.metrics.averageQuestDistance);
  });
}

test("different plugins preserve their expected comparative tendencies", () => {
  const goap = runSimulation({ ai: "goap", iterations: 32, agents: 10, locations: 6, seed: "comparison" });
  const ghtn = runSimulation({ ai: "ghtn", iterations: 32, agents: 10, locations: 6, seed: "comparison" });
  const maHtn = runSimulation({ ai: "ma-htn", iterations: 32, agents: 10, locations: 6, seed: "comparison" });

  assert.ok(maHtn.metrics.averageInvolvedAgents > ghtn.metrics.averageInvolvedAgents);
  assert.ok(goap.metrics.averageRelativeTaskDiversity >= ghtn.metrics.averageRelativeTaskDiversity * 0.8);
  assert.ok(goap.metrics.semanticQuestionableRatio >= ghtn.metrics.semanticQuestionableRatio);
});

test("long simulations do not collapse into late all-wait behavior", () => {
  for (const ai of ["goap", "ghtn", "ma-htn"] as const) {
    const result = runSimulation({ ai, iterations: 80, agents: 12, locations: 6, seed: "wait-drift" });
    const lateActions = result.actionResults.filter((actionResult) => actionResult.tick >= 40);
    const lateWaitActions = lateActions.filter((actionResult) => actionResult.action.taskType === "wait");
    const lateNonWaitTaskTypes = new Set(
      lateActions.map((actionResult) => actionResult.action.taskType).filter((taskType) => taskType !== "wait"),
    );

    assert.equal(result.actionResults.some((actionResult) => !actionResult.success), false, `${ai} should not loop on failing actions`);
    assert.ok(lateWaitActions.length / lateActions.length < 0.15, `${ai} should keep producing real late-run work`);
    assert.ok(lateNonWaitTaskTypes.size >= 6, `${ai} should keep late-run task choices diverse`);
  }
});

test("simulation reports start, action, tick, and done progress events", () => {
  const events: SimulationProgress[] = [];
  const result = runSimulation(
    { ai: "goap", iterations: 4, agents: 3, locations: 4, seed: "progress" },
    { onProgress: (progress) => events.push(progress) },
  );

  assert.equal(events[0]?.phase, "start");
  assert.equal(events.at(-1)?.phase, "done");
  assert.equal(events.filter((event) => event.phase === "tick").length, 4);
  assert.ok(events.some((event) => event.phase === "action" && event.action));
  assert.equal(events.at(-1)?.actionsApplied, result.actionResults.length);
  assert.equal(events.at(-1)?.plansBuilt, result.diagnostics.plansBuilt);
});

test("three plan steps require one build, then waiting starts a new attempt", () => {
  const { world, config } = createScenario({ iterations: 4, agentCount: 1, locationCount: 3, seed: "timing" });
  const agent = Object.values(world.agents)[0]!;
  const task = world.tasks[agent.activeTasks[0]!]!;
  task.taskType = "move";
  task.targetLocationId = world.locations[agent.locationId]!.neighbors[0]!.to;
  world.tasks = { [task.id]: task };
  const plugin = createAiPlugin("ghtn");
  plugin.initialize(world, config);

  for (world.tick = 0; world.tick < 3; world.tick++) {
    const action = plugin.selectAction(agent.id, world, { tick: world.tick, scenario: config });
    assert.ok(action);
    const result = applyAction(action, world);
    assert.ok(result.success);
    plugin.onActionResult(result, world);
  }
  const { selections, reactionTimesMs, plansBuilt, plans } = plugin.getDiagnostics();
  assert.equal(reactionTimesMs.length, 3);
  assert.equal(plansBuilt, 1);
  assert.deepEqual(selections.map((s) => s.cache), ["miss", "hit", "hit"]);
  assert.ok(selections.every((s) => s.agentId === agent.id && s.planId === plans[0]!.id));
  const builds = selections.filter((s) => s.cache === "miss");
  assert.equal(builds.length, 1);
  assert.ok(Number.isFinite(builds[0]!.buildMs) && builds[0]!.buildMs >= 0);

  plugin.selectAction(agent.id, world, { tick: world.tick, scenario: config });
  const wait = plugin.getDiagnostics().selections.at(-1);
  assert.ok(wait?.cache === "miss" && wait.attemptId === 2 && wait.actionType === "wait");
});

function assertFiniteMetrics(metrics: BenchmarkMetrics): void {
  for (const [key, value] of Object.entries(metrics)) {
    assert.equal(Number.isFinite(value), true, `${key} must be finite`);
    assert.ok(value >= 0, `${key} must be non-negative`);
  }
  assert.ok(metrics.averageRelativeTaskDiversity <= 1);
  assert.ok(metrics.averageNovelty <= 1);
  assert.ok(metrics.semanticQuestionableRatio <= 1);
  assert.ok(metrics.conflictResolutionRatio <= 1);
  assert.ok(metrics.completedTaskRatio <= 1);
}
