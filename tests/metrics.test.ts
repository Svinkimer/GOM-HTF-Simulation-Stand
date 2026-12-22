import assert from "node:assert/strict";
import test from "node:test";
import { change, median, questTables, type Episode } from "../src/analysis/tables.js";
import { computeBenchmarkMetrics, normalizedSequenceDistance } from "../src/metrics.js";
import { computeQuestMetrics, questStructure } from "../src/quests/metrics.js";
import { runReplay } from "../src/quests/replay.js";
import type { AiPlan, ScenarioConfig, WorldState } from "../src/types.js";

test("normalizedSequenceDistance returns a normalized edit distance", () => {
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "collect"]), 0);
  assert.equal(normalizedSequenceDistance(["move"], ["collect"]), 1);
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "trade"]), 0.5);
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
