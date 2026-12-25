import { makeEvent } from "../events.js";
import type { AgentId, LocationId, Resource, SimTask, StockMovement, StockOperation, TaskId, WorldEvent,
  WorldSnapshot, WorldState } from "../types.js";
import { applyStock, availableStock, prepareStock } from "./stock.js";

export const weaponPrice = 4;
export const foodPrices = { food: 2, grain: 1 } as const;

export interface OrderRequest {
  kind: "buy" | "sell" | "neighbor" | "supply" | "forge";
  executorId: AgentId;
  resource: Resource;
  quantity: number;
  deadlineTick: number;
  defenseId?: TaskId;
  originTaskId?: TaskId;
}

export type OrderEffect =
  | { kind: "order"; step: "offer"; request: OrderRequest }
  | { kind: "order"; step: "accept" | "refuse" | "deliver"; orderId: TaskId };

type Status = "offered" | "accepted" | "refused" | "fulfilled" | "expired";

export interface SettlementOrder extends OrderRequest {
  id: TaskId;
  issuerId: AgentId;
  from: string;
  to: string;
  payer: string;
  recipientId: AgentId;
  payment: number;
  locationId: LocationId;
  status: Status;
  history: { status: Status; tick: number; eventId: string }[];
  closedConditions?: string;
}

export function familyOf(world: WorldSnapshot, actor: AgentId): string | undefined {
  if (!world.agents[actor]?.roles.some((role) => role.id === "parent")) return;
  return Object.keys(world.settlement!.households).find((id) => world.settlement!.households[id]!.adults.includes(actor));
}

export function orderId(world: WorldSnapshot, issuerId: AgentId, request: OrderRequest): TaskId {
  return `order-${world.tick}-${issuerId}-${request.executorId}-${request.kind}-${request.resource}`;
}

// Neither the payer nor the destination can be chosen by an action's caller.
function terms(world: WorldSnapshot, issuerId: AgentId, request: OrderRequest) {
  const { kind, executorId, resource, quantity, deadlineTick } = request;
  const state = world.settlement!;
  const issuer = world.agents[issuerId], executor = world.agents[executorId];
  if (!issuer || !executor || issuerId === executorId) return "wrong_participant";
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(deadlineTick)
      || deadlineTick < world.tick) return "invalid_order";
  const family = familyOf(world, issuerId);
  const role = (actor: AgentId, name: string) => world.agents[actor]!.roles.some((r) => r.id === name);
  const food = resource === "grain" || resource === "food";
  let from: string, to: string, locationId: LocationId, payment = 0;
  if (request.defenseId && issuerId !== "ruler") return "wrong_participant";
  if (family && (kind === "buy" || kind === "sell") && food && executorId === "merchant" && role(executorId, "merchant")) {
    [from, to] = kind === "buy" ? ["merchant", family] : [family, "merchant"];
    locationId = "market";
    payment = quantity * (kind === "sell" ? 1 : foodPrices[resource]);
  } else if (family && kind === "neighbor" && food) {
    const neighbor = familyOf(world, executorId);
    if (!neighbor || neighbor === family) return "wrong_participant";
    from = neighbor;
    to = family;
    locationId = state.households[family]!.home;
  } else if (kind === "forge" && issuerId === "ruler" && role(issuerId, "ruler") && executorId === "smith"
      && role(executorId, "smith") && resource === "weapons" && quantity === 1 && request.defenseId) {
    from = "smithy";
    to = "soldier";
    locationId = "smithy";
    payment = weaponPrice;
  } else if (family && kind === "forge" && executorId === "smith" && role(executorId, "smith")
      && (resource === "tools" || resource === "weapons") && quantity === 1) {
    from = "smithy";
    to = family;
    locationId = "smithy";
    payment = resource === "tools" ? 3 : weaponPrice;
  } else if (kind === "supply" && issuerId === "smith" && role(issuerId, "smith") && quantity === 1 &&
      ((resource === "wood" && executorId === "woodcutter" && role(executorId, "woodcutter")) ||
       (resource === "iron" && executorId === "miner" && role(executorId, "miner")))) {
    from = executorId;
    to = "smithy";
    locationId = "smithy";
  } else return "wrong_participant";
  if (!Number.isSafeInteger(payment)) return "invalid_order";
  const payer = request.defenseId ? "treasury" : to;
  const recipientId = request.defenseId ? "soldier" : issuerId;
  return { kind, issuerId, executorId, resource, quantity, deadlineTick, from, to, locationId, payment, payer,
    recipientId, defenseId: request.defenseId, originTaskId: request.originTaskId };
}

