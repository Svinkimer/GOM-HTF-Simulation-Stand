import type { AgentId, WorldEvent, WorldSnapshot } from "../types.js";
import type { Quest } from "./generator.js";

interface Evidence {
  actionId?: string;
  appliedEventId?: string;
  branchId: string;
  eventId: string;
  type: string;
}

export interface Involvement {
  count: number;
  contributors: { agentId: AgentId; evidence: Evidence[] }[];
}

export function measureInvolvement(
  quest: Pick<Quest, "obstacle" | "assistance" | "participants" | "outcomes">,
  history: WorldSnapshot, helpEvents: readonly WorldEvent[],
): Involvement {
  const { obstacle, assistance, participants, outcomes } = quest;
  const evidence = new Map<AgentId, Evidence[]>();
  function credit(agentId: AgentId, event: WorldEvent) {
    if (agentId === participants.playerId || history.agents[agentId]?.kind !== "agent") return;
    const records = evidence.get(agentId) ?? [];
    if (records.some((r) => r.branchId === event.branchId && r.eventId === event.id)) return;
    records.push({ branchId: event.branchId, eventId: event.id, type: event.type });
    evidence.set(agentId, records);
  }

  function scan(events: readonly WorldEvent[], branchId: string, shared: boolean) {
    const applied = new Map<string, WorldEvent>();
    for (const event of events) {
      if (event.branchId !== branchId) continue;
      const { type, taskId, payload, actionId, executorId } = event;
      // Acceptance creates the actual demand. An offer alone does not.
      if (shared && type === "guild_order_accepted" && taskId &&
          (taskId === obstacle.taskId || taskId === obstacle.competingTaskId)) {
        const order = history.guildOrders[taskId];
        if (order?.doseId === obstacle.itemId && event.agentId && order.courierId === event.agentId &&
            order.history.some((entry) => entry.status === "accepted" && entry.eventId === event.id)) {
          credit(event.agentId, event);
        }
      }
      if (!actionId || !executorId) continue;
      if (type === "action_applied") {
        applied.set(actionId, event);
        continue;
      }
      const action = applied.get(actionId);
      if (!action || action.executorId !== executorId || action.tick !== event.tick || action.taskId !== taskId ||
          event.effectIndex === undefined) continue;
      if (shared) {
        if (!taskId || taskId !== obstacle.competingTaskId || !obstacle.eventIds.includes(event.id)) continue;
        const took = (type === "item_collected" || type === "item_reserved") && payload.itemId === obstacle.itemId;
        const consumed = type === "task_completed" && payload.consumedItemId === obstacle.itemId;
        if (took || consumed) credit(executorId, event);
      } else if (type === "item_transferred" && taskId === obstacle.taskId && assistance.eventIds.includes(event.id) &&
          payload.itemId === assistance.reserveId && payload.recipientId === participants.playerId) {
        credit(executorId, event);
      }
    }
  }

  scan(history.events, obstacle.branchId, true);
  scan(helpEvents, outcomes.help.branchId, false);
  return { count: evidence.size, contributors: Array.from(evidence, ([agentId, evidence]) => ({ agentId, evidence })) };
}
