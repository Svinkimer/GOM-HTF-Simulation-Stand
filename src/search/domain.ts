import { isDeepStrictEqual } from "node:util";
import type { MethodConstraints, MethodNode } from "../gom-htf/methods.js";
import { issueReserveAction } from "../scenarios/medicine.js";
import { confirmedStep, moveToNeighbor, stepAction, type Operation } from "../settlement/actions.js";
import type { AgentId, LocationId, SimAction, TaskId, WorldPredicate, WorldSnapshot, WorldState } from "../types.js";
import { applyAction, canApplyAction, canIssueReserve, findItemForTask, isPredicateSatisfied, taskRequiresItem } from "../world.js";

export interface SearchTask {
  actor: AgentId;
  taskId: TaskId;
  goal: WorldPredicate | { kind: "settlement"; operation: Operation };
  constraints: MethodConstraints;
}

export interface SearchState {
  world: WorldState;
  task: SearchTask;
  entrySatisfied: boolean;
  confirmed?: boolean;
}

// A stock operation is a one-use ID, not a chronological constraint. Two
// independent credits can also introduce stock fields in opposite orders.
export function stateKey({ world, task, entrySatisfied, confirmed }: SearchState,
                         visitedOnLeg?: ReadonlySet<LocationId>): string {
  const { tick, rules, agents, locations, items, tasks, facts, guildOrders } = world;
  const settlement = world.settlement && {
    ...world.settlement,
    appliedOperations: [...world.settlement.appliedOperations].sort(),
    stocks: Object.fromEntries(Object.entries(world.settlement.stocks).map(([owner, stock]) =>
      [owner, Object.entries(stock).sort()])),
  };
  return JSON.stringify([task, entrySatisfied, tick, rules, agents, locations, items, tasks, facts, guildOrders,
    world.playerRequest, settlement, confirmed, visitedOnLeg && [...visitedOnLeg].sort()]);
}

export function searchTaskForStep(taskId: TaskId, step: MethodNode): SearchTask {
  const { actor, constraints, action, locationId, itemId, recipientId } = step;
  if (!step.feasible) throw new Error(`Infeasible step: ${step.reason}`);
  let goal: SearchTask["goal"];
  if (step.operation) {
    goal = { kind: "settlement", operation: step.operation };
  } else if (action === "move" && locationId) {
    goal = { kind: "agentAt", locationId };
  } else if (action === "collect" && itemId) {
    goal = { kind: "hasItem", agentId: actor, itemId };
  } else if (action === "trade" && recipientId && itemId) {
    goal = { kind: "hasItem", agentId: recipientId, itemId };
  } else if (action === "complete") {
    goal = { kind: "taskStatus", taskId, status: "completed" };
  } else {
    throw new Error(`Expected a primitive step: ${step.name}`);
  }
  return { actor, taskId, goal, constraints };
}

// Keep the event counter for deterministic references, but never copy the simulation log.
function copyWorld(world: WorldSnapshot): WorldState {
  return structuredClone({ ...world, events: [] });
}

function holds(world: WorldSnapshot, actor: AgentId, predicates: readonly WorldPredicate[]): boolean {
  return predicates.every((predicate) => isPredicateSatisfied(predicate, world, actor));
}

export function createSearchState(world: WorldSnapshot, task: SearchTask): SearchState {
  // Entry conditions such as the starting location need not hold after the first move.
  const entrySatisfied = holds(world, task.actor, task.constraints.preconditions);
  return { world: copyWorld(world), task: structuredClone(task), entrySatisfied };
}

export function goalReached({ world, task, entrySatisfied, confirmed }: SearchState): boolean {
  return entrySatisfied && holds(world, task.actor, task.constraints.protectedFacts) &&
    (task.goal.kind === "settlement" ? !!confirmed : isPredicateSatisfied(task.goal, world, task.actor));
}

function withinLimits(state: SearchState, action: SimAction): boolean {
  const { world, task, entrySatisfied } = state;
  const { actor, taskId, constraints, goal } = task;
  if (!entrySatisfied || action.agentId !== actor || !constraints.allowedActions.includes(action.actionType)) return false;
  if (goal.kind === "agentAt" && goal.agentId && goal.agentId !== actor) return false;
  if (constraints.deadlineTick !== undefined && world.tick > constraints.deadlineTick) return false;
  if (!holds(world, actor, constraints.protectedFacts)) return false;
  if (goal.kind === "settlement") {
    return world.rules === "settlement" && action.taskId === taskId &&
      isDeepStrictEqual(action, stepAction(world, actor, taskId, goal.operation));
  }
  if (action.actionType === "trade") {
    if (goal.kind !== "hasItem" || goal.agentId !== action.targetAgentIds[0] || goal.itemId !== action.targetItemId) return false;
  } else if (action.taskId !== taskId || !["move", "collect", "complete"].includes(action.actionType)) return false;
  if (action.actionType === "collect" && goal.kind === "hasItem" && goal.itemId !== action.targetItemId) return false;
  for (const effect of action.effects) {
    const item = effect.kind === "completeTask" ? world.tasks[effect.taskId]?.requiredDoseId
      : "itemId" in effect ? effect.itemId : undefined;
    if (item && constraints.protectedItems.includes(item)) return false;
  }
  return true;
}

