import type { AgentId, ItemId, TaskId, WorldEvent } from "../types.js";

export interface Situation {
  branchId: string;
  tick: number;
  taskId: TaskId;
  agentId: AgentId;
  itemId: ItemId;
  cause: "competition" | "resource_shifted";
  reason: string;
  eventIds: string[];
  competingTaskId?: TaskId;
  conflictId?: string;
  planId?: string;
  stepIndex?: number;
}

// Read the public log in execution order, including events within the same tick.
export function traceSituations(events: readonly WorldEvent[]): Situation[] {
  const situations: Situation[] = [];
  const pickups = new Map<string, WorldEvent>();
  const changes = new Map<string, WorldEvent>();
  const conflicts = new Map<string, WorldEvent>();
  const blocked = new Set<string>();
  const moved = new Map<string, Situation>();

  for (const event of events) {
    const { branchId, tick, type, taskId, agentId, payload } = event;
    const key = (id: string) => JSON.stringify([branchId, id]);
    if (type === "plan_built" && agentId) {
      if (payload.itemId) pickups.set(key(agentId), event);
      else pickups.delete(key(agentId));
      continue;
    }
    if (agentId && (type === "item_collected" || type === "action_failed" || type === "task_completed")) {
      pickups.delete(key(agentId));
    }
    if (taskId && ["task_unblocked", "task_completed", "task_expired"].includes(type)) {
      blocked.delete(key(taskId));
      moved.delete(key(taskId));
    }
    if (taskId && (type === "task_blocked" || type === "task_expired" || type === "task_completed")) {
      for (const [actor, plan] of pickups) {
        if (plan.branchId === branchId && plan.taskId === taskId) pickups.delete(actor);
      }
    }
    if (type === "conflict_detected" && typeof payload.key === "string") {
      conflicts.set(key(payload.key), event);
    } else if ((type === "conflict_resolved" || type === "conflict_failed") && typeof payload.key === "string") {
      conflicts.delete(key(payload.key));
    }

    const itemId = payload.itemId ?? payload.consumedItemId;
    if (typeof itemId !== "string") continue;
    const resource = key(itemId);
    if (type === "resource_shifted") {
      if (typeof payload.from !== "string" || typeof payload.to !== "string" || payload.from === payload.to) continue;
      changes.set(resource, event);
      // The goal may remain reachable even though its planned pickup is now impossible.
      for (const [actor, plan] of pickups) {
        if (plan.branchId !== branchId || plan.payload.itemId !== itemId || plan.payload.locationId !== payload.from ||
            !plan.taskId || !plan.agentId || blocked.has(key(plan.taskId))) continue;
        const situation: Situation = {
          branchId, tick, itemId, agentId: plan.agentId, taskId: plan.taskId, cause: "resource_shifted",
          reason: "pickup_moved", eventIds: [plan.id, event.id], planId: plan.planId,
          stepIndex: typeof plan.payload.stepIndex === "number" ? plan.payload.stepIndex : undefined,
        };
        moved.set(key(plan.taskId), situation);
        situations.push(situation);
        pickups.delete(actor);
      }
    } else if (type === "item_released" || type === "item_transferred") {
      changes.delete(resource);
    } else if (type === "item_collected" || type === "item_reserved" || type === "task_completed") {
      changes.set(resource, event);
    }

    if (!taskId || !agentId || blocked.has(key(taskId))) continue;
    const reason = type === "task_blocked" ? payload.reason : type === "action_failed" ? payload.obstacle : undefined;
    const change = changes.get(resource);
    if (!change || typeof reason !== "string") continue;
    if (change.type === "resource_shifted") {
      // The world checks access immediately after the scheduled move.
      if (change.tick !== tick) continue;
      if (reason !== "no_route_to_dose" && reason !== "pickup_restricted") continue;
      const prior = moved.get(key(taskId));
      if (prior?.eventIds.includes(change.id)) {
        prior.eventIds.push(event.id);
        prior.reason = reason;
      } else {
        situations.push({ branchId, tick, taskId, agentId, itemId, reason, cause: "resource_shifted",
          eventIds: [change.id, event.id] });
      }
    } else {
      if (!change.taskId || change.taskId === taskId || !change.agentId || change.agentId === agentId) continue;
      if (reason !== (change.type === "task_completed" ? "missing_dose" : "dose_unavailable")) continue;
      const conflict = conflicts.get(resource);
      const tasks = conflict?.payload.taskIds;
      const shared = Array.isArray(tasks) && tasks.includes(taskId) && tasks.includes(change.taskId);
      situations.push({ branchId, tick, taskId, agentId, itemId, reason, cause: "competition",
        competingTaskId: change.taskId, conflictId: shared ? conflict?.conflictId : undefined,
        eventIds: shared && conflict ? [conflict.id, change.id, event.id] : [change.id, event.id] });
    }
    blocked.add(key(taskId));
  }
  return situations;
}
