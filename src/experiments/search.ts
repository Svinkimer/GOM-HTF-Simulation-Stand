import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { IntentionState } from "../gom-htf/intentions.js";
import { rankGoals } from "../gom-htf/goals.js";
import { decomposeGoal } from "../gom-htf/methods.js";
import { primitives, type PlanningTrace } from "../gom-htf/planner.js";
import { GomHtfPlugin } from "../plugins.js";
import type { SearchLimits, SearchMode, SearchStats } from "../search/bfs.js";
import { actionOptions, createSearchState, goalReached, searchTaskForStep, transition } from "../search/domain.js";
import { runSimulation } from "../simulation.js";
import type { AiPlan, ScenarioConfig, SimulationOptions, WorldState } from "../types.js";
import { isPredicateSatisfied } from "../world.js";

export const searchModes: readonly SearchMode[] = ["bfs", "bfs-visited", "direct", "direct-neighbor"];

export interface InactiveRequest {
  attemptId: number;
  agentId: string;
  tick: number;
  taskId?: string;
  status: "no_active_goal" | "already_satisfied" | "blocked_before_search";
}

export interface PlanningRequest {
  attemptId: number;
  targetTaskId?: string | null;
  scenario: ScenarioConfig;
  world: WorldState;
  intentions: IntentionState;
  limits: SearchLimits;
  replan?: PlanningTrace["replan"];
}

// Independently reconstruct the chosen method. A settlement plan can end at
// a real handoff to another actor, not necessarily at the global task goal.
export function validatePlan(request: PlanningRequest, plan: AiPlan) {
  const { world, intentions } = request;
  const actor = intentions.agentId;
  const invalid = (reason: string) => ({ valid: false, reason, reached: false, cost: 0 });
  const ranked = rankGoals(world, actor);
  const id = plan.goalTaskId;
  const goal = ranked.goals.find((g) => g.taskId === id && g.available);
  if (!id || !goal || plan.agentId !== actor || plan.createdAtTick !== world.tick ||
      (request.targetTaskId !== undefined && request.targetTaskId !== ranked.selectedTaskId)) return invalid("wrong_goal");
  if (id !== ranked.selectedTaskId && !plan.planning?.rejected.some((r) => r.taskId === ranked.selectedTaskId)) {
    return invalid("unexpected_goal_change");
  }
  const promised = ranked.goals.filter((g) => g.taskId !== id && g.source === "guild")
    .map((g) => world.guildOrders[g.taskId]!.doseId);
  const method = decomposeGoal(world, actor, goal, { protectedItems: promised });
  if (!method.feasible || !plan.actions.length || !isDeepStrictEqual(plan.taskTypes, plan.actions.map((a) => a.taskType))) {
    return invalid("invalid_method");
  }
  if (goal.deadlineTick !== undefined && world.tick + plan.actions.length - 1 > goal.deadlineTick) return invalid("deadline");
  let state = world;
  let index = 0;
  let cost = 0;
  for (const step of primitives(method)) {
    let local = createSearchState(state, searchTaskForStep(id, step));
    while (!goalReached(local)) {
      const action = plan.actions[index++];
      if (!action || action.taskId !== id || action.agentId !== actor ||
          !actionOptions(local).some((candidate) => isDeepStrictEqual(candidate, action))) return invalid("invalid_action");
      const next = transition(local, action);
      if (!next) return invalid("failed_transition");
      cost += action.cost;
      local = next;
    }
    state = local.world;
  }
  if (index !== plan.actions.length || cost !== method.ticks) return invalid("length_or_cost");
  const task = state.tasks[id];
  const reached = !!task && task.status === "completed" && isPredicateSatisfied(task.goal, state, actor);
  if (world.rules !== "settlement" && !reached) return invalid("goal_not_reached");
  return { valid: true, reason: null, reached, cost };
}

