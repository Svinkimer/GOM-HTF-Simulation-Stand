import type { AgentId, SimAction, WorldSnapshot } from "../types.js";
import { canApplyAction, isMeal } from "../world.js";
import { moveStep, offerAction, orderAction, scriptedMealAction } from "./actions.js";
import { scriptedCivicAction } from "./civic-policy.js";
import { familyOf, type OrderRequest, type SettlementOrder } from "./orders.js";
import { productionAction } from "./production.js";
import { availableStock } from "./stock.js";

function offer(world: WorldSnapshot, actor: AgentId, request: OrderRequest): SimAction | undefined {
  const action = offerAction(world, actor, request);
  if (canApplyAction(action, world).ok) return action;
}

function deliver(world: WorldSnapshot, order: SettlementOrder): SimAction | undefined {
  const action = orderAction(world, order.executorId, order.id, "deliver");
  if (canApplyAction(action, world).ok) return action;
}

function supplierStep(world: WorldSnapshot, order: SettlementOrder): SimAction | undefined {
  const { executorId: actor, id, resource } = order;
  const place = world.agents[actor]!.locationId;
  if (availableStock(world, actor, resource, id)) {
    return place === "smithy" ? deliver(world, order) : moveStep(world, actor, id, "smithy");
  }
  const source = resource === "wood" ? "forest" : "mine";
  if (place !== source) return moveStep(world, actor, id, source);
  return productionAction(world, actor, resource === "wood" ? "chop_wood" : "mine_iron", id);
}

function smithStep(world: WorldSnapshot, order: SettlementOrder): SimAction | undefined {
  if (availableStock(world, "smithy", order.resource, order.id)) return deliver(world, order);
  for (const resource of ["iron", "wood"] as const) {
    if (availableStock(world, "smithy", resource)) continue;
    const request = offer(world, "smith", {
      kind: "supply", executorId: resource === "iron" ? "miner" : "woodcutter", resource, quantity: 1,
      deadlineTick: order.deadlineTick,
    });
    if (request) return request;
  }
  return productionAction(world, "smith", order.resource === "tools" ? "forge_tool" : "forge_weapon", order.id);
}

function executorStep(world: WorldSnapshot, actor: AgentId, orders: SettlementOrder[]): SimAction | undefined {
  const accepted = orders.filter((o) => o.status === "accepted");
  for (const order of accepted) {
    if (order.kind === "supply") return supplierStep(world, order);
    if (order.kind === "forge") return smithStep(world, order);
    if (order.kind === "neighbor" && world.agents[actor]!.locationId !== order.locationId) {
      return moveStep(world, actor, order.id, order.locationId);
    }
    const action = deliver(world, order);
    if (action) return action;
  }
  for (const order of orders) {
    if (order.status !== "offered") continue;
    const action = orderAction(world, actor, order.id, "accept");
    const surplus = order.kind !== "neighbor" || availableStock(world, order.from, order.resource) > order.quantity;
    if (surplus && canApplyAction(action, world).ok) return action;
    return orderAction(world, actor, order.id, "refuse");
  }
}

function householdRequest(world: WorldSnapshot, actor: AgentId, family: string, hungry: boolean) {
  const state = world.settlement!;
  const stock = availableStock.bind(null, world, family);
  const deadlineTick = world.tick + 12;
  if (hungry && !stock("food") && !stock("grain") && state.nextHarvestTick[family]! > world.tick + 1) {
    for (const resource of ["food", "grain"] as const) {
      if (!availableStock(world, "merchant", resource)) continue;
      const request = offer(world, actor, { kind: "buy", executorId: "merchant", resource, quantity: 1, deadlineTick });
      if (request) return request;
    }
    for (const [id, neighbor] of Object.entries(state.households)) {
      if (id === family || availableStock(world, id, "grain") < 2) continue;
      for (const executorId of neighbor.adults) {
        const request = offer(world, actor, { kind: "neighbor", executorId, resource: "grain", quantity: 1, deadlineTick });
        if (request) return request;
      }
    }
  }
  if (!stock("tools") && !state.toolUsesLeft[family] && stock("money") >= 3) {
    const request = offer(world, actor, { kind: "forge", executorId: "smith", resource: "tools", quantity: 1, deadlineTick });
    if (request) return request;
  }
  if (stock("grain") > 2 && state.marketDayTick === world.tick) {
    return offer(world, actor, { kind: "sell", executorId: "merchant", resource: "grain",
      quantity: 1, deadlineTick: state.nextMarketTick! + 3 });
  }
}

// Each participant chooses one step on its own turn. An accepted offer does not move stock.
export function scriptedSettlementAction(world: WorldSnapshot, actor: AgentId): SimAction | undefined {
  const state = world.settlement!;
  const agent = world.agents[actor]!;
  const civic = scriptedCivicAction(world, actor);
  if (civic || agent.occupation) return civic;
  const orders = agent.activeTasks.map((id) => state.orders[id]).filter((o) => o && o.deadlineTick >= world.tick)
    .sort((a, b) => a.deadlineTick - b.deadlineTick);
  const step = executorStep(world, actor, orders.filter((o) => o.executorId === actor));
  if (step) return canApplyAction(step, world).ok ? step : undefined;
  const family = familyOf(world, actor);
  if (!family) return;
  const home = state.households[family]!.home;
  const pending = orders.filter((o) => o.issuerId === actor);
  for (const order of pending) {
    if (order.status !== "accepted" || order.kind === "neighbor") continue;
    if (order.kind === "forge" && !availableStock(world, "smithy", order.resource, order.id)) continue;
    if (order.kind === "sell" && state.nextMarketTick !== undefined &&
        state.nextMarketTick - world.tick > 3 && agent.locationId === home) continue;
    return moveStep(world, actor, order.id, order.locationId);
  }
  if (agent.locationId !== home && agent.locationId !== "field") {
    const trip = Object.values(state.orders).reverse().find((o) => o.issuerId === actor || o.executorId === actor);
    if (trip) return moveStep(world, actor, trip.id, home);
  }
  const meals = agent.activeTasks.map((id) => world.tasks[id]).filter((task) => task && isMeal(task))
    .sort((a, b) => b.priority - a.priority);
  for (const task of meals) {
    const action = scriptedMealAction(world, actor, task);
    if (action) return action;
  }
  if (agent.locationId === home && !pending.length) return householdRequest(world, actor, family, meals.length > 0);
}
