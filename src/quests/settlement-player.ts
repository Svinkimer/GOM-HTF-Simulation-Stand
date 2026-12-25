import { makeEvent } from "../events.js";
import type { SettlementConfig } from "../scenarios/settlement.js";
import { civicAction, moveStep } from "../settlement/actions.js";
import { foodPrices } from "../settlement/orders.js";
import { applyStock, availableStock } from "../settlement/stock.js";
import type { Resource, StockMovement, WorldEvent, WorldState } from "../types.js";
import { applyAction, isMeal } from "../world.js";
import type { SettlementObstacle } from "./obstacles.js";
import { createPlayer } from "./player.js";

type Aid =
  | { kind: "market" | "reserve" | "stock"; resource: Resource; quantity: number; ownerId: string; destination: string }
  | { kind: "takeover"; tripId: string; worker: string };

export interface SettlementIntervention {
  obstacleId: string;
  taskId: string;
  deadlineTick: number;
  status: "refused" | "active" | "failed" | "delivered" | "no_longer_needed";
  reason?: string;
  aid?: Aid;
  turns: number;
  lastTick?: number;
  eventIds: string[];
  permitId?: string;
  acquired?: boolean;
}

const player = "player";

// The same policy runs for every architecture. It sees only the decision
// snapshot, not the calendar, the refusal branch or the eventual outcome.
export function chooseAid(world: WorldState, obstacle: SettlementObstacle): Aid | undefined {
  const state = world.settlement!;
  const { taskId, ownerId, resource, sourceTaskId } = obstacle;
  const task = world.tasks[taskId]!;
  if (resource === "labor") {
    const trip = state.civic[sourceTaskId ?? ""];
    if (trip?.kind === "transport" && trip.worker === ownerId &&
        (trip.phase === "collect" || trip.phase === "carrying")) {
      return { kind: "takeover", tripId: trip.id, worker: trip.worker };
    }
    return;
  }
  const quantity = obstacle.quantity - availableStock(world, ownerId, resource, taskId);
  if (quantity <= 0) return;
  const destination = state.households[ownerId]?.home ?? (ownerId === "treasury" ? "townHall"
    : ownerId === "smithy" ? "smithy" : ownerId === "healer" ? world.agents.healer!.locationId : undefined);
  if (!destination) return;
  const delivery = { resource, quantity, ownerId, destination };
  if (availableStock(world, player, resource) >= quantity) return { kind: "stock", ...delivery };
  if ((resource === "food" || resource === "grain") && isMeal(task) && availableStock(world, "merchant", resource) >= quantity &&
      availableStock(world, player, "money") >= foodPrices[resource] * quantity) return { kind: "market", ...delivery };
  if ((resource === "wood" || resource === "medicine") && availableStock(world, "warehouse", resource) >= quantity) {
    return { kind: "reserve", ...delivery };
  }
}

export function startSettlementIntervention(world: WorldState, obstacle: SettlementObstacle,
                                            decision: "help" | "refuse"): SettlementIntervention {
  const { taskId, id: obstacleId } = obstacle;
  const result: SettlementIntervention = { taskId, obstacleId, deadlineTick: obstacle.deadlineTick,
    status: "refused", turns: 0, eventIds: [] };
  if (decision === "refuse") return result;
  const aid = chooseAid(world, obstacle);
  if (!aid) return { ...result, status: "failed", reason: "no_available_aid" };
  world.agents[player] = createPlayer("market");
  world.locations.market!.agents.push(player);
  const accepted = makeEvent(world, "player_request_accepted", aid.kind, player, undefined, taskId,
    { obstacleId, eventIds: obstacle.eventIds, requesterId: obstacle.agentId, aid });
  world.events.push(accepted);
  return { ...result, aid, status: "active", eventIds: [accepted.id] };
}

function transfer(world: WorldState, intervention: SettlementIntervention, step: string, movements: StockMovement[]) {
  const { taskId, obstacleId } = intervention;
  const operationId = `player-${obstacleId}-${step}`;
  const event = applyStock(world, player, { kind: "stockOperation", operationId, movements }, operationId, taskId);
  if (!event) return "stock_unavailable";
  Object.assign(event.payload, { step, obstacleId, permitId: intervention.permitId });
  world.events.push(event);
  return event;
}

function move(world: WorldState, destination: string, taskId?: string) {
  const action = moveStep(world, player, taskId ?? "player", destination);
  if (!action) return "no_route";
  if (!taskId) delete action.taskId;
  const result = applyAction(action, world);
  return result.success ? result.events.at(-1)! : result.reason ?? "move_failed";
}

