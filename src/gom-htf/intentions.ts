import type { ActionResult, AgentId, ItemId, SimAction, TaskId, WorldSnapshot } from "../types.js";
import { canApplyAction, medicineObstacle } from "../world.js";
import { rankGoals, type RankedGoal } from "./goals.js";
import { confirmedStep } from "../settlement/actions.js";

export interface Intention {
  goal: RankedGoal;
  status: "ready" | "executing" | "blocked" | "completed" | "failed";
  reason?: string;
  promisedItemId?: ItemId;
  method?: string;
  completedSteps: { tick: number; actionId: string; type: SimAction["actionType"] }[];
}

export interface IntentionState {
  agentId: AgentId;
  intentions: Record<TaskId, Intention>;
  lastActionTick?: number;
  pending?: { taskId: TaskId; actionId: string };
  lastTaskId?: TaskId;
  cause?: string;
}

export function createIntentions(agentId: AgentId): IntentionState {
  return { agentId, intentions: {} };
}

function refresh(state: IntentionState, world: WorldSnapshot): Intention[] {
  const { goals } = rankGoals(world, state.agentId);
  const active = new Set(goals.map((goal) => goal.taskId));
  for (const [id, intention] of Object.entries(state.intentions)) {
    if (active.has(id)) continue;
    intention.status = world.tasks[id]?.status === "completed" ? "completed" : "failed";
    delete intention.promisedItemId;
    intention.reason = intention.status === "failed" ? world.settlement?.orders[id]?.status : undefined;
  }
  return goals.map((goal) => {
    const intention = state.intentions[goal.taskId] ??= { goal, status: "ready", completedSteps: [] };
    intention.goal = goal;
    intention.status = goal.available ? "ready" : "blocked";
    intention.reason = goal.available ? undefined : goal.blockedReason ??
      ((world.rules === "medicine" && medicineObstacle(world.tasks[goal.taskId]!, world, state.agentId)) || "task_unavailable");
    // A promise belongs to this NPC's intentions, not to the world's item reservations.
    if (goal.source === "guild") intention.promisedItemId = world.guildOrders[goal.taskId]!.doseId;
    return intention;
  });
}

type NextStep = (intention: Readonly<Intention>, protectedItems: ReadonlySet<ItemId>) => SimAction | null;

export function selectIntentionAction(state: IntentionState, world: WorldSnapshot, nextStep: NextStep): SimAction | null {
  if (state.pending || state.lastActionTick === world.tick) return null;
  const ranked = refresh(state, world);
  for (const intention of ranked) {
    if (intention.status !== "ready") continue;
    const taskId = intention.goal.taskId;
    const protectedItems = new Set<ItemId>();
    for (const other of ranked) {
      if (other !== intention && other.promisedItemId) protectedItems.add(other.promisedItemId);
    }
    const dose = world.tasks[taskId]?.requiredDoseId;
    if (dose && protectedItems.has(dose)) {
      intention.status = "blocked";
      intention.reason = "item_promised";
      continue;
    }
    const action = nextStep(intention, protectedItems);
    if (!action || action.actionType === "wait") {
      intention.status = "blocked";
      intention.reason = "no_step";
      continue;
    }
    if (action.agentId !== state.agentId || action.taskId !== taskId) {
      throw new Error("Action does not belong to the selected intention");
    }
    if (action.effects.some((effect) => "itemId" in effect && protectedItems.has(effect.itemId))) {
      intention.status = "blocked";
      intention.reason = "item_promised";
      continue;
    }
    const check = canApplyAction(action, world);
    if (!check.ok) {
      intention.status = "blocked";
      intention.reason = check.reason;
      continue;
    }
    intention.status = "executing";
    state.pending = { taskId, actionId: action.id };
    state.lastActionTick = world.tick;
    if (world.rules === "settlement") state.lastTaskId = taskId;
    return action;
  }
  return null;
}

export function recordIntentionResult(state: IntentionState, result: ActionResult, world?: WorldSnapshot): void {
  const { pending } = state;
  const { action, tick } = result;
  if (!pending || tick !== state.lastActionTick || action.id !== pending.actionId ||
      action.agentId !== state.agentId || action.taskId !== pending.taskId) {
    throw new Error("Unexpected intention result");
  }
  delete state.pending;
  const intention = state.intentions[pending.taskId]!;
  if (!result.success || (world?.rules === "settlement" && !confirmedStep(result))) {
    intention.status = "blocked";
    intention.reason = result.reason ?? "unconfirmed_step";
    return;
  }
  intention.completedSteps.push({ tick, actionId: action.id, type: action.actionType });
  intention.status = "ready";
  if (world?.rules === "settlement") {
    const task = world.tasks[pending.taskId];
    if (task?.status === "failed") {
      intention.status = "failed";
      intention.reason = world.settlement!.orders[pending.taskId]?.status;
    } else if (task?.status === "completed") intention.status = "completed";
    return;
  }
  if (action.actionType === "collect" && action.targetItemId) intention.promisedItemId = action.targetItemId;
  if (result.events.some((event) => event.type === "task_completed" && event.taskId === pending.taskId)) {
    intention.status = "completed";
    delete intention.promisedItemId;
  }
}
