import { bfs, type SearchResult } from "../search/bfs.js";
import { createSearchState, goalReached, searchTaskForStep, transition } from "../search/domain.js";
import type { AgentId, ItemId, SimAction, TaskId, WorldSnapshot } from "../types.js";
import type { RankedGoal } from "./goals.js";
import { decomposeGoal, type MethodNode, type MethodTrace } from "./methods.js";

export interface PlanningTrace {
  goals: RankedGoal[];
  methods: MethodTrace[];
  searches: (Omit<SearchResult, "plan"> & { taskId: TaskId; step: string })[];
  rejected: { taskId: TaskId; reason: string }[];
  reason?: string;
}

function primitives(node: MethodNode): MethodNode[] {
  return node.action ? [node] : node.children.flatMap(primitives);
}

// Each search starts where the previous primitive finished, on a private copy.
export function planGoal(world: WorldSnapshot, actor: AgentId, goal: RankedGoal,
                         protectedItems: ReadonlySet<ItemId>, trace: PlanningTrace): SimAction[] {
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
    const { plan, status, stats } = bfs(state, { maxDepth: 16, maxExpansions: 256 });
    trace.searches.push({ taskId: goal.taskId, step: step.name, status, stats });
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
