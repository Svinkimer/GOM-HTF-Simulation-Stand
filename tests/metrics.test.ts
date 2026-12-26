import assert from "node:assert/strict";
import test from "node:test";
import { change, median, questTables, type Episode } from "../src/analysis/tables.js";
import { computeBenchmarkMetrics, normalizedSequenceDistance } from "../src/metrics.js";
import { computeQuestMetrics, episodeMetrics, questStructure, settlementMetrics } from "../src/quests/metrics.js";
import { runReplay } from "../src/quests/replay.js";
import type { AiPlan, ScenarioConfig, WorldEvent, WorldState } from "../src/types.js";

test("normalizedSequenceDistance returns a normalized edit distance", () => {
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "collect"]), 0);
  assert.equal(normalizedSequenceDistance(["move"], ["collect"]), 1);
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "trade"]), 0.5);
});

test("two quests in one of two 100-tick episodes give 50% coverage and one quest per 100 ticks", () => {
  const quests = [
    { structure: ["production", "trade", "delivery"], involvement: { count: 2 } },
    { structure: ["production", "trade", "issue", "delivery"], involvement: { count: 4 } },
  ];
  assert.deepEqual(episodeMetrics([{ ticks: 100, quests: [] }, { ticks: 100, quests }]), {
    episodes: 2, ticks: 200, withQuest: 1, quests: 2, pairs: 1, diversity: 1 / 4,
    diversityWithoutTravel: 1 / 4, novelty: 1 / 4, noveltyByQuest: [null, 1 / 4],
    averageInvolvement: 3, questFrequency: 0.5, questsPer100Ticks: 1,
  });
  assert.equal(episodeMetrics([{ ticks: 100, quests: [] }]).averageInvolvement, null);
  assert.equal(episodeMetrics([{ ticks: 100, quests: quests.slice(0, 1) }]).diversity, null);
});

test("novelty uses the nearest earlier structure, not the last one or the mean distance", () => {
  const quests = [["trade", "delivery"], ["travel", "trade", "delivery"], ["trade", "delivery"]]
    .map((structure) => ({ structure, involvement: { count: 2 } }));
  const metrics = episodeMetrics([{ ticks: 10, quests: quests.slice(0, 2) }, { ticks: 10, quests: quests.slice(2) }]);
  assert.deepEqual(metrics.noveltyByQuest, [null, 1 / 3, 0]);
  assert.equal(metrics.novelty, 1 / 6);
  assert.equal(metrics.diversity, 2 / 9);
  assert.equal(metrics.diversityWithoutTravel, 0);
  assert.deepEqual(quests[1]!.structure, ["travel", "trade", "delivery"]);
  const empty = episodeMetrics([]);
  assert.equal(empty.novelty, null);
  assert.deepEqual(empty.noveltyByQuest, []);
  const single = episodeMetrics([{ ticks: 10, quests: quests.slice(0, 1) }]);
  assert.equal(single.novelty, null);
  assert.equal(single.diversityWithoutTravel, null);
  assert.deepEqual(single.noveltyByQuest, [null]);
});

test("novelty uses a fixed order, equal prefixes and an independent history for each architecture", () => {
  const row = (ai: string, scenario: string, seed: string, structure: string[]): Episode => ({
    ai, scenario, seed, status: "ok", candidate: {}, quest: { structure, involvement: { count: 1 } },
  });
  const architectures = ["gom-htf", "htn", "goap"];
  const rows = [
    row("gom-htf", "B", "01", ["care"]), row("gom-htf", "A", "02", ["travel", "trade"]),
    row("gom-htf", "A", "01", ["trade"]), row("htn", "A", "02", ["trade"]),
    row("htn", "B", "01", ["trade"]), row("goap", "A", "01", ["delivery"]),
    { ...row("htn", "A", "00", ["care"]), status: "error" as const },
  ];
  const report = questTables("all", rows, architectures);
  assert.deepEqual(questTables("all", rows.slice().reverse(), architectures), report);
  assert.deepEqual(report.novelty.map((q) => [q.condition, q.seed, q.isFirst, q.novelty]), [
    ["A", "01", true, null], ["A", "02", false, 1 / 2], ["B", "01", false, 1],
    ["A", "02", true, null], ["B", "01", false, 0], ["A", "01", true, null],
  ]);
  assert.ok(report.quests.every((q) => q.noveltyQuests === 1 && q.noveltyCount === 0 && q.novelty === null));
  const pair = report.comparisons.find((r) => r.baseline === "htn" && r.metric === "novelty")!;
  assert.equal(pair.sampleQuests, 2);
  assert.equal(pair.gom, 1 / 2);
  assert.equal(pair.base, 0);
  assert.equal(pair.sharedSampleQuests, 2);
  assert.equal(pair.sharedGom, 1);
  assert.equal(pair.sharedBase, 0);
  const onlyTwo = questTables("all", rows, ["gom-htf", "htn"]);
  assert.deepEqual(onlyTwo.quests.map((q) => [q.noveltyQuests, q.noveltyCount, q.novelty]), [[2, 1, 1 / 2], [2, 1, 0]]);
  assert.deepEqual(onlyTwo.novelty.map((q) => q.inCommonSample), [true, true, false, true, true]);
  const noQuests = questTables("all", rows, ["gom-htf", "scripted"]);
  assert.equal(noQuests.quests[0]!.novelty, null);
  assert.equal(noQuests.quests[0]!.noveltyQuests, 0);
  assert.equal(noQuests.comparisons.find((r) => r.metric === "novelty")!.gom, null);
});

