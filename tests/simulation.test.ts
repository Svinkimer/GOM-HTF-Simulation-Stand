import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, parseCliArgs } from "../src/cli.js";
import { createAiPlugin, listAiPlugins, normalizePluginId } from "../src/plugins.js";
import { createScenario } from "../src/scenario.js";
import { productionAction, type Recipe } from "../src/settlement/production.js";
import { advanceWorldTick, applyAction, canApplyAction, finishWorldTick, moveAgent } from "../src/world.js";
import { runSimulation } from "../src/simulation.js";
import type { AiPluginId, BenchmarkMetrics, SimAction, SimulationProgress, StockMovement } from "../src/types.js";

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

test("parents share one recurring meal task and spend one serving per child feeding", () => {
  const { world, config, onTick } = createScenario({ seed: "meals", iterations: 12, agentCount: 16,
    locationCount: 12, settlement: { householdFood: [2, 2] } }, "settlement");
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
  const plans = parents.map((id) => plugin.buildPlan(id, world, { tick: world.tick, scenario: config }).actions[0]!);
  assert.equal(plans[0]!.taskId, plans[1]!.taskId);
  assert.ok(!applyAction({ ...plans[0]!, agentId: "family-2-adult-1" }, world).success);
  assert.ok(!applyAction({ ...plans[0]!, effects: plans[0]!.effects.slice(1) }, world).success);
  assert.ok(applyAction(plans[1]!, world).success);
  assert.ok(!applyAction(plans[0]!, world).success);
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
  const { world } = createScenario({ seed: "production", iterations: 10, agentCount: 16, locationCount: 12,
    settlement: { harvestInterval: 1, householdFood: [0, 0], householdStock: {}, smithyStock: {} } }, "settlement");
  const { stocks, toolUsesLeft } = world.settlement!;
  const family = stocks["family-1"]!;
  const work = (actor: string, recipe: Recipe) => applyAction(productionAction(world, actor, recipe), world);
  assert.equal(work("miner", "forge_tool").reason, "wrong_role");
  assert.ok(work("miner", "mine_iron").success);
  assert.ok(work("woodcutter", "chop_wood").success);
  function transfer(from: string, to: string, resource: "iron" | "wood" | "tools") {
    const id = `transfer-${resource}`;
    assert.ok(applyAction({
      id, agentId: from === "smithy" ? "smith" : from, name: id, actionType: "trade", taskType: "transfer",
      targetAgentIds: [], semanticTags: [], preconditions: [], expectedLiterals: [], cost: 1, narrativeRisk: 0,
      effects: [{ kind: "stockOperation", operationId: id, movements: [{ kind: "transfer", from, to, resource, quantity: 1 }] }],
    }, world).success);
  }
  world.tick++;
  transfer("miner", "smithy", "iron");
  transfer("woodcutter", "smithy", "wood");
  const alternative = structuredClone(world);
  assert.ok(applyAction(productionAction(alternative, "smith", "forge_weapon"), alternative).success);
  assert.deepEqual(alternative.settlement!.stocks.smithy, { iron: 0, wood: 0, weapons: 1 });
  assert.ok(work("smith", "forge_tool").success);
  world.tick++;
  assert.equal(work("smith", "forge_weapon").reason, "insufficient_stock");
  assert.deepEqual(stocks.smithy, { iron: 0, wood: 0, tools: 1 });
  transfer("smithy", "family-1", "tools");
  const first = "family-1-adult-1", second = "family-1-adult-2";
  assert.equal(work(first, "harvest").reason, "wrong_location");
  moveAgent(world, first, "field");
  moveAgent(world, second, "field");
  for (const actor of [first, second, first]) {
    world.tick++;
    assert.ok(work(actor, "harvest").success);
  }
  assert.equal(toolUsesLeft["family-1"], 0);
  assert.deepEqual(family, { tools: 0, grain: 9, food: 0 });
  world.tick++;
  assert.ok(work(second, "harvest").success);
  assert.equal(family.grain, 10);
  moveAgent(world, first, "home1");
  world.tick++;
  assert.ok(work(first, "cook").success);
  assert.deepEqual(family, { tools: 0, grain: 9, food: 2 });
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

  // Test policy only: the first adult farms, either adult cooks or serves a meal at home.
  for (let tick = 0; tick < config.iterations; tick++) {
    world.tick = tick;
    advanceWorldTick(world, onTick!(world));
    for (const id of initialConditions!.turnOrder!) {
      const family = Object.keys(state.households).find((key) => state.households[key]!.adults.includes(id));
      if (!family) continue;
      const { home, adults } = state.households[family]!;
      const stock = state.stocks[family]!;
      const atField = world.agents[id]!.locationId === "field";
      const ready = tick >= state.nextHarvestTick[family]!;
      const food = stock.food ?? 0, grain = stock.grain ?? 0;
      let action: SimAction | undefined;
      if (atField && ready) action = productionAction(world, id, "harvest");
      else if (!atField && food && world.agents[id]!.activeTasks.length) {
        action = plugin.buildPlan(id, world, { tick, scenario: config }).actions[0];
      } else if (!atField && food <= 1 && grain) action = productionAction(world, id, "cook");
      else if (atField || (id === adults[0] && !grain && food <= 2 && tick + 1 >= state.nextHarvestTick[family]!)) {
        const to = atField ? home : "field";
        action = { id: `move-${id}-${tick}`, agentId: id, name: "Move", actionType: "move", taskType: "move",
          targetLocationId: to, targetAgentIds: [], semanticTags: [], preconditions: [], expectedLiterals: [],
          cost: 1, narrativeRisk: 0, effects: [{ kind: "moveAgent", to }] };
      }
      if (action) assert.ok(applyAction(action, world).success);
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

test("settlement exchanges commit all balances once or leave every effect unapplied", () => {
  const { world } = createScenario({ seed: "stock", iterations: 2, agentCount: 16, locationCount: 12,
    settlement: { householdFood: [0, 0], merchantStock: { food: 1, money: 0 } } }, "settlement");
  const state = world.settlement!;
  function purchase(family: string, extra: StockMovement[] = []): SimAction {
    const id = "buy-" + family;
    return {
      id, agentId: state.households[family]!.adults[0]!, name: "Buy food", actionType: "trade", taskType: "buy",
      targetAgentIds: [], semanticTags: [], preconditions: [], expectedLiterals: [], cost: 1, narrativeRisk: 0,
      effects: [{ kind: "addFact", fact: { key: id, weight: 1 } }, { kind: "stockOperation", operationId: id,
        movements: [
          { kind: "transfer", from: family, to: "merchant", resource: "money", quantity: 2 },
          { kind: "transfer", from: "merchant", to: family, resource: "food", quantity: 1 },
          ...extra,
        ] }],
    };
  }
  const before = structuredClone(state);
  const duplicate = purchase("family-1", [{ kind: "transfer", from: "merchant", to: "family-2", resource: "food", quantity: 1 }]);
  assert.equal(applyAction(duplicate, world).reason, "insufficient_stock");
  assert.deepEqual(state, before);
  const first = purchase("family-1");
  const result = applyAction(first, world);
  assert.ok(result.success);
  const event = result.events.find((e) => e.type === "stock_changed")!;
  assert.equal(event.executorId, first.agentId);
  assert.equal(event.payload.operationId, first.id);
  assert.equal(state.stocks["family-1"]!.food, 1);
  assert.equal(state.stocks["family-1"]!.money, 2);
  assert.deepEqual(state.stocks.merchant, { food: 0, money: 2 });
  const after = structuredClone(state);
  assert.equal(applyAction(first, world).reason, "duplicate_operation");
  assert.equal(applyAction(purchase("family-2"), world).reason, "insufficient_stock");
  assert.deepEqual(state, after);
  assert.deepEqual(world.facts.filter((f) => f.key.startsWith("buy-")).map((f) => f.key), [first.id]);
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
