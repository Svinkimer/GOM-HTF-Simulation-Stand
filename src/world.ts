import { isDeepStrictEqual } from "node:util";
import { makeEvent } from "./events.js";
import { addTask, clearAssignments } from "./tasks.js";
export { addTask } from "./tasks.js";
import { applyStock, availableStock, prepareStock } from "./settlement/stock.js";
import { applyOrder, expireOrder, familyOf, orderError, orderTask } from "./settlement/orders.js";
import { applyCivic, civicError, occupationError } from "./settlement/civic.js";
import { applyProduction, productionError } from "./settlement/production.js";
import { confirmGuildDelivery, expireGuildOrders } from "./social.js";
export { makeEvent } from "./events.js";
import type {
  ActionResult,
  Agent,
  AgentId,
  Item,
  ItemId,
  LocationId,
  SimAction,
  SimTask,
  TaskId,
  WorldEffect,
  WorldEvent,
  WorldFact,
  WorldPredicate,
  WorldSnapshot,
  WorldState,
} from "./types.js";

export function snapshotWorld(world: WorldState): WorldState {
  // Planners run synchronously and treat snapshots as read-only by contract.
  return world;
}

export function getAgent(world: WorldState, agentId: AgentId): Agent {
  const agent = world.agents[agentId];
  if (!agent) {
    throw new Error(`Unknown agent: ${agentId}`);
  }
  return agent;
}

export function getTask(world: WorldState, taskId: TaskId): SimTask {
  const task = world.tasks[taskId];
  if (!task) {
    throw new Error(`Unknown task: ${taskId}`);
  }
  return task;
}

export function getItem(world: WorldState, itemId: ItemId): Item {
  const item = world.items[itemId];
  if (!item) {
    throw new Error(`Unknown item: ${itemId}`);
  }
  return item;
}

export function isPredicateSatisfied(predicate: WorldPredicate, world: WorldState, defaultAgentId?: AgentId): boolean {
  const agentId = "agentId" in predicate ? predicate.agentId ?? defaultAgentId : defaultAgentId;
  switch (predicate.kind) {
    case "agentAt": {
      const checkedAgentId = predicate.agentId ?? defaultAgentId;
      if (!checkedAgentId) return false;
      return getAgent(world, checkedAgentId).locationId === predicate.locationId;
    }
    case "hasItem": {
      if (!agentId) return false;
      const agent = getAgent(world, agentId);
      if (predicate.itemId) return agent.inventory.includes(predicate.itemId);
      if (predicate.tag) {
        const tag = predicate.tag;
        return agent.inventory.some((id) => world.items[id]?.tags.includes(tag));
      }
      return false;
    }
    case "taskStatus":
      return getTask(world, predicate.taskId).status === predicate.status;
    case "needAtMost":
      if (!agentId) return false;
      return getAgent(world, agentId).needs[predicate.need] <= predicate.value;
    case "factPresent":
      return hasFact(world, predicate.key);
    case "itemAvailable": {
      const item = world.items[predicate.itemId];
      if (!item || (item.singleUse && (item.quantity !== 1 || (!item.locationId && !item.ownerId)))) return false;
      const reservedByOther = item.state.reservedBy && item.state.reservedBy !== defaultAgentId;
      const ownedByOther = item.ownerId && item.ownerId !== defaultAgentId;
      return item.portable && !reservedByOther && !ownedByOther;
    }
    case "relationAtLeast": {
      const sourceId = predicate.sourceId ?? defaultAgentId;
      if (!sourceId) return false;
      const relation = getAgent(world, sourceId).relations[predicate.targetId];
      return (relation?.trust ?? 0) >= predicate.trust;
    }
    case "resourceAtLeast":
      return (world.locations[predicate.locationId]?.resources[predicate.resource] ?? 0) >= predicate.value;
  }
}

// A meal has a target time, not a cut-off for further attempts.
export function hardDeadline(task: SimTask): number | undefined {
  return isMeal(task) ? undefined : task.deadlineTick;
}

function overdue(task: SimTask, tick: number): boolean {
  const deadline = hardDeadline(task);
  return deadline !== undefined && tick > deadline;
}

// A substitute dose is valid only for the player helping with this particular request.
function deliveryFor(world: WorldState, task: SimTask, actor: AgentId): SimTask {
  const request = world.playerRequest;
  if (!request || request.playerId !== actor || request.taskId !== task.id || !task.requiredDoseId) return task;
  return { ...task, assignedAgentIds: [actor], requiredDoseId: request.reserveId,
    status: task.status === "blocked" ? "open" : task.status };
}

