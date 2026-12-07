import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, parseCliArgs } from "../src/cli.js";
import { createAiPlugin, listAiPlugins, normalizePluginId } from "../src/plugins.js";
import { createScenario } from "../src/scenario.js";
import { applyAction } from "../src/world.js";
import { runSimulation } from "../src/simulation.js";
import type { AiPluginId, BenchmarkMetrics, SimulationProgress } from "../src/types.js";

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
  assert.ok(shortage.diagnostics.selections.some((s) => !s.planId && s.refusal?.reason === "missing_dose"));
});

test("CLI parser accepts plugin and simulation options", () => {
  const options = parseArgs(["--ai=MA_HTN", "--iterations=12", "--agents=7", "--locations=5", "--seed=abc"]);
  assert.equal(options.ai, "ma-htn");
  assert.equal(options.iterations, 12);
  assert.equal(options.agents, 7);
  assert.equal(options.locations, 5);
  assert.equal(options.seed, "abc");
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

test("CLI parser exposes progress-related flags separately from simulation options", () => {
  const options = parseCliArgs(["--ai=goap", "--iterations=5", "--json", "--verbose"]);
  assert.equal(options.simulation.ai, "goap");
  assert.equal(options.simulation.iterations, 5);
  assert.equal(options.json, true);
  assert.equal(options.quiet, true);
  assert.equal(options.verbose, true);

  const quiet = parseCliArgs(["--no-progress"]);
  assert.equal(quiet.quiet, true);
});

for (const ai of implementedPlugins) {
  test(`simulation runs and produces benchmark metrics with ${ai}`, () => {
    const result = runSimulation({ ai, iterations: 24, agents: 9, locations: 6, seed: "test-seed" });
    assert.equal(result.pluginId, ai);
    assert.equal(result.config.iterations, 24);
    assert.ok(result.diagnostics.plansBuilt > 0);
    assert.ok(result.diagnostics.actionsSelected > 0);
    assert.ok(result.actionResults.length > 0);
    assert.ok(result.metrics.plansAnalyzed > 0);
    assert.ok(result.metrics.worldEvents > 0);
    assertFiniteMetrics(result.metrics);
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

test("simulation is deterministic for structural outputs with a fixed seed", () => {
  const first = runSimulation({ ai: "ghtn", iterations: 18, agents: 7, locations: 5, seed: "stable" });
  const second = runSimulation({ ai: "ghtn", iterations: 18, agents: 7, locations: 5, seed: "stable" });
  const firstEvents = first.world.events.map((event) => `${event.tick}:${event.type}:${event.agentId ?? ""}:${event.taskId ?? ""}`);
  const secondEvents = second.world.events.map((event) => `${event.tick}:${event.type}:${event.agentId ?? ""}:${event.taskId ?? ""}`);
  assert.deepEqual(firstEvents, secondEvents);
  assert.equal(first.metrics.completedTaskRatio, second.metrics.completedTaskRatio);
  assert.equal(first.metrics.averageQuestDistance, second.metrics.averageQuestDistance);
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
