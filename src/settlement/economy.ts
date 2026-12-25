import type { AgentId, SimTask, WorldSnapshot } from "../types.js";
import { isMeal, taskIsActive } from "../world.js";
import { offerMethod, type LocalMethod, type SettlementStep } from "./actions.js";
import { familyOf, type SettlementOrder } from "./orders.js";
import { availableStock } from "./stock.js";

function* executorMethods(world: WorldSnapshot, order: SettlementOrder): Generator<LocalMethod> {
  const { id: taskId, executorId: actor, resource, quantity, locationId, recipientId } = order;
  if (order.status === "offered") {
    for (const step of ["accept", "refuse"] as const) {
      yield { taskId, name: step, steps: [{ kind: "order", step, orderId: taskId }] };
    }
    return;
  }
  if (order.status !== "accepted") return;
  const steps: SettlementStep[] = [];
  if (availableStock(world, order.from, resource, taskId) < quantity) {
    if (order.kind === "supply") {
      const wood = resource === "wood";
      steps.push({ kind: "travel", to: wood ? "forest" : "mine" },
        { kind: "production", recipe: wood ? "chop_wood" : "mine_iron" });
    } else if (order.kind === "forge") {
      const missing = (["iron", "wood"] as const).filter((input) => !availableStock(world, "smithy", input));
      for (const input of missing) {
        yield offerMethod(world, actor, {
          kind: "supply", executorId: input === "iron" ? "miner" : "woodcutter",
          resource: input, quantity: 1, deadlineTick: order.deadlineTick, originTaskId: order.id,
        });
      }
      if (missing.length) return;
      steps.push({ kind: "production", recipe: resource === "tools" ? "forge_tool" : "forge_weapon" });
    } else return;
  }
  steps.push({ kind: "travel", to: locationId });
  // A meeting can be arranged, but neither a future arrival nor a market day can be assumed.
  const present = world.agents[recipientId]!.locationId === locationId;
  const market = order.kind !== "sell" ||
    (world.settlement!.marketDayTick === world.tick && world.agents[actor]!.locationId === locationId);
  if (present && market) steps.push({ kind: "order", step: "deliver", orderId: taskId });
  yield { taskId, name: steps.some((s) => s.kind === "production") ? "produce" : "deliver",
    steps, waitFor: present && market ? undefined : recipientId };
}

function* mealMethods(world: WorldSnapshot, actor: AgentId, task: SimTask): Generator<LocalMethod> {
  const state = world.settlement!;
  const family = task.ownerId!;
  const { home, adults } = state.households[family]!;
  const food = availableStock(world, family, "food"), grain = availableStock(world, family, "grain");
  const place = world.agents[actor]!.locationId;
  const back: SettlementStep = { kind: "travel", to: home };
  const serve: SettlementStep = { kind: "meal" };
  const cook: SettlementStep = { kind: "production", recipe: "cook" };
  if (food) yield { taskId: task.id, name: "serve_meal", steps: [back, serve] };
  if (grain) yield { taskId: task.id, name: "cook_meal", steps: [back, cook, serve] };
  if (food || grain) return;
  const ready = state.nextHarvestTick[family]!;
  if (place === "field" ? world.tick >= ready : world.tick + 1 >= ready &&
      !adults.some((id) => world.agents[id]!.locationId === "field" && !world.agents[id]!.occupation)) {
    yield { taskId: task.id, name: "harvest_meal", steps: [
      { kind: "travel", to: "field" }, { kind: "production", recipe: "harvest" }, back, cook, serve,
    ] };
  } else if (place === "field") {
    yield { taskId: task.id, name: "return_home", steps: [back] };
  }
}

function* householdOffers(world: WorldSnapshot, actor: AgentId, family: string, originTaskId?: string): Generator<LocalMethod> {
  const state = world.settlement!;
  const stock = availableStock.bind(null, world, family);
  const deadlineTick = world.tick + 12;
  if (originTaskId && !stock("food") && !stock("grain") && state.nextHarvestTick[family]! > world.tick + 1) {
    for (const resource of ["food", "grain"] as const) {
      if (availableStock(world, "merchant", resource)) {
        yield offerMethod(world, actor, { kind: "buy", executorId: "merchant", resource, quantity: 1, deadlineTick, originTaskId });
      }
    }
    for (const [id, neighbor] of Object.entries(state.households)) {
      if (id === family || availableStock(world, id, "grain") < 2) continue;
      for (const executorId of neighbor.adults) {
        yield offerMethod(world, actor, { kind: "neighbor", executorId, resource: "grain", quantity: 1, deadlineTick, originTaskId });
      }
    }
  }
  if (!stock("tools") && !state.toolUsesLeft[family]) {
    yield offerMethod(world, actor, { kind: "forge", executorId: "smith", resource: "tools", quantity: 1, deadlineTick });
  }
  if (stock("grain") > 2 && state.marketDayTick === world.tick) {
    yield offerMethod(world, actor, { kind: "sell", executorId: "merchant", resource: "grain",
      quantity: 1, deadlineTick: state.nextMarketTick! + 3 });
  }
}

export function* economicMethods(world: WorldSnapshot, actor: AgentId): Generator<LocalMethod> {
  const state = world.settlement!;
  const agent = world.agents[actor]!;
  if (agent.occupation) return;
  const orders = agent.activeTasks.map((id) => state.orders[id]).filter((o) => o && o.deadlineTick >= world.tick);
  for (const order of orders) {
    if (order.executorId === actor) yield* executorMethods(world, order);
  }
  const family = familyOf(world, actor);
  if (!family) return;
  const home = state.households[family]!.home;
  const pending = orders.filter((o) => o.issuerId === actor);
  for (const order of pending) {
    if (order.status !== "accepted" || order.kind === "neighbor") continue;
    if (order.kind === "forge" && !availableStock(world, "smithy", order.resource, order.id)) continue;
    if (order.kind === "sell" && state.nextMarketTick !== undefined &&
        state.nextMarketTick - world.tick > 3 && agent.locationId === home) continue;
    yield { taskId: order.id, name: "meet_partner", waitFor: order.executorId,
      steps: [{ kind: "travel", to: order.locationId }] };
  }
  if (agent.locationId !== home && agent.locationId !== "field") {
    const trip = Object.values(state.orders).reverse().find((o) => o.issuerId === actor || o.executorId === actor);
    if (trip && world.tasks[trip.id]?.status !== "open") {
      yield { taskId: trip.id, name: "return_home", steps: [{ kind: "travel", to: home }] };
    }
  }
  const meals = agent.activeTasks.map((id) => world.tasks[id]).filter((task) => task && isMeal(task) && taskIsActive(task, world, actor));
  for (const task of meals) yield* mealMethods(world, actor, task);
  if (agent.locationId === home && !pending.length) yield* householdOffers(world, actor, family, meals[0]?.id);
}