function completionError(world: WorldState, task: SimTask, actor: AgentId, completedBy = actor): string | undefined {
  if (overdue(task, world.tick)) return "Task deadline passed";
  if (world.settlement?.orders[task.id]) return "order_requires_delivery";
  if (world.settlement?.civic[task.id]) return "civic_step_required";
  if (isMeal(task) && !isPredicateSatisfied(task.goal, world)) return "Meal goal not satisfied";
  task = deliveryFor(world, task, actor);
  if (world.rules === "medicine") {
    if (actor !== completedBy || !taskIsAvailable(task, world, actor)) return "Task unavailable to this agent";
    if (world.agents[actor]?.locationId !== task.targetLocationId) return "Wrong task location";
  }
  if (!task.requiredDoseId) return;
  if (task.status !== "open") return "Delivery is not open";
  const agent = world.agents[actor];
  if (!agent || actor !== completedBy || (task.assignedAgentIds.length && !task.assignedAgentIds.includes(agent.id))) {
    return "Wrong courier";
  }
  if (task.targetLocationId && agent.locationId !== task.targetLocationId) return "Wrong delivery location";
  const dose = world.items[task.requiredDoseId];
  if (!dose?.singleUse || dose.quantity !== 1 || dose.ownerId !== agent.id || !agent.inventory.includes(dose.id)) {
    return "Courier does not hold an unused dose";
  }
}

export function canCollectAt(world: WorldSnapshot, agentId: AgentId, locationId: LocationId): boolean {
  const agent = world.agents[agentId];
  const location = world.locations[locationId];
  return !!agent && !!location && location.access.every((rule) =>
    (!rule.requiredRole || agent.roles.some((role) => role.id === rule.requiredRole)) &&
    (!rule.requiredSkill || agent.skills.includes(rule.requiredSkill)));
}

function canTransferDose(world: WorldState, item: Item, from: AgentId, to: AgentId): boolean {
  const actor = world.agents[from];
  if (!actor || world.agents[to]?.locationId !== actor.locationId) return false;
  if (!isPredicateSatisfied({ kind: "itemAvailable", itemId: item.id }, world, from)) return false;
  return item.ownerId
    ? from !== to && actor.inventory.includes(item.id)
    : from === to && item.locationId === actor.locationId && canCollectAt(world, from, actor.locationId);
}

function doseActionError(action: SimAction, world: WorldState): string | undefined {
  // Validate before applying any effects, including auxiliary facts and rewards.
  let usesDose = false;
  for (const effect of action.effects) {
    if (effect.kind === "completeTask") {
      const delivery = world.tasks[effect.taskId];
      if (!delivery) return "Unknown task";
      const reason = completionError(world, delivery, action.agentId, effect.completedBy);
      if (reason) return reason;
      if (!delivery.requiredDoseId) continue;
    } else if (effect.kind === "transferItemToAgent") {
      const item = world.items[effect.itemId];
      if (!item) return "Missing item";
      if (!item.singleUse) continue;
      if (!canTransferDose(world, item, action.agentId, effect.agentId ?? action.agentId)) {
        return "Dose unavailable for transfer";
      }
    } else if (effect.kind === "reserveItem" && world.items[effect.itemId]?.singleUse) {
      if (!isPredicateSatisfied({ kind: "itemAvailable", itemId: effect.itemId }, world, action.agentId)) {
        return "Dose unavailable for reservation";
      }
    } else {
      continue;
    }
    if (usesDose || action.effects.some((e) => e.kind === "moveAgent")) {
      return "Move, reserve, transfer and deliver in separate steps";
    }
    usesDose = true;
  }
}

export function canIssueReserve(world: WorldSnapshot, agentId: AgentId, itemId: ItemId): boolean {
  const keeper = world.agents[agentId];
  return !!keeper && keeper.roles.some((role) => role.id === "storekeeper") && keeper.locationId === "loc-3" &&
    itemId === "dose-2" && world.items[itemId]?.ownerId === agentId && keeper.inventory.includes(itemId);
}

