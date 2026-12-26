import { isDeepStrictEqual } from "node:util";
import { runSimulation } from "../simulation.js";
import { generateQuest, generateSettlementQuest } from "./generator.js";
import type { ActionResult, AgentId, InitialConditions, SimulationOptions, SimulationResult, SimulationRunHooks, WorldState } from "../types.js";
import type { SettlementObstacle } from "./obstacles.js";
import type { Situation } from "./situations.js";

export interface RequestSnapshot {
  situation: Situation;
  world: WorldState;
  actionResults: ActionResult[];
  schedule: InitialConditions["schedule"];
}

export interface SettlementSnapshot {
  obstacle: SettlementObstacle;
  world: WorldState;
  actionResults: ActionResult[];
  schedule: InitialConditions["schedule"];
  turnOrder: AgentId[];
  controller: unknown;
}

type EpisodeOptions = Omit<SimulationOptions, "playerDecision">;
type Decision = NonNullable<SimulationOptions["playerDecision"]>;

function settlementBranch(options: EpisodeOptions, main: SimulationResult, fork: SettlementSnapshot, decision: Decision) {
  const { taskId, id, deadlineTick } = fork.obstacle;
  const branchId = `${decision}-${id}`;
  const result = runSimulation({ ...options, playerDecision: undefined }, {
    replayBranchId: branchId,
    // Keep the original calendar and configuration even when stopping at a deadline.
    stopAfterTick: decision === "help" ? deadlineTick : undefined,
    onSettlementDecision(snapshot) {
      if (snapshot.obstacle.id !== id) return;
      if (!isDeepStrictEqual(snapshot, fork)) throw new Error(`History diverged before branch ${branchId}`);
      return decision;
    },
  });
  const { settlementIntervention: intervention, world } = result;
  if (!intervention || intervention.obstacleId !== id) throw new Error(`Missing decision in branch ${branchId}`);
  if (decision === "refuse" && (!isDeepStrictEqual(world, main.world) ||
      !isDeepStrictEqual(result.actionResults, main.actionResults) || !isDeepStrictEqual(result.obstacles, main.obstacles))) {
    throw new Error(`Refusal did not reproduce the main episode: ${id}`);
  }
  const events = world.events.slice(fork.world.events.length).filter((event) => event.tick <= deadlineTick);
  const task = world.tasks[taskId]!;
  const completedAt = task.pluginData.completedAtTick;
  const completion = typeof completedAt === "number" && completedAt <= deadlineTick && task.status === "completed"
    ? events.find((e) => e.tick === completedAt && e.taskId === taskId &&
      (e.type === "task_completed" || e.type === "recovered" || e.payload.status === "fulfilled" ||
        ["pay_soldier", "pay_tax", "pay_worker"].includes(String(e.payload.step))))
    : undefined;
  const npcCost = result.actionResults.slice(fork.actionResults.length).reduce((cost, action) =>
    cost + (action.success && action.tick <= deadlineTick ? action.action.cost : 0), 0);
  return { branchId: world.branchId, decision, endTick: deadlineTick, events, npcCost,
    playerCost: intervention.turns, status: intervention.status, reason: intervention.reason, aid: intervention.aid,
    eventIds: intervention.eventIds, completed: !!completion, completedAtTick: completion?.tick, completionEventId: completion?.id };
}

export type SettlementBranch = ReturnType<typeof settlementBranch>;

