import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { completedByMethod, legalFirstActions, settlementOutcomes } from "../src/analysis/decisions.js";
import { readStudy } from "../src/analysis/study.js";
import { questTables, type Episode } from "../src/analysis/tables.js";
import { searchOrder } from "../src/experiments/search.js";
import { runStudy, studyBatches, studyMatrix, type StudyConfig } from "../src/experiments/study.js";
import { runReplay } from "../src/quests/replay.js";
import { createScenario } from "../src/scenario.js";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const config = (name: string) => read("experiments/settlement/" + name + ".json");
const pilot: StudyConfig = config("pilot"), main: StudyConfig = config("main");
const protocol = config("protocol");

test("F10 uses the frozen matrix, not the repeated pilot or its stock controls", () => {
  const { main: locked, repeatedPilot } = protocol;
  assert.equal(protocol.frozenFor, "F10");
  assert.deepEqual(main.architectures, locked.architectures);
  assert.equal(main.seeds.length, locked.seedsPerCondition);
  assert.equal(main.iterations, protocol.horizon);
  assert.deepEqual(Object.keys(main.conditions), protocol.conditions);
  const matrix = studyMatrix(main).total;
  assert.equal(matrix.episodes, locked.episodes);
  assert.equal(matrix.bfsSources, locked.bfsSources);
  assert.equal(matrix.searchRows, locked.searchRows);
  assert.equal(protocol.search.controls.includeInStudy, false);
  const record = read("experiments/settlement/" + repeatedPilot.results);
  assert.equal(record.id, repeatedPilot.id);
  assert.equal(record.environment.sha, repeatedPilot.configRevision);
  assert.equal(record.environment.dirty, false);
  assert.equal(record.measured.episodes, studyMatrix(pilot).total.episodes);
  assert.equal(record.measured.quests, record.architectures.reduce((sum: number, q: { quests: number }) => sum + q.quests, 0));
  assert.equal(record.measured.checks, record.architectures.reduce((sum: number, q: { candidates: number }) => sum + q.candidates, 0));
  assert.equal(record.measured.checksByReason.no_available_aid, undefined);
  assert.deepEqual(record.search.map((r: { mode: string }) => r.mode), protocol.search.modes);
  for (const row of record.search) {
    assert.equal(row.attempts, record.measured.activeRequests);
    assert.equal(row.successes + row.invalidPlans + row.limits + row.changedGoals + row.exhausted, row.attempts);
    assert.equal(row.invalidPlans, record.measured.invalidByReason.deadline);
    assert.equal(row.technical, 0);
  }
  for (const difference of Object.values(record.differencesFromBfs)) {
    assert.ok(Object.values(difference as Record<string, number>).every((count) => count === 0));
  }
  assert.deepEqual(record.controls.rows.map((r: { depth: number; width: number }) => [r.depth - 1, r.width]),
    protocol.search.controls.cases);
  assert.equal(record.controls.allPlansMatch, true);
});

test("pilot and main use the same conditions, limits and rotation but disjoint seeds", () => {
  const { phase, seeds, warmupSeeds, ...settings } = pilot;
  assert.deepEqual({ ...settings, phase: "main", seeds: main.seeds, warmupSeeds: main.warmupSeeds }, main);
  const groups = protocol.seedGroups;
  assert.deepEqual(groups.pilot, seeds);
  assert.deepEqual(groups.main, main.seeds);
  assert.deepEqual(groups.warmup, [...warmupSeeds, ...main.warmupSeeds]);
  const all = Object.values(groups).flat() as string[];
  assert.equal(new Set(all).size, all.length);
  assert.ok([...seeds, ...main.seeds, ...groups.warmup].every((seed) => !seed.startsWith("f09-diag-")));
  assert.deepEqual(main.conditions.D, { threatTicks: [8] });
  assert.equal(main.settlement!.treasury, 10);
  assert.deepEqual(main.conditions.E, { ...main.conditions.D, treasury: 3 });
  assert.deepEqual(main.conditions.F, { ...main.conditions.B, ...main.conditions.D });
  assert.ok(protocol.architectures.exclude.includes("no_available_aid"));
  assert.ok(!protocol.architectures.negative.includes("no_available_aid"));
  assert.deepEqual(main.searchModes, protocol.search.modes);
  assert.deepEqual(main.limits, protocol.search.limits);
  assert.equal(main.searchRepeats, protocol.search.repeats);
  for (const id of [1, 2, 3, 4]) {
    const first = Array.from({ length: main.searchRepeats }, (_, r) => searchOrder(id, r, main.searchModes)[0]);
    for (const mode of main.searchModes!) assert.equal(first.filter((x) => x === mode).length, 2);
  }
});