// Validate the actual effect even if a planner omitted its preconditions.
function allowedMedicineAction(action: SimAction, world: WorldState): boolean {
  const agent = world.agents[action.agentId];
  if (!agent) return false;
  if (action.actionType === "wait") return action.effects.length === 0;
  const [effect] = action.effects;
  if (!effect || action.effects.length !== 1) return false;
  if (action.actionType === "trade") {
    return effect.kind === "transferItemToAgent" && canIssueReserve(world, agent.id, effect.itemId) &&
      !!effect.agentId && effect.agentId === action.targetAgentIds[0];
  }
  const original = action.taskId && world.tasks[action.taskId];
  if (!original) return false;
  const task = deliveryFor(world, original, agent.id);
  if (action.actionType === "complete") return effect.kind === "completeTask" && effect.taskId === task.id;
  // The player can walk to the counter before the storekeeper hands over the reserve.
  const owner = task.requiredDoseId && world.items[task.requiredDoseId]?.ownerId;
  const visiting = task !== original && task.status === "open" && action.actionType === "move"
    && owner && canIssueReserve(world, owner, task.requiredDoseId!);
  if (!visiting && !taskIsAvailable(task, world, agent.id)) return false;
  switch (action.actionType) {
    case "move":
      return effect.kind === "moveAgent" && (!effect.agentId || effect.agentId === agent.id) &&
        effect.to === action.targetLocationId;
    case "collect":
      return effect.kind === "transferItemToAgent" && (!effect.agentId || effect.agentId === agent.id) &&
        effect.itemId === task.requiredDoseId;
    default:
      return false;
  }
}

export function isMeal(task: SimTask): boolean {
  return task.taskType === "eat" || task.taskType === "feed_dependent";
}

export function canApplyAction(action: SimAction, world: WorldState): { ok: true } | { ok: false; reason: string } {
  const task = action.taskId ? world.tasks[action.taskId] : undefined;
  const contract = task && world.settlement?.orders[task.id];
  const civic = task && world.settlement?.civic[task.id];
  const occupied = occupationError(world, action);
  if (occupied) return { ok: false, reason: occupied };
  if (contract && task.status !== "open") {
    // Returning from a handover is still possible after the contract closes, but not another delivery.
    const family = familyOf(world, action.agentId);
    const home = family && world.settlement!.households[family]!.home;
    const from = world.agents[action.agentId]?.locationId;
    if (action.actionType !== "move" || !from || !home || shortestPath(world, from, home)[1] !== action.targetLocationId) {
      return { ok: false, reason: "inactive_order" };
    }
  } else if (task && overdue(task, world.tick)) return { ok: false, reason: "Task deadline passed" };
  const order = action.effects.find((effect) => effect.kind === "order");
  if (order) {
    const type = order.step === "deliver" ? "trade" : "social";
    if (action.actionType !== type || action.effects.length !== 1 || action.taskType !== `order_${order.step}`) {
      return { ok: false, reason: "invalid_order_action" };
    }
    const error = orderError(world, action.agentId, order, action.taskId);
    if (error) return { ok: false, reason: error };
    const counterparty = order.step === "offer" ? order.request.executorId
      : order.step === "deliver" ? contract!.recipientId : contract!.issuerId;
    if (action.targetAgentIds.length !== 1 || action.targetAgentIds[0] !== counterparty ||
        (order.step !== "offer" && action.targetLocationId !== contract!.locationId)) {
      return { ok: false, reason: "invalid_order_action" };
    }
  }
  const duty = action.effects.find((effect) => effect.kind === "civic");
  if (duty) {
    if (action.actionType !== "work" || action.effects.length !== 1 || action.taskType !== duty.step) {
      return { ok: false, reason: "invalid_civic_action" };
    }
    const error = civicError(world, action.agentId, duty, action.taskId);
    if (error) return { ok: false, reason: error };
  }
  const production = action.effects.find((effect) => effect.kind === "production");
  if (production) {
    if (action.actionType !== "work" || action.taskType !== production.recipe || action.effects.length !== 1) {
      return { ok: false, reason: "invalid_production" };
    }
    const error = productionError(world, action.agentId, production.recipe);
    if (error) return { ok: false, reason: error };
  }
  const operations = action.effects.filter((effect) => effect.kind === "stockOperation");
  if (world.rules === "settlement") {
    if (action.taskId && !task && order?.step !== "offer") return { ok: false, reason: "unknown_task" };
    if (operations.length && (!task || !isMeal(task))) return { ok: false, reason: "unauthorized_stock" };
    if (action.actionType === "move" || action.effects.some((e) => e.kind === "moveAgent")) {
      const [effect] = action.effects;
      if (action.actionType !== "move" || action.effects.length !== 1 || effect?.kind !== "moveAgent"
          || effect.to !== action.targetLocationId
          || (effect.agentId && effect.agentId !== action.agentId)) return { ok: false, reason: "invalid_move" };
    }
    if ((contract || civic) && !task.assignedAgentIds.includes(action.agentId)) {
      return { ok: false, reason: "wrong_participant" };
    }
    const feeds = action.effects.some((e) => e.kind === "changeNeed" && e.need === "food" && e.delta < 0);
    if (feeds || (task && isMeal(task) && (operations.length || action.actionType === "complete"))) {
      if (action.actionType !== "complete" || !task || !isMeal(task) || !taskIsAvailable(task, world, action.agentId)
          || world.agents[action.agentId]?.locationId !== task.targetLocationId
          || !isDeepStrictEqual(action.effects, task.effects)) return { ok: false, reason: "invalid_meal" };
    } else if (task && isMeal(task) && !taskIsActive(task, world, action.agentId)) {
      return { ok: false, reason: "invalid_meal" };
    }
  }
  if (operations.length > 1) return { ok: false, reason: "multiple_stock_operations" };
  if (operations[0]) {
    const changes = prepareStock(world, action.agentId, operations[0]);
    if (typeof changes === "string") return { ok: false, reason: changes };
  }
  if (world.rules === "medicine" && !allowedMedicineAction(action, world)) {
    return { ok: false, reason: "Action unavailable for this medicine task" };
  }
  const reason = doseActionError(action, world);
  if (reason) return { ok: false, reason };
  for (const precondition of action.preconditions) {
    if (!isPredicateSatisfied(precondition, world, action.agentId)) {
      return { ok: false, reason: `Unsatisfied precondition: ${precondition.kind}` };
    }
  }
  if (action.actionType === "move" && action.targetLocationId) {
    const agent = getAgent(world, action.agentId);
    const neighbors = world.locations[agent.locationId]?.neighbors.map((edge) => edge.to) ?? [];
    if (!neighbors.includes(action.targetLocationId)) {
      return { ok: false, reason: `Location ${action.targetLocationId} is not adjacent to ${agent.locationId}` };
    }
  }
  return { ok: true };
}