test("causal links follow consumed lots and the actual refusal, not names, recipients or nearby actions", () => {
  const chain = (resident: string, goods: string) => {
    const events: WorldEvent[] = [];
    const event = (id: string, type: string, agentId: string, payload: WorldEvent["payload"], taskId = "goal") => {
      events.push({ id, type, agentId, taskId, tick: events.length, branchId: "main", message: goods, payload });
    };
    const action = (id: string, type: string, actor: string, payload: WorldEvent["payload"], taskId: string) => {
      event("applied-" + id, "action_applied", actor, {}, taskId);
      event(id, type, actor, payload, taskId);
      const applied = events.at(-2)!, effect = events.at(-1)!;
      applied.actionId = effect.actionId = "action-" + id;
      applied.executorId = effect.executorId = actor;
      effect.tick = applied.tick;
      effect.effectIndex = 0;
    };
    const stock = (ownerId: string, before: number, spent: number, received: number) =>
      ({ ownerId, resource: goods, before, spent, received, after: before - spent + received });
    action("made", "stock_changed", resident, { recipe: goods, changes: [stock("shop", 0, 0, 1)] }, "production");
    action("sold", "stock_changed", "trader", { kind: "buy", status: "fulfilled", recipientId: "passive",
      changes: [stock("shop", 1, 1, 0), stock("house", 0, 0, 1)] }, "trade");
    action("denied", "order_refused", "supplier", { resource: goods }, "request");
    action("nearby", "stock_changed", "stranger", { recipe: goods, changes: [stock("other", 0, 0, 1)] }, "unrelated");
    event("blocked", "goal_blocked", "passive", { eventIds: ["denied"] });
    event("accepted", "player_request_accepted", "player", { eventIds: ["blocked"], obstacleId: "blocked" });
    event("delivered", "stock_changed", "player", { step: "player_deliver", obstacleId: "blocked",
      changes: [stock("house", 1, 0, 1)] });
    action("used", "stock_changed", "parent", { operationId: "goal", changes: [stock("house", 2, 2, 0)] }, "goal");
    event("done", "task_completed", "parent", {});
    return settlementMetrics(events, "done", "blocked");
  };
  const first = chain("producer", "wood"), renamed = chain("new-name", "iron");
  assert.deepEqual(first.structure, ["production", "trade", "refusal", "blockage", "accept_help", "delivery",
    "consumption", "completion"]);
  assert.deepEqual(renamed.structure, first.structure);
  assert.equal(first.involvement.count, 4);
  assert.equal(renamed.involvement.count, first.involvement.count);
  assert.deepEqual(first.involvement.contributors.map((c) => c.agentId), ["producer", "trader", "supplier", "parent"]);
  assert.deepEqual(first.causalLinks.find((e) => e.eventId === "used")!.sources, ["sold", "delivered"]);
  assert.ok(first.involvement.contributors.every((c) => c.evidence.every((e) => e.actionId && e.appliedEventId)));
  assert.equal(episodeMetrics([{ ticks: 100, quests: [first, renamed] }]).diversity, 0);
});

test("quest diversity retains repeated observations and measures a handover as one insertion", () => {
  const options = { ai: "gom-htf", iterations: 18, agents: 4, locations: 6, seed: "a" } as const;
  const direct = runReplay({ ...options, scenario: "medicine-shortage" }).quest!;
  const guarded = runReplay({ ...options, scenario: "medicine-storekeeper" }).quest!;
  const renamed = structuredClone(direct);
  renamed.obstacle.agentId = renamed.participants.requesterId = renamed.source.requesterId = "other";
  renamed.structure = questStructure(renamed);
  assert.deepEqual(direct.structure, ["competition", "blockage", "delivery"]);
  assert.equal(computeQuestMetrics([]).diversity, null);
  assert.equal(computeQuestMetrics([null, direct]).diversity, null);
  assert.equal(computeQuestMetrics([direct, renamed]).diversity, 0);
  assert.equal(computeQuestMetrics([direct, guarded]).diversity, 1 / 4);
  assert.deepEqual(computeQuestMetrics([direct, renamed, guarded, null]), {
    episodes: 4, quests: 3, pairs: 3, diversity: 1 / 6, averageInvolvement: 2, questFrequency: 3 / 4,
    diversityWithoutTravel: 1 / 6, novelty: 1 / 8,
  });
});