export function measureSearch(request: PlanningRequest, mode: SearchMode) {
  const { attemptId, scenario, world, intentions, limits } = structuredClone(request);
  const plugin = new GomHtfPlugin();
  const context = { scenario, tick: world.tick, searchMode: mode, searchLimits: limits };
  const start = performance.now();
  const plan = plugin.planIntention(intentions, world, context);
  const buildMs = performance.now() - start;

  const trace = plan.planning!;
  const totals: SearchStats = { calls: 0, directChecks: 0, expansions: 0, actionChecks: 0, cycles: 0, duplicates: 0 };
  const calls = [];
  for (const { stats, ...search } of trace.searches) {
    totals.calls += stats.calls;
    totals.directChecks += stats.directChecks;
    totals.expansions += stats.expansions;
    totals.actionChecks += stats.actionChecks;
    totals.cycles += stats.cycles;
    totals.duplicates += stats.duplicates;
    if (stats.calls) calls.push({ attemptId, callIndex: calls.length, ...search, ...stats });
  }
  const targetTaskId = request.targetTaskId ?? rankGoals(request.world, intentions.agentId).selectedTaskId;
  const taskId = plan.goalTaskId ?? targetTaskId ?? trace.rejected[0]?.taskId;
  const deadline = taskId ? world.tasks[taskId]?.deadlineTick ?? trace.goals.find((g) => g.taskId === taskId)?.deadlineTick : undefined;
  const verification = plan.actions.length || plan.goalTaskId || trace.searches.at(-1)?.status === "found" && !trace.reason
    ? validatePlan(request, plan) : null;
  const changedGoal = !!plan.goalTaskId && plan.goalTaskId !== targetTaskId;
  const status = verification ? !verification.valid ? "invalid_plan" : changedGoal ? "goal_changed" : "found"
    : trace.searches.find((s) => ["depth_limit", "expansion_limit", "exhausted"].includes(s.status))?.status ??
      (trace.reason === "no_active_goal" || trace.reason === "already_satisfied" ? trace.reason : "blocked_before_search");
  const attempt = {
    attemptId, mode, agentId: intentions.agentId, tick: world.tick, taskId, targetTaskId, limits, buildMs,
    status, changedGoal, verification, rejected: trace.rejected, ...totals,
    limitStops: trace.searches.filter((s) => s.status === "depth_limit" || s.status === "expansion_limit").length,
    actions: plan.actions.map((action) => action.id),
    length: plan.actions.length,
    cost: plan.actions.reduce((sum, action) => sum + action.cost, 0),
    withinDeadline: deadline === undefined || !plan.actions.length ? null : world.tick + plan.actions.length - 1 <= deadline,
  };
  return { attempt, calls };
}

export function searchOrder(attemptId: number, repeat = 0, modes: readonly SearchMode[] = searchModes) {
  const offset = (attemptId - 1 + repeat) % modes.length;
  return [...modes.slice(offset), ...modes.slice(0, offset)];
}

export function replaySearch(request: PlanningRequest, modes: readonly SearchMode[] = searchModes) {
  return searchOrder(request.attemptId, 0, modes).map((mode) => measureSearch(request, mode));
}

export function runSearchExperiment(options: Omit<SimulationOptions, "ai">, outputDir?: string) {
  const requests: PlanningRequest[] = [];
  const inactive: InactiveRequest[] = [];
  runSimulation({ ...options, ai: "gom-htf", searchMode: "bfs" }, {
    onPlanningRequest: (request) => requests.push(request), onInactiveRequest: (row) => inactive.push(row),
  });
  const runs = requests.flatMap((request) => replaySearch(request));
  const results = { requests, inactive, attempts: runs.map((run) => run.attempt), calls: runs.flatMap((run) => run.calls) };
  if (outputDir) {
    mkdirSync(outputDir, { recursive: true });
    for (const [name, rows] of Object.entries(results)) {
      writeFileSync(join(outputDir, `${name}.jsonl`), rows.map((row) => JSON.stringify(row) + "\n").join(""), { flag: "wx" });
    }
  }
  return results;
}