export function applyAction(action: SimAction, world: WorldState): ActionResult {
  const step = { planId: action.planId, stepIndex: action.stepIndex };
  const trace = { ...step, executorId: action.agentId };
  const attempt = makeEvent(world, "action_attempted", action.name, action.agentId, action.id, action.taskId);
  const events: WorldEvent[] = [{ ...attempt, ...trace }];
  const validation = canApplyAction(action, world);
  if (!validation.ok) {
    const task = action.taskId && world.tasks[action.taskId];
    const obstacle = world.rules === "medicine" && task && action.actionType === "collect"
      && action.targetItemId === task.requiredDoseId ? medicineObstacle(task, world, action.agentId) : undefined;
    const failed = makeEvent(world, "action_failed", `${action.name} failed: ${validation.reason}`,
      action.agentId, action.id, action.taskId, { reason: validation.reason, obstacle, itemId: action.targetItemId });
    const operation = action.effects.find((effect) => effect.kind === "stockOperation");
    if (operation) failed.payload.operationId = operation.operationId;
    events.push({ ...failed, ...trace });
    world.events.push(...events);
    return { ...step, tick: world.tick, action, success: false, reason: validation.reason, events };
  }

  const applied = makeEvent(world, "action_applied", action.name, action.agentId, action.id, action.taskId, {
    actionType: action.actionType,
    taskType: action.taskType,
  });
  events.push({ ...applied, ...trace });
  for (const [effectIndex, effect] of action.effects.entries()) {
    const event = applyEffect(effect, world, action.agentId, action.id, action.taskId);
    if (event) events.push({ ...event, ...trace, effectIndex });
  }
  const task = action.taskId && world.tasks[action.taskId];
  if (task && isMeal(task) && task.status === "open" && isPredicateSatisfied(task.goal, world)) {
    const event = applyEffect({ kind: "completeTask", taskId: task.id }, world, action.agentId, action.id);
    if (event) events.push({ ...event, ...trace });
  }
  world.events.push(...events);
  return { ...step, tick: world.tick, action, success: true, events };
}