function diagnostic(condition: "A" | "D" | "E", seed: string, ai: "scripted" | "goap" = "scripted") {
  return runReplay({ ai, seed, iterations: pilot.iterations, scenario: "settlement", agents: 16, locations: 12,
    searchMode: pilot.gomMode, searchLimits: pilot.limits, settlement: { ...pilot.settlement, ...pilot.conditions[condition] } });
}

test("the same threat in D and E isolates the treasury shortage and tests a four-coin contribution", () => {
  const seed = "f09-diag-audit-1";
  const d = diagnostic("D", seed);
  const e = diagnostic("E", seed);
  assert.equal(d.main.initialConditions!.world.settlement!.stocks.warehouse!.weapons, 0);
  assert.equal(e.main.initialConditions!.world.settlement!.stocks.warehouse!.weapons, 0);
  assert.ok(!d.main.obstacles!.some((o) => o.condition === "defense_budget"));
  const defense = e.settlement!.checks.find((c) => c.obstacle.group === "civic")!;
  assert.equal(defense.obstacle.taskId, "defense-8");
  assert.equal(defense.obstacle.condition, "defense_budget");
  assert.equal(defense.obstacle.available, 3);
  assert.equal(defense.obstacle.quantity, 7);
  assert.deepEqual(defense.trial.aid, { kind: "stock", resource: "money", quantity: 4, ownerId: "treasury", destination: "townHall" });
  assert.equal(defense.refusal.completed, false);
  assert.equal(defense.trial.completedAtTick, 29);
  assert.equal(defense.reason, "help_changed_outcome");
  assert.equal(defense.quest!.taskId, "defense-8");
});

test("autonomy counts completed tasks, not cleared intervals, late meals or incomplete windows", () => {
  const { main, settlement } = diagnostic("E", "f09-diag-audit-1");
  const outcomes = settlementOutcomes(main);
  assert.equal(settlement!.totalObstacles, 7);
  assert.equal(outcomes.blockedTasks, 5);
  assert.equal(outcomes.observedBlockedTasks, 3);
  assert.equal(outcomes.resolvedBlockedTasks, 0);
  assert.equal(outcomes.dueObligations, 29);
  assert.equal(outcomes.onTimeObligations, 26);
  const expired = Object.values(main.world.settlement!.orders).find((o) => o.status === "expired")!;
  assert.deepEqual(expired.history.map((h) => h.status), ["offered", "accepted", "expired"]);
  const lateMeal = main.world.tasks["meal-family-2-adult-1-25"]!;
  assert.equal(lateMeal.status, "completed");
  assert.equal(lateMeal.deadlineMissedAtTick, 29);
  assert.equal(lateMeal.pluginData.completedAtTick, 33);
  const row: Episode = { scenario: "E", seed: "f09-diag-audit-1", ai: "scripted", status: "ok",
    candidate: null, quest: null, main, settlement, outcomes };
  const report = questTables("E", [row], ["scripted"]);
  const stats = report.quests[0]!;
  assert.equal(stats.autonomy, 0);
  assert.equal(stats.helpChangedOutcomeRate, 1);
  assert.equal(stats.blockedResolutionRate, 0);
  assert.equal(stats.onTimeRate, 26 / 29);
  assert.deepEqual(report.novelty.map((q) => [q.questInEpisode, q.isFirst]), [[1, true], [2, false]]);
});

