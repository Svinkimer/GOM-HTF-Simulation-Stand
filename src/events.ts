import type { AgentId, TaskId, WorldEvent, WorldState } from "./types.js";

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