export function applyEffect(
  effect: WorldEffect,
  world: WorldState,
  defaultAgentId?: AgentId,
  actionId?: string,
  taskId?: TaskId,
): WorldEvent | null {
  const agentId = "agentId" in effect ? effect.agentId ?? defaultAgentId : defaultAgentId;
  switch (effect.kind) {
    case "civic":
      return agentId ? applyCivic(world, agentId, effect, actionId, taskId) : null;
    case "production":
      return agentId ? applyProduction(world, agentId, effect.recipe, actionId, taskId) : null;
    case "order": {
      if (!agentId || !taskId) return null;
      const event = applyOrder(world, agentId, effect, actionId, taskId);
      if (!event) return null;
      if (effect.step === "offer") addTask(world, orderTask(world.settlement!.orders[taskId]!));
      if (effect.step === "deliver" || effect.step === "refuse") {
        const task = world.tasks[taskId]!;
        task.status = effect.step === "deliver" ? "completed" : "failed";
        if (task.status === "completed") {
          task.pluginData.completedAtTick = world.tick;
          task.pluginData.completedBy = agentId;
        }
        clearAssignments(world, task);
      }
      return event;
    }
    case "stockOperation": {
      const task = taskId && world.tasks[taskId];
      if (!task || !isMeal(task) || !isDeepStrictEqual(task.effects[0], effect)) return null;
      return agentId ? applyStock(world, agentId, effect, actionId, taskId) : null;
    }
    case "moveAgent": {
      if (!agentId) return null;
      moveAgent(world, agentId, effect.to);
      return makeEvent(world, "agent_moved", `${agentId} moved to ${effect.to}`, agentId, actionId, taskId);
    }
    case "transferItemToAgent": {
      if (!agentId) return null;
      if (!transferItemToAgent(world, effect.itemId, agentId, defaultAgentId)) return null;
      if (defaultAgentId && defaultAgentId !== agentId) {
        return makeEvent(world, "item_transferred", `${defaultAgentId} handed ${effect.itemId} to ${agentId}`,
          defaultAgentId, actionId, taskId, { itemId: effect.itemId, recipientId: agentId });
      }
      return makeEvent(world, "item_collected", `${agentId} collected ${effect.itemId}`, agentId, actionId, taskId,
        { itemId: effect.itemId });
    }
    case "completeTask": {
      const task = world.tasks[effect.taskId];
      if (!task || world.settlement?.orders[task.id] || world.settlement?.civic[task.id] ||
          (!agentId && world.rules === "medicine")) return null;
      if (agentId && completionError(world, task, agentId, effect.completedBy)) return null;
      if (isMeal(task)) {
        if (task.status !== "open" || !isPredicateSatisfied(task.goal, world)) return null;
        clearAssignments(world, task);
      }
      const doseId = agentId ? deliveryFor(world, task, agentId).requiredDoseId : task.requiredDoseId;
      if (doseId) {
        if (!agentId) return null;
        const dose = getItem(world, doseId);
        const courier = getAgent(world, agentId);
        courier.inventory = courier.inventory.filter((id) => id !== dose.id);
        dose.quantity = 0;
        delete dose.ownerId;
        delete dose.state.reservedBy;
      }
      task.status = "completed";
      task.pluginData.completedBy = effect.completedBy ?? agentId;
      task.pluginData.completedAtTick = world.tick;
      if (agentId && taskRequiresItem(task) && task.taskType !== "collect_resource") {
        releaseTaskItems(world, task, agentId);
      }
      addFact(world, { key: `task:${effect.taskId}:completed`, weight: 1.2 });
      const payload = doseId ? { consumedItemId: doseId } : {};
      const event = makeEvent(world, "task_completed", `${effect.taskId} completed`, agentId, actionId, effect.taskId, payload);
      confirmGuildDelivery(world, event);
      return event;
    }
    case "changeNeed": {
      if (!agentId) return null;
      const agent = getAgent(world, agentId);
      agent.needs[effect.need] = clamp(agent.needs[effect.need] + effect.delta, 0, 100);
      return makeEvent(world, "need_changed", `${agentId} ${effect.need} changed by ${effect.delta}`, agentId, actionId, taskId);
    }
    case "addFact":
      addFact(world, effect.fact);
      return makeEvent(world, "fact_added", effect.fact.key, agentId, actionId, taskId, { key: effect.fact.key, weight: effect.fact.weight });
    case "removeFact":
      world.facts = world.facts.filter((fact) => fact.key !== effect.key);
      return makeEvent(world, "fact_removed", effect.key, agentId, actionId, taskId, { key: effect.key });
    case "adjustRelation": {
      const sourceId = effect.sourceId ?? agentId;
      if (!sourceId) return null;
      const source = getAgent(world, sourceId);
      const current = source.relations[effect.targetId] ?? { trust: 0, conflict: 0 };
      source.relations[effect.targetId] = {
        trust: clamp(current.trust + effect.trustDelta, -10, 10),
        conflict: clamp(current.conflict + effect.conflictDelta, 0, 10),
      };
      return makeEvent(world, "relation_changed", `${sourceId} relation to ${effect.targetId} changed`, sourceId, actionId, taskId);
    }
    case "reserveItem": {
      if (!agentId) return null;
      const item = getItem(world, effect.itemId);
      if (item.singleUse && !isPredicateSatisfied({ kind: "itemAvailable", itemId: item.id }, world, agentId)) return null;
      item.state.reservedBy = agentId;
      return makeEvent(world, "item_reserved", `${agentId} reserved ${effect.itemId}`, agentId, actionId, taskId,
        { itemId: effect.itemId });
    }
    case "releaseItem": {
      const item = getItem(world, effect.itemId);
      delete item.state.reservedBy;
      return makeEvent(world, "item_released", effect.itemId, agentId, actionId, taskId, { itemId: effect.itemId });
    }
    case "resolveConflict": {
      const active = world.activeConflicts[effect.key];
      if (!active) return null;
      const tasks = resourceDemand(world).get(effect.key) ?? [];
      if (isContested(world, effect.key, tasks)) return null;
      return closeConflict(world, effect.key, agentId, actionId, taskId);
    }
  }
}

