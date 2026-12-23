import { isDeepStrictEqual } from "node:util";
import { runSimulation } from "../simulation.js";
import { generateQuest } from "./generator.js";
import type { ActionResult, InitialConditions, SimulationOptions, SimulationRunHooks, WorldState } from "../types.js";
import type { Situation } from "./situations.js";

export interface RequestSnapshot {
  situation: Situation;
  world: WorldState;
  actionResults: ActionResult[];
  schedule: InitialConditions["schedule"];
}

type EpisodeOptions = Omit<SimulationOptions, "playerDecision">;
type Decision = NonNullable<SimulationOptions["playerDecision"]>;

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
  const main = runSimulation({ ...options, playerDecision: undefined }, {
    ...hooks, onRequest(snapshot) { fork = snapshot; },
  });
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