test("report compares D and N with independent baselines and distinguishes zero from missing", () => {
  const options = { ai: "gom-htf", iterations: 18, agents: 4, locations: 6, seed: "a" } as const;
  const a = runReplay({ ...options, scenario: "medicine-shortage" }).quest!;
  const b = runReplay({ ...options, scenario: "medicine-storekeeper" }).quest!;
  const rows: Episode[] = [];
  for (const [ai, quests] of Object.entries({ goap: [a, b], htn: [a, a], "gom-htf": [a, a] })) {
    quests.forEach((quest, i) => rows.push({ ai, seed: String(i), scenario: "example", status: "ok", candidate: {},
      quest: { ...quest, involvement: { ...quest.involvement, count: ai === "htn" ? 4 : 2 } } }));
  }
  const gom = questTables("all", rows, ["goap", "htn", "gom-htf"]).quests.at(-1)!;
  assert.equal(gom.bestD, "goap");
  assert.equal(gom.bestN, "htn");
  assert.equal(gom.deltaDPercent, -100);
  assert.equal(gom.deltaNPercent, -50);
  assert.deepEqual(change(2, 0), { difference: 2, percent: null, reason: "zero_baseline" });
  assert.equal(change(median([100, 4, 6, 2]), 4).percent, 25);
});

test("computeBenchmarkMetrics calculates first-semester benchmark values", () => {
  const config: ScenarioConfig = {
    id: "test",
    seed: "seed",
    iterations: 1,
    agentCount: 2,
    locationCount: 2,
    domainTaskTypes: ["move", "collect", "complete", "social"],
    noveltyDenominator: 4,
  };
  const plans: AiPlan[] = [
    makePlan("p1", ["move", "collect", "complete"], ["agent-1"], 0.2, 2),
    makePlan("p2", ["move", "social", "complete"], ["agent-1", "agent-2"], 0.7, 4),
  ];
  const world: WorldState = {
    tick: 1,
    agents: {},
    locations: {},
    items: {},
    organizations: {},
    facts: [],
    events: [],
    branchId: "main",
    activeConflicts: {},
    guildOrders: {},
    counters: { eventsCreated: 0, conflictsDetected: 2, conflictsResolved: 1 },
    pluginData: {},
    tasks: {
      "task-1": task("task-1", "completed"),
      "task-2": task("task-2", "open"),
    },
  };

  const metrics = computeBenchmarkMetrics({
    config,
    world,
    plans,
    reactionTimesMs: [10, 20, 30],
    conflictsDetected: 2,
    conflictsResolved: 1,
  });

  assert.equal(metrics.plansAnalyzed, 2);
  assert.equal(metrics.averagePlanLength, 3);
  assert.equal(metrics.averageAbsoluteTaskDiversity, 3);
  assert.equal(metrics.averageRelativeTaskDiversity, 0.75);
  assert.equal(metrics.averageInvolvedAgents, 1.5);
  assert.equal(metrics.averageNovelty, 0.75);
  assert.equal(metrics.averageReactionMs, 20);
  assert.equal(metrics.semanticQuestionableRatio, 0.5);
  assert.equal(metrics.conflictResolutionRatio, 0.5);
  assert.equal(metrics.completedTaskRatio, 0.5);
});

function makePlan(id: string, taskTypes: string[], involvedAgentIds: string[], semanticRisk: number, noveltyWeight: number): AiPlan {
  return {
    id,
    agentId: involvedAgentIds[0]!,
    architecture: "GOAP",
    createdAtTick: 0,
    actions: taskTypes.map((taskType, index) => ({
      id: `${id}-${index}`,
      agentId: involvedAgentIds[0]!,
      name: taskType,
      actionType: "work",
      targetAgentIds: [],
      taskType,
      semanticTags: [],
      preconditions: [],
      effects: [],
      cost: 1,
      narrativeRisk: semanticRisk,
      expectedLiterals: [],
    })),
    taskTypes,
    involvedAgentIds,
    semanticRisk,
    expectedLiterals: [{ key: `${id}:literal`, weight: noveltyWeight }],
  };
}

function task(id: string, status: "open" | "completed") {
  return {
    id,
    kind: "task" as const,
    name: id,
    tags: [],
    pluginData: {},
    taskKind: "questSeed" as const,
    taskType: "complete",
    assignedAgentIds: [],
    targetEntityIds: [],
    goal: { kind: "taskStatus" as const, taskId: id, status: "completed" as const },
    preconditions: [],
    effects: [],
    priority: 1,
    dependencies: [],
    status,
    semanticTags: [],
  };
}