export function moveAgent(world: WorldState, agentId: AgentId, to: LocationId): void {
  const agent = getAgent(world, agentId);
  const from = world.locations[agent.locationId];
  if (from) {
    from.agents = from.agents.filter((id) => id !== agentId);
  }
  const target = world.locations[to];
  if (!target) {
    throw new Error(`Unknown location: ${to}`);
  }
  if (!target.agents.includes(agentId)) {
    target.agents.push(agentId);
  }
  agent.locationId = to;
}

export function transferItemToAgent(world: WorldState, itemId: ItemId, agentId: AgentId, actor = agentId): boolean {
  const item = getItem(world, itemId);
  if (item.singleUse && !canTransferDose(world, item, actor, agentId)) return false;
  const agent = getAgent(world, agentId);
  if (item.locationId) {
    const location = world.locations[item.locationId];
    if (location) location.items = location.items.filter((id) => id !== itemId);
  }
  if (item.ownerId && world.agents[item.ownerId]) {
    const previousOwner = world.agents[item.ownerId];
    previousOwner.inventory = previousOwner.inventory.filter((id) => id !== itemId);
  }
  item.ownerId = agentId;
  delete item.locationId;
  delete item.state.reservedBy;
  if (!agent.inventory.includes(itemId)) {
    agent.inventory.push(itemId);
  }
  return true;
}

export function hasFact(world: WorldState, key: string): boolean {
  return world.facts.some((fact) => fact.key === key) || Object.values(world.locations).some((location) => location.facts.some((fact) => fact.key === key));
}

export function addFact(world: WorldState, fact: WorldFact): void {
  const existing = world.facts.find((item) => item.key === fact.key);
  if (existing) {
    existing.weight = Math.max(existing.weight, fact.weight);
  } else {
    world.facts.push(fact);
  }
}

export function shortestPath(world: WorldState, from: LocationId, to: LocationId): LocationId[] {
  if (from === to) return [from];
  const queue: LocationId[] = [from];
  const cameFrom = new Map<LocationId, LocationId | null>([[from, null]]);

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of world.locations[current]?.neighbors ?? []) {
      if (cameFrom.has(edge.to)) continue;
      cameFrom.set(edge.to, current);
      if (edge.to === to) {
        return unwindPath(cameFrom, to);
      }
      queue.push(edge.to);
    }
  }
  return [from];
}

export function advanceWorldTick(world: WorldState, externalEvents: readonly WorldEvent[] = []): WorldEvent[] {
  const events = [...externalEvents];
  if (world.rules === "medicine") events.push(...updateTaskObstacles(world));
  events.push(...observeConflicts(world));
  world.events.push(...events);
  return events;
}

export function medicineObstacle(task: SimTask, world: WorldState, agentId: AgentId): string | undefined {
  const agent = world.agents[agentId];
  if (!agent || !task.assignedAgentIds.includes(agentId)) return "wrong_agent";
  if (overdue(task, world.tick)) return "deadline_passed";
  if (task.dependencies.some((id) => world.tasks[id]?.status !== "completed")) return "dependency";
  if (!task.preconditions.every((p) => isPredicateSatisfied(p, world, agentId))) return "precondition";
  let from = agent.locationId;
  if (taskRequiresItem(task)) {
    const itemId = task.requiredDoseId;
    const dose = itemId && world.items[itemId];
    if (!dose || !dose.singleUse || dose.quantity !== 1) return "missing_dose";
    if (!isPredicateSatisfied({ kind: "itemAvailable", itemId: dose.id }, world, agentId)) return "dose_unavailable";
    if (dose.ownerId === agentId) {
      if (!agent.inventory.includes(dose.id)) return "missing_dose";
    } else {
      if (!dose.locationId || shortestPath(world, from, dose.locationId).at(-1) !== dose.locationId) return "no_route_to_dose";
      if (!canCollectAt(world, agentId, dose.locationId)) return "pickup_restricted";
      from = dose.locationId;
    }
  }
  const to = task.targetLocationId;
  if (!to || shortestPath(world, from, to).at(-1) !== to) return "no_route_to_goal";
}