test("a refused offer is not an obligation and a goal reached without the player is an independent success", () => {
  const seed = "f09-diag-audit-1";
  const { main, settlement } = diagnostic("A", seed, "goap");
  const refused = Object.values(main.world.settlement!.orders).find((o) => o.status === "refused")!;
  assert.deepEqual(refused.history.map((h) => h.status), ["offered", "refused"]);
  const due = Object.values(main.world.tasks).filter((t) => t.deadlineTick !== undefined && t.deadlineTick < main.config.iterations);
  const outcomes = settlementOutcomes(main);
  assert.equal(outcomes.dueObligations, due.length - 1);
  const row: Episode = { scenario: "A", seed, ai: "goap", status: "ok", candidate: null, quest: null, main, settlement, outcomes };
  const stats = questTables("A", [row], ["goap"]).quests[0]!;
  assert.equal(stats.independentSuccesses, 1);
  assert.equal(stats.autonomy, 1);
  assert.equal(stats.helpChangedOutcomeRate, 0);
  assert.equal(stats.blockedResolutionRate, 1);
  assert.equal(stats.onTimeRate, 1);
});

test("a group with no available aid can still be sampled at a later decision tick", () => {
  const { main, settlement } = diagnostic("D", "f09-diag-audit-8");
  const labor = main.obstacles!.find((o) => o.group === "household" && o.exclusionReason === "no_available_aid")!;
  const meal = settlement!.checks.find((c) => c.obstacle.group === "household")!;
  assert.equal(labor.resource, "labor");
  assert.equal(meal.obstacle.resource, "food");
  assert.ok(labor.decisionTick < meal.obstacle.decisionTick);
});

test("each main seed keeps the same residents, relations, stock and order across A-F", () => {
  const batches = studyBatches(main, "both");
  assert.deepEqual(batches.map((b) => b.id), protocol.conditions);
  const worlds = main.seeds.map((seed) => {
    const conditions = batches.map(({ config }) => createScenario({
      seed, iterations: config.iterations, agentCount: 16, locationCount: 12, settlement: config.settlement,
    }, "settlement").initialConditions!);
    const base = conditions[0]!;
    for (const other of conditions) {
      assert.deepEqual(other.turnOrder, base.turnOrder);
      assert.deepEqual(other.world.agents, base.world.agents);
      const { treasury, ...stock } = other.world.settlement!.stocks;
      const { treasury: initial, ...original } = base.world.settlement!.stocks;
      assert.deepEqual(stock, original);
    }
    return base;
  });
  const first = worlds[0]!.turnOrder!;
  for (const actor of first) assert.equal(worlds.filter((w) => w.turnOrder!.slice(0, 8).includes(actor)).length, 5);
  assert.equal(worlds.filter((w) => w.world.settlement!.stocks.warehouse!.weapons === 1).length, 5);
});

