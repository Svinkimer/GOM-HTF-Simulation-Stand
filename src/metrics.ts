import type { AiPlan, BenchmarkMetrics, ScenarioConfig, SimulationResult, WorldState } from "./types.js";

export function computeBenchmarkMetrics(input: {
  config: ScenarioConfig;
  world: WorldState;
  plans: AiPlan[];
  reactionTimesMs: number[];
  conflictsDetected: number;
  conflictsResolved: number;
}): BenchmarkMetrics {
  const plans = input.plans;
  const archivedCompletedTasks =
    typeof input.world.pluginData.archivedCompletedTaskCount === "number" ? input.world.pluginData.archivedCompletedTaskCount : 0;
  const archivedFailedTasks =
    typeof input.world.pluginData.archivedFailedTaskCount === "number" ? input.world.pluginData.archivedFailedTaskCount : 0;
  const completedTasks = Object.values(input.world.tasks).filter((task) => task.status === "completed").length + archivedCompletedTasks;
  const allTasks = Object.keys(input.world.tasks).length + archivedCompletedTasks + archivedFailedTasks;
  const domainSize = Math.max(1, input.config.domainTaskTypes.length);

  return {
    plansAnalyzed: plans.length,
    averagePlanLength: average(plans.map((plan) => plan.actions.length)),
    averageAbsoluteTaskDiversity: average(plans.map((plan) => new Set(plan.taskTypes).size)),
    averageRelativeTaskDiversity: average(plans.map((plan) => new Set(plan.taskTypes).size / domainSize)),
    averageInvolvedAgents: average(plans.map((plan) => new Set(plan.involvedAgentIds).size)),
    averageNovelty: average(plans.map((plan) => planNovelty(plan, input.config.noveltyDenominator))),
    averageQuestDistance: averagePairwisePlanDistance(plans),
    averageReactionMs: average(input.reactionTimesMs),
    p95ReactionMs: percentile(input.reactionTimesMs, 0.95),
    semanticQuestionableRatio: ratio(plans.filter((plan) => plan.semanticRisk >= 0.5).length, plans.length),
    conflictResolutionRatio: input.conflictsDetected === 0 ? 1 : clamp(ratio(input.conflictsResolved, input.conflictsDetected), 0, 1),
    completedTaskRatio: ratio(completedTasks, allTasks),
    worldEvents: input.world.events.length,
  };
}

export function attachMetrics(result: Omit<SimulationResult, "metrics">): SimulationResult {
  return {
    ...result,
    metrics: computeBenchmarkMetrics({
      config: result.config,
      world: result.world,
      plans: result.diagnostics.plans,
      reactionTimesMs: result.diagnostics.reactionTimesMs,
      conflictsDetected: Math.max(result.world.counters.conflictsDetected, result.diagnostics.conflictsDetected),
      conflictsResolved: Math.max(result.world.counters.conflictsResolved, result.diagnostics.conflictsResolved),
    }),
  };
}

export function normalizedSequenceDistance(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  const rows = left.length + 1;
  const cols = right.length + 1;
  const dp = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i += 1) dp[i]![0] = i;
  for (let j = 0; j < cols; j += 1) dp[0]![j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[left.length]![right.length]! / Math.max(left.length, right.length);
}

function planNovelty(plan: AiPlan, denominator: number): number {
  const byKey = new Map<string, number>();
  for (const literal of plan.expectedLiterals) {
    byKey.set(literal.key, Math.max(byKey.get(literal.key) ?? 0, literal.weight));
  }
  const total = [...byKey.values()].reduce((sum, weight) => sum + weight, 0);
  return clamp(total / Math.max(1, denominator), 0, 1);
}

function averagePairwisePlanDistance(plans: AiPlan[]): number {
  const sampledPlans = samplePlans(plans, 300);
  if (sampledPlans.length < 2) return 0;
  const distances: number[] = [];
  for (let i = 0; i < sampledPlans.length; i += 1) {
    for (let j = i + 1; j < sampledPlans.length; j += 1) {
      distances.push(normalizedSequenceDistance(sampledPlans[i]!.taskTypes, sampledPlans[j]!.taskTypes));
    }
  }
  return average(distances);
}

function samplePlans(plans: AiPlan[], maxPlans: number): AiPlan[] {
  if (plans.length <= maxPlans) return plans;
  if (maxPlans <= 1) return plans.slice(0, 1);
  const lastIndex = plans.length - 1;
  return Array.from({ length: maxPlans }, (_, index) => plans[Math.round((index * lastIndex) / (maxPlans - 1))]!);
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1);
  return sorted[index]!;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return numerator / denominator;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