// Enumerate before validation so the solver can count rejected actions too.
export function actionOptions(state: SearchState): SimAction[] {
  const { world, task: { actor, taskId, goal, constraints } } = state;
  const agent = world.agents[actor];
  if (!agent || goalReached(state)) return [];
  if (world.rules === "settlement") {
    if (goal.kind === "settlement") {
      const action = stepAction(world, actor, taskId, goal.operation);
      return action && constraints.allowedActions.includes(action.actionType) ? [action] : [];
    }
    if (goal.kind !== "agentAt" || !constraints.allowedActions.includes("move")) return [];
    return world.locations[agent.locationId]!.neighbors.map(({ to }) => moveToNeighbor(world, actor, taskId, to));
  }
  const task = world.tasks[taskId];
  const actions: SimAction[] = [];
  const base = {
    agentId: actor, taskId, targetAgentIds: [], semanticTags: [], cost: 1,
    narrativeRisk: 0, expectedLiterals: [], preconditions: [],
  };
  const prefix = `gom-htf-${world.tick}-${actor}-${taskId}`;
  if (constraints.allowedActions.includes("move")) {
    const neighbors = world.locations[agent.locationId]!.neighbors.map((edge) => edge.to).sort();
    for (const to of neighbors) {
      actions.push({
        ...base, id: `${prefix}-move-${to}`, name: `Move to ${to}`, actionType: "move", taskType: "move",
        targetLocationId: to, preconditions: [{ kind: "agentAt", locationId: agent.locationId }],
        effects: [{ kind: "moveAgent", to }],
      });
    }
  }
  const itemId = task && taskRequiresItem(task) ? findItemForTask(task, world)?.id : undefined;
  if (itemId && constraints.allowedActions.includes("collect")) {
    actions.push({
      ...base, id: `${prefix}-collect`, name: `Collect ${itemId}`, actionType: "collect", taskType: "collect_resource",
      targetItemId: itemId, targetLocationId: world.items[itemId]!.locationId,
      effects: [{ kind: "transferItemToAgent", itemId }],
      preconditions: [{ kind: "agentAt", locationId: world.items[itemId]!.locationId ?? agent.locationId },
        { kind: "itemAvailable", itemId }],
    });
  }
  if (constraints.allowedActions.includes("trade") && goal.kind === "hasItem" && goal.agentId &&
      goal.itemId && canIssueReserve(world, actor, goal.itemId)) {
    actions.push(issueReserveAction(world, goal.agentId));
  }
  if (task && constraints.allowedActions.includes("complete")) {
    const preconditions: WorldPredicate[] = [{ kind: "taskStatus", taskId, status: "open" }];
    if (task.targetLocationId) preconditions.push({ kind: "agentAt", locationId: task.targetLocationId });
    if (itemId) preconditions.push({ kind: "hasItem", itemId });
    actions.push({
      ...base, id: `${prefix}-complete`, name: `Complete ${task.name}`, actionType: "complete", taskType: task.taskType,
      targetAgentIds: task.taskType === "feed_dependent" ? task.targetEntityIds : [],
      preconditions,
      effects: structuredClone(task.effects),
    });
  }
  return actions;
}

export function candidateActions(state: SearchState): SimAction[] {
  // A protected fact can be lost even when the action itself is legal.
  return actionOptions(state).filter((action) => state.task.constraints.protectedFacts.length
    ? transition(state, action) !== null
    : withinLimits(state, action) && canApplyAction(action, state.world).ok);
}

// One local step costs one tick. No other NPC turns or future scenario events are predicted.
export function transition(state: SearchState, action: SimAction): SearchState | null {
  if (!withinLimits(state, action)) return null;
  const world = copyWorld(state.world);
  const result = applyAction(action, world);
  if (!result.success || !holds(world, state.task.actor, state.task.constraints.protectedFacts)) return null;
  const operation = state.task.goal.kind === "settlement";
  if (operation && !confirmedStep(result)) return null;
  world.events.length = 0;
  world.tick++;
  return operation ? { ...state, world, confirmed: true } : { ...state, world };
}