test("matrix prints only expectations and leaves the output directory untouched", (t) => {
  const root = mkdtempSync(join(tmpdir(), "f09-matrix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "no-run");
  const matrix = JSON.parse(execFileSync(process.execPath, ["dist/src/experiments/run.js",
    "--matrix", "--series=architectures", "--out", out], { encoding: "utf8" }));
  assert.equal(existsSync(out), false);
  assert.equal(matrix.total.episodes, 360);
  assert.equal(matrix.total.maxSimulations, 2520);
  assert.equal(matrix.warmup.episodes, 36);
  assert.equal(studyMatrix(pilot).total.episodes, 108);
  const search = studyMatrix(main, "search");
  assert.equal(search.total.bfsSources, 60);
  assert.equal(search.total.searchRows, 240);
  assert.equal(search.warmup.searchRepeats, 1);
  assert.throws(() => studyMatrix({ ...main, conditions: { "../A": {} } }), /Invalid condition/);
  assert.throws(() => studyMatrix({ ...main, seeds: main.warmupSeeds }), /overlap/);
});

test("a short study preserves condition labels and rejects a substituted batch", (t) => {
  const root = mkdtempSync(join(tmpdir(), "f09-study-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sample: StudyConfig = { ...pilot, phase: "smoke", iterations: 3, seeds: ["test-study"], warmupSeeds: [],
    architectures: ["scripted", "gom-htf"], searchRepeats: 1, conditions: { A: {}, E: pilot.conditions.E! } };
  const { dir, errors } = runStudy(sample, "study", root);
  assert.equal(errors, 0);
  const { episodes, pairs } = readStudy(dir);
  assert.deepEqual(episodes.map((e) => e.scenario), ["A", "A", "E", "E"]);
  assert.equal(pairs.length, 2 * 3 * 16);
  assert.ok(episodes.every((e) => e.methods));
  const table = questTables("all", episodes, sample.architectures);
  assert.equal(table.comparisons[0]!.pairedWorlds, 2);
  assert.equal(table.comparisons[0]!.sharedEpisodes, 0);
  assert.ok(table.quests.every((q) => q.D === null && q.N === null));
  assert.ok(table.quests.every((q) => q.autonomy === null && q.helpChangedOutcomeRate === null &&
    q.onTimeRate === null && q.blockedResolutionRate === null && q.novelty === null));
  assert.deepEqual(table.novelty, []);
  assert.deepEqual(table.comparisons.map((r) => r.metric).sort(), protocol.architectures.pairedMetrics.slice().sort());
  const out = join(dir, "results");
  execFileSync(process.execPath, ["dist/src/analysis/run.js", "--run", dir, "--out", out]);
  assert.equal(readFileSync(join(out, "novelty.csv"), "utf8"),
    "scenario,ai,condition,seed,questInEpisode,position,isFirst,novelty,inCommonSample\n");
  const path = join(dir, "E", "manifest.json");
  const manifest = read(path);
  manifest.config.settlement.treasury = 10;
  writeFileSync(path, JSON.stringify(manifest));
  assert.throws(() => readStudy(dir), /Invalid batch manifest/);
});

test("common worlds use condition and seed, not seed alone, and preserve a missing D", () => {
  const row = (scenario: string, ai: string, step: string): Episode => ({
    scenario, ai, seed: "shared", status: "ok", candidate: {}, methods: [step],
    quest: { structure: [step], involvement: { count: 2 } },
  });
  const rows = [row("A", "gom-htf", "cook"), row("B", "gom-htf", "cook"),
    row("A", "htn", "trade"), { ...row("B", "htn", "cook"), quest: null }];
  const [d, n] = questTables("all", rows, ["htn", "gom-htf"]).comparisons;
  assert.equal(d!.pairedWorlds, 2);
  assert.equal(d!.differentMethods, 1);
  assert.equal(d!.differentStructures, 2);
  assert.equal(d!.differentSharedStructures, 1);
  assert.equal(d!.sharedEpisodes, 1);
  assert.equal(d!.sharedGom, null);
  assert.equal(n!.sharedGom, 2);
});

test("the stored controls trace a causal delivery and an independent completion", () => {
  const record = read("experiments/settlement/" + protocol.previousPilot.results);
  assert.equal(record.environment.dirty, false);
  assert.equal(record.measured.episodes, studyMatrix(pilot).total.episodes);
  assert.equal(record.measured.quests, record.metrics[0].checksByReason.help_changed_outcome);
  for (const example of record.controls.examples) {
    const { ai, seed, iterations, settlement } = example;
    const replay = runReplay({ ai, seed, iterations, settlement, scenario: "settlement", agents: 16, locations: 12 });
    const check = replay.settlement!.checks.find((c) => c.obstacle.id === example.obstacle.id)!;
    assert.equal(check.reason, example.reason);
    assert.equal(check.quest?.id ?? null, example.quest);
    for (const decision of ["trial", "refusal"] as const) {
      const branch = check[decision];
      assert.equal(branch.completionEventId ?? null, example[decision].completionEventId);
      assert.equal(branch.completedAtTick ?? null, example[decision].completedAtTick);
      assert.deepEqual(branch.eventIds, example[decision].playerEvents);
    }
  }
});

test("decision replay counts distinct legal moves and ignores the trip home after delivery", () => {
  const { main } = runReplay({ ai: "scripted", seed: pilot.seeds[0]!, iterations: 40,
    settlement: pilot.settlement, scenario: "settlement", agents: 16, locations: 12 });
  const episode = JSON.parse(JSON.stringify(main));
  assert.deepEqual(legalFirstActions(episode), { 1: 58, 2: 26, 3: 2, 4: 2 });
  const completed = completedByMethod(episode);
  assert.equal(completed.forge_tool, 1);
  assert.equal(completed.market_purchase, 2);
  assert.equal(completed.move, undefined);
  episode.world.settlement.stocks.treasury.money++;
  assert.throws(() => legalFirstActions(episode), /Decision replay mismatch/);
});
