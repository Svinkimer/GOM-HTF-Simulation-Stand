import { makeEvent } from "./events.js";
import type { Agent, AgentId, ItemId, LocationId, OrganizationId, SimTask, SkillTag, TaskId, WorldEvent, WorldState } from "./types.js";

export interface DeliveryRequest {
  id: TaskId;
  guildId: OrganizationId;
  issuerId: AgentId;
  destinationId: LocationId;
  doseId: ItemId;
  deadlineTick: number;
  requiredSkill: SkillTag;
  minimumTrust: number;
  priority: number;
}

type OrderStatus = "unassigned" | "offered" | "accepted" | "fulfilled" | "expired";

export interface GuildOrder extends DeliveryRequest {
  courierId?: AgentId;
  candidates: { agentId: AgentId; member: boolean; skilled: boolean; trust: number }[];
  status: OrderStatus;
  history: { status: OrderStatus; tick: number; eventId: string }[];
}

function isMember(agent: Agent, guildId: OrganizationId): boolean {
  return agent.organizationMemberships.some((entry) => entry.organizationId === guildId);
}

function record(order: GuildOrder, status: OrderStatus, event: WorldEvent): void {
  order.status = status;
  order.history.push({ status, tick: event.tick, eventId: event.id });
}

export function offerGuildDelivery(world: WorldState, request: DeliveryRequest): GuildOrder {
  const { id, guildId, issuerId, destinationId, doseId, deadlineTick, requiredSkill, minimumTrust } = request;
  const guild = world.organizations[guildId];
  const issuer = world.agents[issuerId];
  if (!guild || !issuer || !guild.memberIds.includes(issuerId) || !isMember(issuer, guildId)) {
    throw new Error("Issuer must represent the guild");
  }
  if (world.guildOrders[id] || world.tasks[id]) throw new Error(`Duplicate order: ${id}`);
  if (!world.locations[destinationId] || !world.items[doseId]?.singleUse || deadlineTick < world.tick) {
    throw new Error("Invalid delivery destination, dose or deadline");
  }

  // Sort IDs first so equal trust never depends on agent creation order.
  const candidates = Object.keys(world.agents).sort().filter((key) => key !== issuerId).map((agentId) => {
    const agent = world.agents[agentId]!;
    return {
      agentId,
      member: guild.memberIds.includes(agentId) && isMember(agent, guildId),
      skilled: agent.skills.includes(requiredSkill),
      trust: issuer.relations[agentId]?.trust ?? 0,
    };
  });
  const courier = candidates.filter((c) => c.member && c.skilled && c.trust >= minimumTrust)
    .sort((a, b) => b.trust - a.trust)[0];
  const status = courier ? "offered" : "unassigned";
  const order: GuildOrder = { ...request, candidates, courierId: courier?.agentId, status, history: [] };
  world.guildOrders[id] = order;
  const event = makeEvent(world, `guild_order_${status}`, id, issuerId, undefined, id, {
    guildId, courierId: order.courierId, destinationId, doseId, deadlineTick, requiredSkill, minimumTrust,
  });
  record(order, status, event);
  world.events.push(event);
  return order;
}

export function acceptGuildDelivery(world: WorldState, id: TaskId, agentId: AgentId): SimTask {
  const order = world.guildOrders[id];
  if (!order || order.status !== "offered" || order.courierId !== agentId || world.tick > order.deadlineTick || world.tasks[id]) {
    throw new Error(`Cannot accept guild order ${id} as ${agentId}`);
  }
  const task: SimTask = {
    id, kind: "task", name: "Deliver medicine for the guild", tags: ["guild"], pluginData: {},
    taskKind: "assignment", taskType: "deliver_item", ownerId: order.guildId, issuerId: order.issuerId,
    assignedAgentIds: [agentId], targetLocationId: order.destinationId, targetEntityIds: [order.doseId],
    requiredDoseId: order.doseId, deadlineTick: order.deadlineTick, priority: order.priority,
    goal: { kind: "taskStatus", taskId: id, status: "completed" },
    effects: [{ kind: "completeTask", taskId: id }], dependencies: [], preconditions: [],
    status: "open", semanticTags: ["medicine", "guild"],
  };
  world.tasks[id] = task;
  world.agents[agentId]!.activeTasks.push(id);
  world.locations[order.destinationId]!.tasks.push(id);
  const event = makeEvent(world, "guild_order_accepted", id, agentId, undefined, id);
  record(order, "accepted", event);
  world.events.push(event);
  return task;
}

export function confirmGuildDelivery(world: WorldState, event: WorldEvent): void {
  const order = event.taskId && world.guildOrders[event.taskId];
  if (!order || order.status !== "accepted" || event.type !== "task_completed") return;
  const request = world.playerRequest;
  const delivered = event.agentId === order.courierId && event.payload.consumedItemId === order.doseId;
  const assisted = request?.taskId === order.id && event.agentId === request.playerId &&
    event.payload.consumedItemId === request.reserveId;
  if (event.agentId && (delivered || assisted) &&
      world.agents[event.agentId]?.locationId === order.destinationId && event.tick <= order.deadlineTick) {
    record(order, "fulfilled", event);
  }
}

export function expireGuildOrders(world: WorldState, events: WorldEvent[]): void {
  for (const order of Object.values(world.guildOrders)) {
    if (order.deadlineTick > world.tick || order.status === "fulfilled" || order.status === "expired") continue;
    const event = events.find((e) => e.taskId === order.id && e.type === "task_expired");
    if (event) {
      record(order, "expired", event);
    } else {
      const expired = makeEvent(world, "guild_order_expired", order.id, undefined, undefined, order.id);
      record(order, "expired", expired);
      events.push(expired);
    }
  }
}
