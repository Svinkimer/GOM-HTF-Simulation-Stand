import type { ActionType, AgentId, ItemId, LocationId, RoleId, TaskId, WorldPredicate, WorldSnapshot } from "../types.js";
import { canCollectAt, canIssueReserve, findItemForTask, hardDeadline, isPredicateSatisfied, shortestPath, taskRequiresItem } from "../world.js";
import type { RankedGoal } from "./goals.js";

export interface MethodConstraints {
  preconditions: readonly WorldPredicate[];
  protectedFacts: readonly WorldPredicate[];
  protectedItems: readonly ItemId[];
  allowedActions: readonly ActionType[];
  deadlineTick?: number;
}

export interface MethodNode {
  name: string;
  actor: AgentId;
  constraints: MethodConstraints;
  children: MethodNode[];
  ticks: number;
  feasible: boolean;
  reason?: string;
  locationId?: LocationId;
  itemId?: ItemId;
  recipientId?: AgentId;
  action?: ActionType;
}

export interface MethodTrace extends MethodNode {
  tick: number;
  roleId: RoleId;
  taskId: TaskId;
}

function conditionsHold(world: WorldSnapshot, actor: AgentId, limits: MethodConstraints): boolean {
  return [...limits.preconditions, ...limits.protectedFacts].every((p) => isPredicateSatisfied(p, world, actor));
}

function node(name: string, actor: AgentId, constraints: MethodConstraints, children: MethodNode[] = [],
              reason?: string): MethodNode {
  const failure = reason ?? children.find((child) => !child.feasible)?.reason;
  return { name, actor, constraints, children, ticks: children.reduce((n, child) => n + child.ticks, 0),
    feasible: !failure, reason: failure };
}

// Each primitive inherits its parent's limits and adds its own entry conditions.
function step(name: string, actor: AgentId, parent: MethodConstraints, action: ActionType,
              locationId: LocationId, ticks: number, conditions: WorldPredicate[], itemId?: ItemId): MethodNode {
  const allowedActions = parent.allowedActions.filter((candidate) => candidate === action);
  const constraints = { ...parent, preconditions: [...parent.preconditions, ...conditions], allowedActions };
  const reason = allowedActions.length ? undefined : "action_forbidden";
  return { ...node(name, actor, constraints, [], reason), action, locationId, ticks, itemId };
}

function travel(world: WorldSnapshot, actor: AgentId, limits: MethodConstraints, from: LocationId, to: LocationId) {
  if (from === to) return [];
  if (limits.protectedFacts.some((p) => p.kind === "agentAt" && (p.agentId ?? actor) === actor)) {
    return [node("travel", actor, limits, [], "protected_location")];
  }
  const path = shortestPath(world, from, to);
  if (path.at(-1) !== to) return [node("travel", actor, limits, [], "no_route")];
  return [step("travel", actor, limits, "move", to, path.length - 1, [{ kind: "agentAt", agentId: actor, locationId: from }])];
}

function checkDeadline(world: WorldSnapshot, tree: MethodNode): MethodNode {
  const deadline = tree.constraints.deadlineTick;
  if (tree.feasible && deadline !== undefined && world.tick + tree.ticks - 1 > deadline) {
    return { ...tree, feasible: false, reason: "deadline" };
  }
  return tree;
}

function protectedDose(limits: MethodConstraints, id: ItemId) {
  return limits.protectedItems.includes(id) || limits.protectedFacts.some((fact) =>
    (fact.kind === "hasItem" || fact.kind === "itemAvailable") && fact.itemId === id);
}

// The warehouse counter is independent of permission to take stock off the shelf.
export function acquireDose(world: WorldSnapshot, actor: AgentId, id: ItemId, limits: MethodConstraints): MethodNode {
  const item = world.items[id];
  if (!item?.singleUse || item.quantity !== 1 || !world.agents[actor]) {
    return { ...node("acquire", actor, limits, [], "missing_dose"), itemId: id };
  }
  return acquireItem(world, actor, id, limits);
}

