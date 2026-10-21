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
      const item = getItem(world, predicate.itemId);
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

export function canApplyAction(action: SimAction, world: WorldState): { ok: true } | { ok: false; reason: string } {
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
    const failed = makeEvent(world, "action_failed", `${action.name} failed: ${validation.reason}`,
      action.agentId, action.id, action.taskId, { reason: validation.reason });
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
    case "moveAgent": {
      if (!agentId) return null;
      moveAgent(world, agentId, effect.to);
      return makeEvent(world, "agent_moved", `${agentId} moved to ${effect.to}`, agentId, actionId, taskId);
    }
    case "transferItemToAgent": {
      if (!agentId) return null;
      transferItemToAgent(world, effect.itemId, agentId);
      return makeEvent(world, "item_collected", `${agentId} collected ${effect.itemId}`, agentId, actionId, taskId);
    }
    case "completeTask": {
      const task = getTask(world, effect.taskId);
      task.status = "completed";
      task.pluginData.completedBy = effect.completedBy ?? agentId;
      task.pluginData.completedAtTick = world.tick;
      if (agentId && taskRequiresItem(task) && task.taskType !== "collect_resource") {
        releaseTaskItems(world, task, agentId);
      }
      addFact(world, { key: `task:${effect.taskId}:completed`, weight: 1.2 });
      return makeEvent(world, "task_completed", `${effect.taskId} completed`, agentId, actionId, effect.taskId);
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
      item.state.reservedBy = agentId;
      return makeEvent(world, "item_reserved", `${agentId} reserved ${effect.itemId}`, agentId, actionId, taskId);
    }
    case "releaseItem": {
      const item = getItem(world, effect.itemId);
      delete item.state.reservedBy;
      return makeEvent(world, "item_released", effect.itemId, agentId, actionId, taskId);
    }
    case "resolveConflict":
      world.counters.conflictsResolved += 1;
      addFact(world, { key: `conflict:${effect.key}:resolved`, weight: 1.6 });
      return makeEvent(world, "conflict_resolved", effect.key, agentId, actionId, taskId);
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

export function transferItemToAgent(world: WorldState, itemId: ItemId, agentId: AgentId): void {
  const item = getItem(world, itemId);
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

export function advanceWorldTick(world: WorldState): WorldEvent[] {
  const events: WorldEvent[] = [];
  for (const agent of Object.values(world.agents)) {
    agent.needs.food = clamp(agent.needs.food + 0.35, 0, 100);
    agent.needs.wealth = clamp(agent.needs.wealth + 0.12, 0, 100);
    agent.needs.duty = clamp(agent.needs.duty + 0.08, 0, 100);
  }

  if (world.tick > 0 && world.tick % 13 === 0) {
    const items = Object.values(world.items).filter((item) => item.locationId);
    if (items.length > 0) {
      const item = items[world.tick % items.length]!;
      const locationIds = Object.keys(world.locations);
      const nextLocation = locationIds[(locationIds.indexOf(item.locationId!) + 2) % locationIds.length]!;
      const oldLocation = world.locations[item.locationId!];
      oldLocation.items = oldLocation.items.filter((id) => id !== item.id);
      item.locationId = nextLocation;
      world.locations[nextLocation]!.items.push(item.id);
      const event = makeEvent(world, "resource_shifted", `${item.id} moved to ${nextLocation}`);
      events.push(event);
    }
  }

  const contested = detectContestedItems(world);
  for (const key of contested) {
    const memory = (world.pluginData.detectedConflictKeys as string[] | undefined) ?? [];
    if (!memory.includes(key)) {
      memory.push(key);
      world.pluginData.detectedConflictKeys = memory;
      world.counters.conflictsDetected += 1;
      events.push(makeEvent(world, "conflict_detected", key, undefined, undefined, undefined, { key }));
    }
  }

  world.events.push(...events);
  return events;
}

export function taskIsAvailable(task: SimTask, world: WorldState, agentId = task.assignedAgentIds[0]): boolean {
  if (task.status !== "open") return false;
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
    .filter((task) => task.assignedAgentIds.length === 0 || task.assignedAgentIds.includes(agent.id))
    .sort((a, b) => b.priority - a.priority || (a.deadlineTick ?? Number.MAX_SAFE_INTEGER) - (b.deadlineTick ?? Number.MAX_SAFE_INTEGER));
}

export function taskRequiresItem(task: SimTask): boolean {
  return ["collect_resource", "deliver_item", "repair_location", "trade_goods", "satisfy_need", "investigate_rumor"].includes(
    task.taskType,
  );
}

export function findItemForTask(task: SimTask, world: WorldState): Item | undefined {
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

function detectContestedItems(world: WorldState): string[] {
  const byItem = new Map<ItemId, TaskId[]>();
  for (const task of Object.values(world.tasks)) {
    if (task.status !== "open") continue;
    for (const entityId of task.targetEntityIds) {
      if (!world.items[entityId]) continue;
      const tasks = byItem.get(entityId) ?? [];
      tasks.push(task.id);
      byItem.set(entityId, tasks);
    }
  }
  return [...byItem.entries()].filter(([, tasks]) => tasks.length > 1).map(([itemId, tasks]) => `${itemId}:${tasks.sort().join("+")}`);
}

function releaseTaskItems(world: WorldState, task: SimTask, agentId: AgentId): void {
  const agent = getAgent(world, agentId);
  const location = world.locations[agent.locationId];
  for (const entityId of task.targetEntityIds) {
    const item = world.items[entityId];
    if (!item || item.ownerId !== agentId) continue;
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
