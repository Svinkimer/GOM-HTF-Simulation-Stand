import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import type { IntentionState } from "../gom-htf/intentions.js";
import type { PlanningTrace } from "../gom-htf/planner.js";
import { GomHtfPlugin } from "../plugins.js";
import type { SearchLimits, SearchMode, SearchStats } from "../search/bfs.js";
import { runSimulation } from "../simulation.js";
import type { ScenarioConfig, SimulationOptions, WorldState } from "../types.js";

export interface PlanningRequest {
  attemptId: number;
  scenario: ScenarioConfig;
  world: WorldState;
  intentions: IntentionState;
  limits: SearchLimits;
  replan?: PlanningTrace["replan"];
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
  const taskId = plan.goalTaskId ?? trace.methods[0]?.taskId ?? trace.rejected[0]?.taskId;
  const deadline = taskId ? world.tasks[taskId]?.deadlineTick : undefined;
  const attempt = {
    attemptId, mode, agentId: intentions.agentId, tick: world.tick, taskId, limits, buildMs,
    status: trace.reason ?? "found", rejected: trace.rejected, ...totals,
    actions: plan.actions.map((action) => action.id),
    length: plan.actions.length,
    cost: plan.actions.reduce((sum, action) => sum + action.cost, 0),
    withinDeadline: deadline === undefined || !plan.actions.length ? null : world.tick + plan.actions.length - 1 <= deadline,
  };
  return { attempt, calls };
}

export function searchOrder(attemptId: number, repeat = 0) {
  const modes: SearchMode[] = ["bfs", "bfs-visited"];
  if ((attemptId + repeat) % 2 === 0) modes.reverse();
  return modes;
}

export function replaySearch(request: PlanningRequest) {
  return searchOrder(request.attemptId).map((mode) => measureSearch(request, mode));
}

export function runSearchExperiment(options: Omit<SimulationOptions, "ai">, outputDir?: string) {
  const requests: PlanningRequest[] = [];
  runSimulation({ ...options, ai: "gom-htf" }, { onPlanningRequest: (request) => requests.push(request) });
  const runs = requests.flatMap(replaySearch);
  const results = { requests, attempts: runs.map((run) => run.attempt), calls: runs.flatMap((run) => run.calls) };
  if (outputDir) {
    mkdirSync(outputDir, { recursive: true });
    for (const [name, rows] of Object.entries(results)) {
      writeFileSync(join(outputDir, `${name}.jsonl`), rows.map((row) => JSON.stringify(row) + "\n").join(""), { flag: "wx" });
    }
  }
  return results;
}