export function blockedStep(reason: string): string {
  switch (reason) {
    case "missing_dose":
    case "pickup_restricted":
    case "dose_unavailable": return "collect";
    case "no_route_to_dose": return "move_to_dose";
    case "no_route_to_goal": return "move_to_goal";
    case "deadline_passed": return "complete";
    default: return "start";
  }
}

// Report obstacles before goal selection, including tasks that produce no plan.
function updateTaskObstacles(world: WorldState): WorldEvent[] {
  const events: WorldEvent[] = [];
  for (const task of Object.values(world.tasks)) {
    if (task.status !== "open" && task.status !== "blocked") continue;
    const agentId = task.assignedAgentIds[0]!;
    const reason = medicineObstacle(task, world, agentId);
    const status = reason ? "blocked" : "open";
    if (status === task.status) continue;
    task.status = status;
    events.push(makeEvent(world, reason ? "task_blocked" : "task_unblocked", task.name,
      agentId, undefined, task.id, { itemId: task.requiredDoseId, reason, step: reason && blockedStep(reason) }));
  }
  return events;
}

export function taskIsActive(task: SimTask, world: WorldSnapshot, agentId = task.assignedAgentIds[0]): boolean {
  if (task.status !== "open" || overdue(task, world.tick)) return false;
  if (isMeal(task)) return task.assignedAgentIds.includes(agentId) && !isPredicateSatisfied(task.goal, world);
  return !task.assignedAgentIds.length || task.assignedAgentIds.includes(agentId);
}

export function taskIsAvailable(task: SimTask, world: WorldState, agentId = task.assignedAgentIds[0]): boolean {
  if (!taskIsActive(task, world, agentId)) return false;
  if (world.rules === "medicine") return !medicineObstacle(task, world, agentId);
  if (world.agents[agentId]?.occupation || world.settlement?.civic[task.id]) return false;
  if (isMeal(task) && (!world.settlement || availableStock(world, task.ownerId!, "food") < 1)) return false;
  const order = world.settlement?.orders[task.id];
  if (order) return !orderError(world, agentId, { kind: "order", step: "deliver", orderId: task.id }, task.id);
  if (task.dependencies.some((dependencyId) => world.tasks[dependencyId]?.status !== "completed")) return false;
  if (taskRequiresItem(task)) {
    const item = findItemForTask(task, world);
    if (!item || !isPredicateSatisfied({ kind: "itemAvailable", itemId: item.id }, world, agentId)) return false;
  }
  return task.preconditions.every((predicate) => isPredicateSatisfied(predicate, world, agentId));
}

export function candidateTasksForAgent(agent: Agent, world: WorldState): SimTask[] {
  return Object.values(world.tasks)
    .filter((task) => taskIsAvailable(task, world, agent.id))
    .sort((a, b) => b.priority - a.priority || (a.deadlineTick ?? Number.MAX_SAFE_INTEGER) - (b.deadlineTick ?? Number.MAX_SAFE_INTEGER));
}

export function taskRequiresItem(task: SimTask): boolean {
  if (task.requiredDoseId) return true;
  return ["collect_resource", "deliver_item", "repair_location", "trade_goods", "satisfy_need", "investigate_rumor"].includes(
    task.taskType,
  );
}

export function findItemForTask(task: SimTask, world: WorldState): Item | undefined {
  if (task.requiredDoseId) return world.items[task.requiredDoseId];
  for (const entityId of task.targetEntityIds) {
    const item = world.items[entityId];
    if (item) return item;
  }
  const wantedTag = task.semanticTags.find((tag) => ["food", "medicine", "tool", "evidence", "package", "relic"].includes(tag));
  return Object.values(world.items).find((item) => wantedTag && item.tags.includes(wantedTag));
}

export function literalForAction(action: SimAction): WorldFact {
  const task = action.taskId ? `:${action.taskId}` : "";
  return { key: `action:${action.taskType}:${action.actionType}${task}`, weight: Math.max(0.4, 1.2 - action.narrativeRisk) };
}

function resourceDemand(world: WorldState): Map<ItemId, SimTask[]> {
  const byItem = new Map<ItemId, SimTask[]>();
  for (const task of Object.values(world.tasks)) {
    if (!taskRequiresItem(task) || (task.status !== "open" && task.status !== "blocked")) continue;
    // A missing target must not look like a released resource.
    const key = task.requiredDoseId ?? task.targetEntityIds.find((id) => world.items[id] || world.activeConflicts[id])
      ?? findItemForTask(task, world)?.id;
    if (!key) continue;
    const tasks = byItem.get(key) ?? [];
    tasks.push(task);
    byItem.set(key, tasks);
  }
  return byItem;
}

