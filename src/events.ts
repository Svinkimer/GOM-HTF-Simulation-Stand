import type { AgentId, Resource, TaskId, WorldEvent, WorldState } from "./types.js";

export interface StockChange {
  ownerId: string;
  resource: Resource;
  before: number;
  spent: number;
  received: number;
  after: number;
}

// Only a debit across the requested threshold explains a physical shortage.
export function depleted(event: WorldEvent, ownerId: string, resource: Resource, required: number): boolean {
  return event.type === "stock_changed" && Array.isArray(event.payload.changes) &&
    event.payload.changes.some((change: StockChange) => change.ownerId === ownerId && change.resource === resource &&
      change.spent > 0 && change.before >= required && change.after < required);
}

export function makeEvent(
  world: WorldState,
  type: string,
  message: string,
  agentId?: AgentId,
  actionId?: string,
  taskId?: TaskId,
  payload: Record<string, unknown> = {},
): WorldEvent {
  return {
    branchId: world.branchId,
    id: `event-${world.tick}-${++world.counters.eventsCreated}`,
    tick: world.tick,
    type,
    message,
    agentId,
    actionId,
    taskId,
    payload,
  };
}
