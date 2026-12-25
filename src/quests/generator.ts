import type { AgentId, ItemId, LocationId, TaskId, TaskStatus, WorldEvent } from "../types.js";
import type { ReplayBranch, RequestSnapshot, SettlementBranch } from "./replay.js";
import type { SettlementObstacle } from "./obstacles.js";
import type { Situation } from "./situations.js";
import { measureInvolvement, type Involvement } from "./involvement.js";
import { questStructure, settlementMetrics, type QuestStep } from "./metrics.js";

interface Outcome {
  branchId: string;
  status: TaskStatus;
  consumedItems: ItemId[];
  playerCost: number;
  npcCost: number;
}

export interface Quest {
  structure: QuestStep[];
  involvement: Involvement;
  id: string;
  source: { taskId: TaskId; requesterId: AgentId; issuerId?: AgentId; tick: number };
  motive: "guild_duty" | "personal_need";
  obstacle: Omit<Situation, "planId">;
  assistance: { reserveId: ItemId; pickup: "collect" | "handover"; eventIds: string[] };
  participants: { playerId: AgentId; requesterId: AgentId; competitorId?: AgentId; storekeeperId?: AgentId };
  deadlineTick: number;
  success: { taskId: TaskId; status: "completed"; destinationId: LocationId; consumedItemId: ItemId; completedAtTick: number };
  outcomes: { refusal: Outcome; help: Outcome };
}

export function generateSettlementQuest(obstacle: SettlementObstacle, refusal: SettlementBranch, trial: SettlementBranch,
                                        prefix: readonly WorldEvent[] = []) {
  const { taskId, id, deadlineTick } = obstacle;
  const events = trial.events.filter((e) => e.branchId === trial.branchId && e.tick <= deadlineTick);
  const playerEvents = events.filter((e) => e.agentId === "player" && e.payload.obstacleId === id && trial.eventIds.includes(e.id));
  const accepted = playerEvents.find((e) => e.type === "player_request_accepted" && e.taskId === taskId &&
    e.tick === obstacle.decisionTick && Array.isArray(e.payload.eventIds) &&
    obstacle.eventIds.every((source) => (e.payload.eventIds as string[]).includes(source)));
  const delivered = playerEvents.find((e) => trial.aid?.kind === "takeover"
    ? e.taskId === trial.aid.tripId && e.payload.step === "return_home"
    : e.taskId === taskId && e.payload.step === "player_deliver");
  const completed = events.find((e) => e.id === trial.completionEventId && e.taskId === taskId &&
    e.tick === trial.completedAtTick);
  const verified = trial.decision === "help" && refusal.decision === "refuse" &&
    trial.endTick === deadlineTick && refusal.endTick === deadlineTick && trial.status === "delivered" &&
    accepted && delivered && completed && delivered.tick >= accepted.tick && delivered.tick <= completed.tick;
  const reason = refusal.completed ? "independent_success"
    : trial.reason === "no_available_aid" ? "no_available_aid"
    : !trial.completed ? "both_failed"
    : !verified ? "unverified_assistance" : "help_changed_outcome";
  const quest = reason === "help_changed_outcome" ? {
    id: `quest-${id}`, taskId, obstacleId: id, group: obstacle.group, deadlineTick,
    assistance: trial.aid!, eventIds: trial.eventIds, completionEventId: trial.completionEventId!,
    ...settlementMetrics([...prefix, ...events], trial.completionEventId!, id),
  } : null;
  return { reason, quest };
}

function outcome(branch: ReplayBranch, taskId: TaskId): Outcome {
  const { branchId, goals, consumedItems, playerCost, npcCost } = branch;
  return { branchId, status: goals[taskId]!, consumedItems, playerCost, npcCost };
}

// Only the first request replayed from the common history can become a quest.
export function generateQuest(fork: RequestSnapshot, refusal: ReplayBranch, trial: ReplayBranch) {
  const { world, situation } = fork;
  const { taskId, agentId: requesterId, tick } = situation;
  const task = world.tasks[taskId];
  const candidate = {
    taskId, tick, eventIds: situation.eventIds, refusal: refusal.goals[taskId], trial: trial.goals[taskId],
    interventionReason: trial.reason,
  };
  const reject = (reason: string) => ({ candidate: { ...candidate, reason }, quest: null });
  if (!task?.targetLocationId || task.deadlineTick === undefined || !task.assignedAgentIds.includes(requesterId) ||
      task.requiredDoseId !== situation.itemId || (task.status !== "blocked" && task.status !== "open")) {
    return reject("invalid_request");
  }
  if (trial.endTick !== refusal.endTick) return reject("different_horizons");
  if (candidate.trial === candidate.refusal) return reject("unchanged_goal");
  if (refusal.decision !== "refuse" || trial.decision !== "help" || trial.status !== "delivered" ||
      candidate.trial !== "completed" || !candidate.refusal) return reject("no_successful_delivery");

  const events = trial.events.filter((event) => event.branchId === trial.branchId && event.taskId === taskId);
  const accepted = events.find((e) => e.type === "player_request_accepted" && e.payload.requesterId === requesterId);
  const playerId = accepted?.agentId;
  const reserveId = accepted?.payload.reserveId;
  if (!playerId || typeof reserveId !== "string" || reserveId === situation.itemId ||
      accepted.tick !== tick || situation.eventIds.some((id) => !Array.isArray(accepted.payload.eventIds) ||
        !accepted.payload.eventIds.includes(id))) return reject("missing_request");
  const pickup = events.find((e) => e.payload.itemId === reserveId &&
    ((e.type === "item_collected" && e.agentId === playerId) ||
     (e.type === "item_transferred" && e.payload.recipientId === playerId)));
  const delivered = events.find((e) => e.type === "task_completed" && e.agentId === playerId &&
    e.payload.consumedItemId === reserveId);
  if (!pickup || !delivered || pickup.tick < tick || delivered.tick <= pickup.tick || delivered.tick > trial.endTick ||
      !trial.consumedItems.includes(reserveId)) return reject("unverified_delivery");
  if (delivered.tick > task.deadlineTick) return reject("deadline");

  const competitor = situation.competingTaskId && world.events.find((e) => e.branchId === situation.branchId &&
    situation.eventIds.includes(e.id) && e.taskId === situation.competingTaskId && e.agentId);
  const handover = pickup.type === "item_transferred";
  const { planId: _planId, ...obstacle } = situation;
  const record: Omit<Quest, "involvement" | "structure"> = {
    id: `quest-${taskId}-${tick}`,
    source: { taskId, requesterId, issuerId: task.issuerId, tick },
    motive: world.guildOrders[taskId] ? "guild_duty" : "personal_need",
    obstacle,
    assistance: { reserveId, pickup: handover ? "handover" : "collect", eventIds: [accepted.id, pickup.id, delivered.id] },
    participants: { playerId, requesterId, competitorId: competitor ? competitor.agentId : undefined,
      storekeeperId: handover ? pickup.agentId : undefined },
    deadlineTick: task.deadlineTick,
    success: { taskId, status: "completed", destinationId: task.targetLocationId,
      consumedItemId: reserveId, completedAtTick: delivered.tick },
    outcomes: { refusal: outcome(refusal, taskId), help: outcome(trial, taskId) },
  };
  const quest: Quest = {
    ...record, structure: questStructure(record), involvement: measureInvolvement(record, world, trial.events),
  };
  return { candidate: { ...candidate, reason: null }, quest };
}