function conditions(world: WorldSnapshot, order: SettlementOrder): string {
  const { from, to, resource } = order;
  // A rival's refusal can make the same physical stock available again.
  return JSON.stringify([availableStock(world, from, resource), availableStock(world, to, resource),
    availableStock(world, order.payer, "money")]);
}

export function refusalStillApplies(world: WorldSnapshot, order: SettlementOrder): boolean {
  return order.status === "refused" && order.closedConditions === conditions(world, order);
}

function exchange(order: SettlementOrder): StockOperation {
  const { from, to, resource, quantity, payment } = order;
  const movements: StockMovement[] = [{ kind: "transfer", from, to, resource, quantity }];
  if (payment) movements.push({ kind: "transfer", from: order.payer, to: from, resource: "money", quantity: payment });
  return { kind: "stockOperation", operationId: order.id, movements };
}

// Preview and execution use the same checks, including the other party's current position.
function resolve(world: WorldSnapshot, actor: AgentId, effect: OrderEffect, taskId?: TaskId): SettlementOrder | string {
  const state = world.settlement;
  if (!state || world.rules !== "settlement") return "not_settlement";
  if (effect.step === "offer") {
    const data = terms(world, actor, effect.request);
    if (typeof data === "string") return data;
    const id = orderId(world, actor, effect.request);
    if (taskId !== id || world.tasks[id] || state.orders[id]) return "duplicate_order";
    const { from, to, resource, payment, quantity, locationId, kind } = data;
    if (data.originTaskId) {
      const origin = world.tasks[data.originTaskId];
      const meal = (kind === "buy" || kind === "neighbor") && origin?.ownerId === to &&
        (origin.taskType === "eat" || origin.taskType === "feed_dependent");
      const supply = kind === "supply" && state.orders[data.originTaskId]?.kind === "forge";
      if (origin?.status !== "open" || !origin.assignedAgentIds.includes(actor) || (!meal && !supply)) {
        return "invalid_order_origin";
      }
    }
    const home = state.households[familyOf(world, actor) ?? ""]?.home;
    const place = world.agents[actor]!.locationId;
    if (data.defenseId) {
      const defense = state.civic[data.defenseId];
      if (defense?.kind !== "defense" || defense.phase !== "reported" || world.tasks[defense.id]?.status !== "open"
          || data.deadlineTick > world.tasks[defense.id]!.deadlineTick!) return "no_authorization";
      if (place !== "townHall") return "wrong_location";
    } else if (place !== locationId && place !== home) return "wrong_location";
    for (const prior of Object.values(state.orders).reverse()) {
      if (prior.from !== from || prior.to !== to || prior.resource !== resource) continue;
      if (prior.status === "offered" || prior.status === "accepted") return "duplicate_order";
      if (prior.executorId === data.executorId) {
        if (prior.closedConditions === conditions(world, prior)) return "unchanged_order";
        break;
      }
    }
    if (kind !== "sell" && availableStock(world, data.payer, "money") < payment) return "insufficient_payment";
    if (kind === "sell" && availableStock(world, from, resource) < quantity) return "insufficient_stock";
    return { ...data, id, status: "offered", history: [] };
  }
  const order = state.orders[effect.orderId];
  if (!order || taskId !== order.id || world.tasks[taskId]?.status !== "open") return "inactive_order";
  if (actor !== order.executorId) return "wrong_executor";
  if (typeof terms(world, order.issuerId, order) === "string") return "invalid_order";
  const { status, from, to, resource, quantity, payment, kind, locationId } = order;
  if (effect.step === "refuse" && (status === "offered" || status === "accepted")) return order;
  if (effect.step === "accept" && status === "offered") {
    if (availableStock(world, order.payer, "money", order.id) < payment) return "insufficient_payment";
    // A supplier or smith may promise output that still has to be produced.
    if (availableStock(world, from, resource, order.id) < quantity) {
      if (kind !== "forge" && kind !== "supply") return "insufficient_stock";
      if (Object.values(state.orders).some((o) => o.status === "accepted" && o.from === from && o.resource === resource)) {
        return "output_promised";
      }
    }
    return order;
  }
  if (effect.step !== "deliver" || status !== "accepted") return "invalid_transition";
  if (world.agents[actor]!.locationId !== locationId || world.agents[order.recipientId]!.locationId !== locationId) {
    return "wrong_location";
  }
  if (kind === "sell" && state.marketDayTick !== world.tick) return "not_market_day";
  const changes = prepareStock(world, actor, exchange(order), order.id);
  return typeof changes === "string" ? changes : order;
}