function isContested(world: WorldState, key: ItemId, tasks: SimTask[]): boolean {
  if (!tasks.length) return false;
  const item = world.items[key];
  if (!item || (!item.locationId && !item.ownerId)) return true;
  if (tasks.length > (item.quantity ?? 1)) return true;
  const available: WorldPredicate = { kind: "itemAvailable", itemId: key };
  return tasks.some((task) => {
    const agents = task.assignedAgentIds.length ? task.assignedAgentIds : Object.keys(world.agents);
    return !agents.some((id) => isPredicateSatisfied(available, world, id));
  });
}

function hasFailedTask(world: WorldState, taskIds: TaskId[]): boolean {
  return taskIds.some((id) => !world.tasks[id] || world.tasks[id].status === "failed");
}

function closeConflict(world: WorldState, key: ItemId, agentId?: AgentId, actionId?: string, taskId?: TaskId): WorldEvent {
  const episode = world.activeConflicts[key]!;
  const failed = episode.failed || hasFailedTask(world, episode.taskIds);
  delete world.activeConflicts[key];
  if (!failed) {
    world.counters.conflictsResolved += 1;
    addFact(world, { key: `conflict:${episode.id}:resolved`, weight: 1.6 });
  }
  const type = failed ? "conflict_failed" : "conflict_resolved";
  const event = makeEvent(world, type, key, agentId, actionId, taskId, { key, taskIds: episode.taskIds });
  return { ...event, conflictId: episode.id };
}

// Keep the same episode while demand changes but the resource remains contested.
function observeConflicts(world: WorldState, endOfTick = false): WorldEvent[] {
  const events: WorldEvent[] = [];
  const demand = resourceDemand(world);
  for (const key of new Set([...Object.keys(world.activeConflicts), ...demand.keys()])) {
    const active = world.activeConflicts[key];
    const tasks = demand.get(key) ?? [];
    if (!isContested(world, key, tasks)) {
      if (active) events.push(closeConflict(world, key));
      continue;
    }
    const taskIds = tasks.map((task) => task.id).sort();
    if (active) {
      active.failed ||= hasFailedTask(world, active.taskIds);
      active.taskIds = taskIds;
      if (endOfTick) continue;
    } else {
      const id = `${world.branchId}:conflict-${++world.counters.conflictsDetected}`;
      world.activeConflicts[key] = { id, taskIds, failed: false };
    }
    const type = active ? "conflict_persisted" : "conflict_detected";
    const event = makeEvent(world, type, key, undefined, undefined, undefined, { key, taskIds });
    events.push({ ...event, conflictId: world.activeConflicts[key]!.id });
  }
  return events;
}

export function finishWorldTick(world: WorldState): WorldEvent[] {
  // External events and all NPC turns precede expiry, then conflicts are reconciled.
  const events: WorldEvent[] = [];
  for (const task of Object.values(world.tasks)) {
    if (task.status !== "open" && task.status !== "blocked") continue;
    if (task.deadlineTick === undefined || world.tick < task.deadlineTick) continue;
    if (isMeal(task)) {
      if (task.deadlineMissedAtTick !== undefined) continue;
      task.deadlineMissedAtTick = world.tick;
      events.push(makeEvent(world, "meal_deadline_missed", task.id, undefined, undefined, task.id,
        { deadlineTick: task.deadlineTick }));
    } else {
      task.status = "failed";
      const event = makeEvent(world, "task_expired", task.id, undefined, undefined, task.id, { deadlineTick: task.deadlineTick });
      if (world.settlement?.orders[task.id]) {
        expireOrder(world, event);
        clearAssignments(world, task);
      }
      if (world.settlement?.civic[task.id]) clearAssignments(world, task);
      events.push(event);
    }
  }
  expireGuildOrders(world, events);
  events.push(...observeConflicts(world, true));
  world.events.push(...events);
  return events;
}

function releaseTaskItems(world: WorldState, task: SimTask, agentId: AgentId): void {
  const agent = getAgent(world, agentId);
  const location = world.locations[agent.locationId];
  for (const entityId of task.targetEntityIds) {
    const item = world.items[entityId];
    if (!item || item.singleUse || item.ownerId !== agentId) continue;
    agent.inventory = agent.inventory.filter((itemId) => itemId !== item.id);
    delete item.ownerId;
    item.locationId = agent.locationId;
    delete item.state.reservedBy;
    if (location && !location.items.includes(item.id)) {
      location.items.push(item.id);
    }
  }
}

function unwindPath(cameFrom: Map<LocationId, LocationId | null>, to: LocationId): LocationId[] {
  const path: LocationId[] = [];
  let current: LocationId | null = to;
  while (current) {
    path.unshift(current);
    current = cameFrom.get(current) ?? null;
  }
  return path;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