function deliveryStep(world: WorldState, intervention: SettlementIntervention, aid: Exclude<Aid, { kind: "takeover" }>) {
  const { resource, quantity, destination, ownerId } = aid;
  const place = world.agents[player]!.locationId;
  if (aid.kind === "market" && !intervention.acquired) {
    if (place !== "market" || world.agents.merchant!.locationId !== place ||
        (resource !== "food" && resource !== "grain")) return "market_closed";
    const purchase = transfer(world, intervention, "player_buy", [
      { kind: "transfer", from: "merchant", to: player, resource, quantity },
      { kind: "transfer", from: player, to: "merchant", resource: "money", quantity: foodPrices[resource] * quantity },
    ]);
    if (typeof purchase !== "string") intervention.acquired = true;
    return purchase;
  }
  if (aid.kind === "reserve" && !intervention.acquired) {
    if (!intervention.permitId) {
      if (place !== "townHall") return move(world, "townHall");
      if (world.agents.ruler!.locationId !== place || availableStock(world, "warehouse", resource) < quantity) {
        return "permit_denied";
      }
      const permit = makeEvent(world, "player_authorized", resource, player, undefined, intervention.taskId,
        { obstacleId: intervention.obstacleId, resource, quantity, ownerId, issuerId: "ruler" });
      world.events.push(permit);
      intervention.permitId = permit.id;
      return permit;
    }
    if (place !== "warehouse") return move(world, "warehouse");
    if (world.agents.storekeeper!.locationId !== place) return "storekeeper_absent";
    const permit = world.events.find((e) => e.id === intervention.permitId && e.type === "player_authorized" &&
      e.taskId === intervention.taskId && e.payload.obstacleId === intervention.obstacleId &&
      e.payload.issuerId === "ruler" && e.payload.resource === resource && e.payload.ownerId === ownerId &&
      e.payload.quantity === quantity);
    if (!permit) return "invalid_permit";
    const issued = transfer(world, intervention, "player_issue", [
      { kind: "transfer", from: "warehouse", to: player, resource, quantity },
    ]);
    if (typeof issued !== "string") intervention.acquired = true;
    return issued;
  }
  if (place !== destination) return move(world, destination);
  if (ownerId === "healer" && world.agents.healer!.locationId !== place) return "recipient_absent";
  const delivered = transfer(world, intervention, "player_deliver", [
    { kind: "transfer", from: player, to: ownerId, resource, quantity },
  ]);
  if (typeof delivered !== "string") intervention.status = "delivered";
  return delivered;
}

function takeoverStep(world: WorldState, intervention: SettlementIntervention, aid: Extract<Aid, { kind: "takeover" }>) {
  const state = world.settlement!;
  const trip = state.civic[aid.tripId];
  const task = world.tasks[aid.tripId];
  if (trip?.kind !== "transport" || task?.status !== "open") return "inactive_delivery";
  const place = world.agents[player]!.locationId;
  if (trip.worker !== player) {
    const worker = world.agents[aid.worker]!;
    if (trip.worker !== aid.worker || worker.occupation?.taskId !== trip.id ||
        (trip.phase !== "collect" && trip.phase !== "carrying")) return "delivery_unavailable";
    if (place !== worker.locationId) return move(world, worker.locationId);
    const event = trip.phase === "carrying"
      ? transfer(world, intervention, "player_takeover", [{ kind: "transfer", from: worker.id, to: player, resource: "wood", quantity: 1 }])
      : makeEvent(world, "player_takeover", trip.id, player, undefined, trip.id);
    if (typeof event === "string") return event;
    if (trip.phase === "collect") world.events.push(event);
    Object.assign(event.payload, { worker: worker.id, tripId: trip.id, obstacleId: intervention.obstacleId });
    delete worker.occupation;
    worker.activeTasks = worker.activeTasks.filter((id) => id !== trip.id);
    world.agents[player]!.occupation = { kind: "courier", taskId: trip.id };
    world.agents[player]!.activeTasks.push(trip.id);
    task.assignedAgentIds = task.assignedAgentIds.map((id) => id === worker.id ? player : id);
    task.targetEntityIds = task.targetEntityIds.map((id) => id === worker.id ? player : id);
    trip.worker = player;
    return event;
  }
  const destination = trip.phase === "collect" ? "warehouse" : trip.phase === "carrying" ? "outpost"
    : state.households[trip.family]!.home;
  if (place !== destination) return move(world, destination, trip.id);
  // The keeper must still issue the goods on their own turn.
  if (trip.phase === "collect") return;
  const result = applyAction(civicAction(world, player, trip.id, trip.phase === "carrying" ? "unload" : "return_home"), world);
  if (!result.success) return result.reason ?? "delivery_failed";
  if (trip.phase === "returned") intervention.status = "delivered";
  return result.events.at(-1)!;
}

export function advanceSettlementIntervention(world: WorldState, intervention: SettlementIntervention,
                                              settings: SettlementConfig): WorldEvent | undefined {
  if (intervention.status !== "active" || intervention.lastTick === world.tick) return;
  const aid = intervention.aid!;
  const task = world.tasks[intervention.taskId]!;
  if (aid.kind !== "takeover" && (task.status !== "open" || task.deadlineMissedAtTick !== undefined)) {
    intervention.status = "no_longer_needed";
    return;
  }
  intervention.lastTick = world.tick;
  if (world.tick > intervention.deadlineTick || intervention.turns >= settings.playerTurns) {
    intervention.status = "failed";
    intervention.reason = world.tick > intervention.deadlineTick ? "deadline" : "turn_budget";
    return;
  }
  const event = aid.kind === "takeover" ? takeoverStep(world, intervention, aid) : deliveryStep(world, intervention, aid);
  if (typeof event === "string") {
    intervention.status = "failed";
    intervention.reason = event;
    return;
  }
  if (!event) return;
  intervention.turns++;
  event.payload.obstacleId = intervention.obstacleId;
  intervention.eventIds.push(event.id);
  return event;
}