export function orderError(world: WorldSnapshot, actor: AgentId, effect: OrderEffect, taskId?: TaskId): string | undefined {
  const result = resolve(world, actor, effect, taskId);
  if (typeof result === "string") return result;
}

export function orderTask(order: SettlementOrder): SimTask {
  const participants = [...new Set([order.executorId, order.issuerId, order.recipientId])];
  return {
    id: order.id, kind: "task", taskKind: "assignment", taskType: order.kind, name: order.id,
    tags: [], pluginData: {}, issuerId: order.issuerId, ownerId: order.to, assignedAgentIds: participants,
    targetLocationId: order.locationId, targetEntityIds: participants.slice(),
    deadlineTick: order.deadlineTick, priority: 6, status: "open", dependencies: [], preconditions: [],
    goal: { kind: "taskStatus", taskId: order.id, status: "completed" },
    effects: [{ kind: "order", step: "deliver", orderId: order.id }], semanticTags: ["order", order.resource],
  };
}

function record(world: WorldState, order: SettlementOrder, status: Status, event: WorldEvent): WorldEvent {
  order.status = status;
  const defense = order.defenseId && world.settlement!.civic[order.defenseId];
  if (defense && defense.kind === "defense") {
    defense.orderId = order.id;
    if (status === "offered") defense.phase = "commissioned";
    if (status === "fulfilled") defense.phase = "equipped";
    if (status === "refused" || status === "expired") defense.phase = "reported";
  }
  order.history.push({ status, tick: world.tick, eventId: event.id });
  if (status === "refused" || status === "expired") order.closedConditions = conditions(world, order);
  const { id, kind, issuerId, executorId, resource, quantity, payment, locationId, deadlineTick, from, to } = order;
  Object.assign(event.payload, { orderId: id, status, kind, issuerId, executorId, resource, quantity,
    payment, locationId, deadlineTick, from, to, payer: order.payer, recipientId: order.recipientId,
    defenseId: order.defenseId, originTaskId: order.originTaskId });
  return event;
}

export function applyOrder(world: WorldState, actor: AgentId, effect: OrderEffect, actionId?: string, taskId?: TaskId) {
  const order = resolve(world, actor, effect, taskId);
  if (typeof order === "string") return null;
  if (effect.step === "deliver") {
    const event = applyStock(world, actor, exchange(order), actionId, order.id, order.id);
    return event && record(world, order, "fulfilled", event);
  }
  if (effect.step === "offer") world.settlement!.orders[order.id] = order;
  const status = effect.step === "offer" ? "offered" : effect.step === "accept" ? "accepted" : "refused";
  return record(world, order, status, makeEvent(world, `order_${status}`, order.id, actor, actionId, order.id));
}

export function expireOrder(world: WorldState, event: WorldEvent): void {
  const order = event.taskId && world.settlement?.orders[event.taskId];
  if (order && (order.status === "offered" || order.status === "accepted")) record(world, order, "expired", event);
}
