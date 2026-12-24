import { makeEvent } from "../events.js";
import { stockResources, type AgentId, type Resource, type Stock, type StockOperation,
  type TaskId, type WorldSnapshot, type WorldState } from "../types.js";

export function validateStocks(stocks: Record<string, Stock>): void {
  const owners = Object.values(stocks);
  if (new Set(owners).size !== owners.length) throw new Error("Shared stock between owners");
  for (const [ownerId, stock] of Object.entries(stocks)) {
    for (const [resource, value] of Object.entries(stock)) {
      if (!stockResources.includes(resource as Resource) || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Invalid stock: ${ownerId}/${resource}`);
      }
    }
  }
}

interface Change {
  ownerId: string;
  resource: Resource;
  before: number;
  spent: number;
  received: number;
  after: number;
}

// Reservations are derived, not a second balance. A terminal transition releases them once.
export function availableStock(world: WorldSnapshot, ownerId: string, resource: Resource, settling?: TaskId): number {
  const state = world.settlement!;
  let amount = state.stocks[ownerId]?.[resource] ?? 0;
  for (const order of Object.values(state.orders)) {
    if (order.id === settling || (order.status !== "offered" && order.status !== "accepted")) continue;
    if (order.payer === ownerId && resource === "money" && (order.status === "accepted" || order.kind !== "sell")) {
      amount -= order.payment;
    }
    if (order.status === "accepted" && order.from === ownerId && resource === order.resource) amount -= order.quantity;
  }
  if (ownerId === "warehouse") {
    for (const entry of Object.values(state.civic)) {
      if (entry.id === settling || world.tasks[entry.id]?.status !== "open") continue;
      if (resource === "weapons" && entry.kind === "defense" && entry.phase === "authorized") amount--;
      if (resource === "wood" && entry.kind === "transport" && entry.phase === "collect") amount--;
      if (resource === "medicine" && entry.kind === "illness" && entry.phase === "accepted" &&
          !state.stocks.healer!.medicine) amount--;
    }
  }
  return Math.max(0, amount);
}

// Credits cannot fund a withdrawal in the same operation.
export function prepareStock(world: WorldSnapshot, actor: AgentId, operation: StockOperation,
                             settling?: TaskId): Change[] | string {
  const state = world.settlement;
  if (!state || !Object.hasOwn(world.agents, actor)) return "unknown_executor";
  if (!operation.operationId || !operation.movements.length) return "empty_operation";
  if (state.appliedOperations.includes(operation.operationId)) return "duplicate_operation";
  const stocks = Object.values(state.stocks);
  if (new Set(stocks).size !== stocks.length) return "shared_stock";
  const changes: Change[] = [];
  for (const movement of operation.movements) {
    const { resource, quantity } = movement;
    if (!stockResources.includes(resource)) return "unknown_resource";
    if (!Number.isSafeInteger(quantity) || quantity <= 0) return "invalid_quantity";
    if (!["transfer", "consume", "produce"].includes(movement.kind)) return "invalid_movement";
    if (movement.kind === "transfer" && movement.from === movement.to) return "same_owner";
    const owners = movement.kind === "transfer" ? [movement.from, movement.to]
      : movement.kind === "consume" ? [movement.from] : [movement.to];
    for (const ownerId of owners) {
      if (!Object.hasOwn(state.stocks, ownerId)) return "unknown_stock";
      let change = changes.find((entry) => entry.ownerId === ownerId && entry.resource === resource);
      if (!change) {
        const before = state.stocks[ownerId]![resource] ?? 0;
        change = { ownerId, resource, before, spent: 0, received: 0, after: before };
        changes.push(change);
      }
      if (movement.kind !== "produce" && ownerId === movement.from) change.spent += quantity;
      else change.received += quantity;
    }
  }
  for (const change of changes) {
    if (change.spent > change.before) return "insufficient_stock";
    if (change.spent > availableStock(world, change.ownerId, change.resource, settling)) return "reserved_stock";
    change.after = change.before - change.spent + change.received;
    if (!Number.isSafeInteger(change.after)) return "stock_overflow";
  }
  return changes;
}

export function applyStock(world: WorldState, actor: AgentId, operation: StockOperation,
                           actionId?: string, taskId?: TaskId, settling?: TaskId) {
  const changes = prepareStock(world, actor, operation, settling);
  if (typeof changes === "string") return null;
  const state = world.settlement!;
  for (const { ownerId, resource, after } of changes) state.stocks[ownerId]![resource] = after;
  state.appliedOperations.push(operation.operationId);
  const event = makeEvent(world, "stock_changed", operation.operationId, actor, actionId, taskId,
    { operationId: operation.operationId, changes });
  return { ...event, executorId: actor };
}
