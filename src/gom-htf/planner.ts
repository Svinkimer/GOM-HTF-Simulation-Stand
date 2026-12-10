import { bfs, type SearchMode, type SearchResult } from "../search/bfs.js";
import { createSearchState, goalReached, searchTaskForStep, transition } from "../search/domain.js";
import type { AgentId, AiPlan, ItemId, SimAction, TaskId, WorldSnapshot } from "../types.js";
import { canApplyAction, medicineObstacle } from "../world.js";
import { rankGoals, type RankedGoal } from "./goals.js";
import { decomposeGoal, type MethodNode, type MethodTrace } from "./methods.js";

export const defaultSearchLimits = { maxDepth: 16, maxExpansions: 256 };

export interface PlanningTrace {
  replan?: { previousPlanId: string; tick: number; reason: string };
  goals: RankedGoal[];
  methods: MethodTrace[];
  searches: (Omit<SearchResult, "plan"> & { taskId: TaskId; step: string; mode: SearchMode })[];
  rejected: { taskId: TaskId; reason: string }[];
  reason?: string;
}

export function continuationError(plan: AiPlan, world: WorldSnapshot, nextTick: number): string | undefined {
  const next = plan.actions[0];
  if (!next) return;
  const task = plan.goalTaskId && world.tasks[plan.goalTaskId];
  if (task && task.status === "blocked" && world.rules === "medicine") {
    return medicineObstacle(task, world, plan.agentId) ?? "task_blocked";
  }
  if (!task || task.status !== "open") return "inactive_task";
  if (task.deadlineTick !== undefined && nextTick + plan.actions.length - 1 > task.deadlineTick) return "deadline";

  // A move may still be legal even though the pickup at the end of the route is obsolete.
  const pickup = plan.actions.find((action) => action.actionType === "collect");
  if (pickup?.targetItemId) {
    const item = world.items[pickup.targetItemId];
    if (!item || item.ownerId || (item.singleUse && !item.quantity)) return "item_unavailable";
    if (item.locationId !== pickup.targetLocationId) return "resource_shifted";
  }
  const check = canApplyAction(next, world);
  if (!check.ok) return check.reason;
}

// Ignore the ticking urgency score while the same obstacles prevent every goal.
export function refusalKey(world: WorldSnapshot, actor: AgentId): string {
  const goals = rankGoals(world, actor).goals.map(({ taskId, available, deadlineTick }) => {
    const task = world.tasks[taskId]!;
    const item = task.requiredDoseId ? world.items[task.requiredDoseId] : undefined;
    return [taskId, available, deadlineTick, task.targetLocationId, item?.locationId, item?.ownerId,
      medicineObstacle(task, world, actor)];
  });
  return JSON.stringify([world.agents[actor]!.locationId, goals]);
}

function primitives(node: MethodNode): MethodNode[] {
  return node.action ? [node] : node.children.flatMap(primitives);
}

// Each search starts where the previous primitive finished, on a private copy.
export function planGoal(world: WorldSnapshot, actor: AgentId, goal: RankedGoal,
                         protectedItems: ReadonlySet<ItemId>, trace: PlanningTrace, mode: SearchMode = "bfs",
                         limits = defaultSearchLimits): SimAction[] {
  const tree = decomposeGoal(world, actor, goal, { protectedItems: [...protectedItems] }, trace.methods);
  const reject = (reason: string) => {
    trace.rejected.push({ taskId: goal.taskId, reason });
    return [];
  };
  if (!tree.feasible) return reject(tree.reason ?? "no_method");
  const actions: SimAction[] = [];
  let current = world;
  for (const step of primitives(tree)) {
    if (step.actor !== actor) return reject("requires_other_actor");
    let state = createSearchState(current, searchTaskForStep(goal.taskId, step));
    const { plan, status, stats } = bfs(state, limits, mode);
    trace.searches.push({ taskId: goal.taskId, step: step.name, mode, status, stats });
    if (status !== "found" && status !== "already_satisfied") return reject(status);
    for (const action of plan) {
      const next = transition(state, action);
      if (!next) return reject("invalid_step");
      state = next;
      actions.push(action);
    }
    if (!goalReached(state)) return reject("subgoal_not_reached");
    current = state.world;
  }
  if (!actions.length || current.tasks[goal.taskId]?.status !== "completed") return reject("goal_not_reached");
  return actions;
}