function settlementReport(options: EpisodeOptions, main: SimulationResult, forks: SettlementSnapshot[], alternative: Decision) {
  const obstacles = main.obstacles!;
  const checks = forks.map((fork) => {
    const refusal = settlementBranch(options, main, fork, "refuse");
    const trial = settlementBranch(options, main, fork, alternative);
    return { obstacle: fork.obstacle, sharedEventCount: fork.world.events.length, refusal, trial,
      ...generateSettlementQuest(fork.obstacle, refusal, trial, fork.world.events) };
  });
  const classification = (obstacle: SettlementObstacle) => {
    if (obstacle.resolvedBeforeDecision) return "resolved_before_decision";
    if (obstacle.decisionTick > obstacle.deadlineTick) return "no_decision_window";
    if (obstacle.deadlineTick >= main.config.iterations) return "incomplete_observation";
    if (obstacle.exclusionReason) return obstacle.exclusionReason;
    return checks.find((check) => check.obstacle.id === obstacle.id)?.reason ?? "not_sampled";
  };
  const first = obstacles[0];
  const firstObstacle = first ? { id: first.id, taskId: first.taskId, reason: classification(first) } : null;
  const firstChecked = checks[0] ? { id: checks[0].obstacle.id, taskId: checks[0].obstacle.taskId, reason: checks[0].reason } : null;
  const count = (reason: string) => obstacles.filter((obstacle) => classification(obstacle) === reason).length;
  return {
    checks, quests: checks.flatMap((check) => check.quest ? [check.quest] : []), firstObstacle, firstChecked,
    totalObstacles: obstacles.length, remainingObstacles: obstacles.length - checks.length,
    resolvedBeforeDecision: count("resolved_before_decision"), incompleteObservations: count("incomplete_observation"),
    noAvailableAid: count("no_available_aid"), notSampled: count("not_sampled"), noDecisionWindow: count("no_decision_window"),
  };
}

export type SettlementReport = ReturnType<typeof settlementReport>;

// Replaying from tick zero rebuilds the plugin's private intentions and cached plans.
function replayBranch(options: EpisodeOptions, fork: RequestSnapshot, branchId: string, decision: Decision) {
  const result = runSimulation({ ...options, playerDecision: decision }, {
    replayBranchId: branchId,
    onRequest(snapshot) {
      if (!isDeepStrictEqual(snapshot, fork)) throw new Error(`History diverged before branch ${branchId}`);
    },
  });
  const { world, intervention } = result;
  if (!intervention) throw new Error(`Missing request in branch ${branchId}`);
  const events = world.events.slice(fork.world.events.length);
  const actions = result.actionResults.slice(fork.actionResults.length).concat(intervention.results);
  const goals = Object.fromEntries(Object.values(world.tasks).map((task) => [task.id, task.status]));
  const consumedItems = events.flatMap(({ type, payload }) =>
    type === "task_completed" && typeof payload.consumedItemId === "string" ? [payload.consumedItemId] : []);
  let npcCost = 0;
  let playerCost = 0;
  for (const { action, success } of actions) {
    if (!success) continue;
    if (action.agentId === world.playerRequest?.playerId) playerCost += action.cost;
    else npcCost += action.cost;
  }
  return {
    branchId, decision, status: intervention.status, reason: intervention.reason, endTick: world.tick,
    goals, consumedItems, npcCost, playerCost, events,
  };
}

export type ReplayBranch = ReturnType<typeof replayBranch>;

export function runReplay(options: EpisodeOptions, alternative: Decision = "help",
                          hooks: Pick<SimulationRunHooks, "onProgress" | "onPlanningRequest"> = {}) {
  let fork: RequestSnapshot | undefined;
  const forks: SettlementSnapshot[] = [];
  const main = runSimulation({ ...options, playerDecision: undefined }, {
    ...hooks, onRequest(snapshot) { fork = snapshot; },
    onSettlementDecision(snapshot) { forks.push(snapshot); return undefined; },
  });
  if (main.obstacles) return { main, comparison: null, candidate: null, quest: null,
    settlement: settlementReport(options, main, forks, alternative) };
  if (!fork) return { main, comparison: null, candidate: null, quest: null };

  const refusal = replayBranch(options, fork, "refusal", "refuse");
  const trial = replayBranch(options, fork, alternative === "help" ? "help" : "repeat-refusal", alternative);
  const changedGoals = Object.keys(refusal.goals).filter((id) => refusal.goals[id] !== trial.goals[id]);
  const comparison = {
    situation: fork.situation, sharedEventCount: fork.world.events.length,
    refusal, trial, changedGoals,
    targetChanged: changedGoals.includes(fork.situation.taskId),
    costDifference: trial.npcCost + trial.playerCost - (refusal.npcCost + refusal.playerCost),
  };
  return { main, comparison, ...generateQuest(fork, refusal, trial) };
}