function acquireItem(world: WorldSnapshot, actor: AgentId, id: ItemId, limits: MethodConstraints): MethodNode {
  const agent = world.agents[actor];
  const item = world.items[id];
  const reject = (reason: string) => ({ ...node("acquire", actor, limits, [], reason), itemId: id });
  if (!agent || !item) return reject("missing_item");
  if (!conditionsHold(world, actor, limits)) return reject("precondition");
  if (protectedDose(limits, id)) return reject("item_promised");
  if (item.ownerId === actor && agent.inventory.includes(id)) {
    return { ...node("already_held", actor, limits), locationId: agent.locationId, itemId: id };
  }

  const keeper = item.ownerId ? world.agents[item.ownerId] : undefined;
  const locationId = keeper?.locationId ?? item.locationId;
  if (!locationId || !world.locations[locationId]) return reject("missing_location");
  if (!isPredicateSatisfied({ kind: "itemAvailable", itemId: id }, world, keeper?.id ?? actor)) {
    return reject("dose_unavailable");
  }
  const steps = travel(world, actor, limits, agent.locationId, locationId);
  const present: WorldPredicate = { kind: "agentAt", agentId: actor, locationId };
  if (keeper) {
    if (!canIssueReserve(world, keeper.id, id)) return reject("dose_unavailable");
    const issue = step("issue", keeper.id, limits, "trade", locationId, 1, [
      present, { kind: "agentAt", agentId: keeper.id, locationId },
      { kind: "hasItem", agentId: keeper.id, itemId: id },
    ], id);
    steps.push({ ...issue, recipientId: actor });
  } else {
    if (!canCollectAt(world, actor, locationId)) return reject("pickup_restricted");
    steps.push(step("collect", actor, limits, "collect", locationId, 1,
      [present, { kind: "itemAvailable", itemId: id }], id));
  }
  const method = node(keeper ? "storekeeper_issue" : "direct_pickup", actor, limits, steps);
  return checkDeadline(world, { ...method, itemId: id, locationId });
}

export function decomposeGoal(
  world: WorldSnapshot, actor: AgentId, goal: RankedGoal,
  options: Partial<MethodConstraints> = {}, journal?: MethodTrace[],
): MethodTrace {
  const task = world.tasks[goal.taskId];
  const agent = world.agents[actor];
  const actions: ActionType[] = ["move", "collect", "trade", "complete"];
  const deadline = Math.min((task && hardDeadline(task)) ?? Infinity, options.deadlineTick ?? Infinity);
  const limits: MethodConstraints = {
    preconditions: [...(task?.preconditions ?? []), ...(options.preconditions ?? [])],
    protectedFacts: options.protectedFacts ?? [],
    protectedItems: options.protectedItems ?? [],
    allowedActions: actions.filter((action) => !options.allowedActions || options.allowedActions.includes(action)),
    deadlineTick: Number.isFinite(deadline) ? deadline : undefined,
  };
  const method = world.rules !== "medicine" ? "perform_task"
    : goal.source === "family" ? "family_care" : "deliver_medicine";
  const trace = (children: MethodNode[], reason?: string): MethodTrace => {
    const result = {
      tick: world.tick, roleId: goal.roleId, taskId: goal.taskId,
      ...checkDeadline(world, node(method, actor, limits, children, reason)),
    };
    journal?.push(structuredClone(result));
    return result;
  };
  if (!task || !agent || !task.assignedAgentIds.includes(actor) || !agent.roles.some((r) => r.id === goal.roleId)) {
    return trace([], "wrong_role");
  }
  if (!task.targetLocationId || !world.locations[task.targetLocationId]) return trace([], "missing_destination");
  if (task.status === "completed" || task.status === "failed") return trace([], "inactive_task");
  if (task.dependencies.some((id) => world.tasks[id]?.status !== "completed")) return trace([], "dependency");
  if (!conditionsHold(world, actor, limits)) return trace([], "precondition");
  if (limits.protectedFacts.some((p) => p.kind === "taskStatus" && p.taskId === task.id)) {
    return trace([], "protected_task");
  }
  const steps: MethodNode[] = [];
  let from = agent.locationId;
  const to = task.targetLocationId;
  const finish: WorldPredicate[] = [{ kind: "agentAt", agentId: actor, locationId: to }];
  const itemId = task.requiredDoseId ?? (taskRequiresItem(task) ? findItemForTask(task, world)?.id : undefined);
  if (itemId) {
    const acquire = task.requiredDoseId ? acquireDose : acquireItem;
    const acquisition = acquire(world, actor, itemId, limits);
    steps.push(acquisition);
    if (!acquisition.feasible) return trace(steps);
    from = acquisition.locationId!;
    finish.push({ kind: "hasItem", agentId: actor, itemId });
  } else if (method === "deliver_medicine") return trace([], "missing_dose");
  else if (taskRequiresItem(task)) return trace([], "missing_item");
  if (task.status === "blocked") return trace(steps, "task_blocked");
  steps.push(...travel(world, actor, limits, from, to));
  const name = method === "perform_task" ? "complete" : method === "family_care" ? "care" : "deliver";
  steps.push(step(name, actor, limits, "complete", to, 1, finish, itemId));
  return trace(steps);
}
