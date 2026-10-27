import assert from "node:assert/strict";
import test from "node:test";
import { computeBenchmarkMetrics, normalizedSequenceDistance } from "../src/metrics.js";
import type { AiPlan, ScenarioConfig, WorldState } from "../src/types.js";

test("normalizedSequenceDistance returns a normalized edit distance", () => {
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "collect"]), 0);
  assert.equal(normalizedSequenceDistance(["move"], ["collect"]), 1);
  assert.equal(normalizedSequenceDistance(["move", "collect"], ["move", "trade"]), 0.5);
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
