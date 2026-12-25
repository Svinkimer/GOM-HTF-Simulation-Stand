import type { ActionResult, AgentId, LocationId, SimAction, SimTask, TaskId, WorldSnapshot } from "../types.js";
import { shortestPath } from "../world.js";
import { productionAction, type Recipe } from "./production.js";
import { orderId, type OrderEffect, type OrderRequest } from "./orders.js";
import { civicSteps, type CivicEffect, type CivicStep } from "./civic.js";

export type Operation = CivicEffect | OrderEffect | { kind: "production"; recipe: Recipe } | { kind: "meal" };
export type SettlementStep = Operation | { kind: "travel"; to: LocationId };

// A method ends at the next handover of responsibility. It never contains a partner's action.
export interface LocalMethod {
  name: string;
  taskId: TaskId;
  steps: SettlementStep[];
  waitFor?: AgentId;
}

export function offerMethod(world: WorldSnapshot, actor: AgentId, request: OrderRequest): LocalMethod {
  return {
    name: `offer_${request.kind}_${request.resource}`, taskId: orderId(world, actor, request),
    steps: [{ kind: "order", step: "offer", request }], waitFor: request.executorId,
  };
}

export function civicAction(world: WorldSnapshot, agentId: AgentId, taskId: TaskId, step: CivicStep, targetId?: string): SimAction {
  return {
    id: `${taskId}-${step}-${targetId ?? ""}-${agentId}-${world.tick}`, agentId, taskId, name: civicSteps[step],
    actionType: "work", taskType: step, targetAgentIds: targetId && world.agents[targetId] ? [targetId] : [],
    semanticTags: ["civic"], cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [],
    effects: [{ kind: "civic", step, targetId }],
  };
}

export function offerAction(world: WorldSnapshot, issuerId: AgentId, request: OrderRequest): SimAction {
  const id = orderId(world, issuerId, request);
  return {
    id: `${id}-offer`, agentId: issuerId, taskId: id, name: `Предложить: ${request.resource}`,
    actionType: "social", taskType: "order_offer", targetAgentIds: [request.executorId],
    semanticTags: ["order", request.resource], cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [],
    effects: [{ kind: "order", step: "offer", request: structuredClone(request) }],
  };
}

export function orderAction(world: WorldSnapshot, agentId: AgentId, id: TaskId,
                            step: Exclude<OrderEffect["step"], "offer">): SimAction {
  const order = world.settlement!.orders[id]!;
  const name = { accept: "Принять", refuse: "Отказаться", deliver: "Передать" }[step];
  return {
    id: `${id}-${step}-${world.tick}`, agentId, taskId: id, name: `${name}: ${order.resource}`,
    actionType: step === "deliver" ? "trade" : "social", taskType: `order_${step}`,
    targetAgentIds: [step === "deliver" ? order.recipientId : order.issuerId], targetLocationId: order.locationId,
    semanticTags: ["order", order.resource], cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [],
    effects: [{ kind: "order", step, orderId: id }],
  };
}

export function moveStep(world: WorldSnapshot, agentId: AgentId, taskId: TaskId, destination: LocationId): SimAction | undefined {
  const from = world.agents[agentId]!.locationId;
  const to = shortestPath(world, from, destination)[1];
  if (to) return moveToNeighbor(world, agentId, taskId, to);
}

export function moveToNeighbor(world: WorldSnapshot, agentId: AgentId, taskId: TaskId, to: LocationId): SimAction {
  const from = world.agents[agentId]!.locationId;
  return {
    id: `move-${agentId}-${world.tick}-${taskId}-${to}`, agentId, taskId, name: `Перейти: ${from} → ${to}`,
    actionType: "move", taskType: "move", targetLocationId: to, targetAgentIds: [],
    cost: 1, narrativeRisk: 0, expectedLiterals: [], semanticTags: ["movement"],
    preconditions: [{ kind: "agentAt", locationId: from }], effects: [{ kind: "moveAgent", to }],
  };
}

function mealAction(world: WorldSnapshot, agentId: AgentId, task: SimTask): SimAction {
  const home = task.targetLocationId!;
  return {
    agentId, taskId: task.id, id: `meal-${agentId}-${world.tick}-${task.id}`, name: task.name,
    cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [{ kind: "agentAt", locationId: home }],
    actionType: "complete", taskType: task.taskType, targetLocationId: home,
    targetAgentIds: task.targetEntityIds.filter((id) => id !== agentId),
    semanticTags: [...task.semanticTags], effects: structuredClone(task.effects),
  };
}

// Bind a method to the current tick, not to the tick when its route was proposed.
export function stepAction(world: WorldSnapshot, actor: AgentId, taskId: TaskId, step: SettlementStep): SimAction | undefined {
  switch (step.kind) {
    case "travel": return moveStep(world, actor, taskId, step.to);
    case "meal": return mealAction(world, actor, world.tasks[taskId]!);
    case "production": return productionAction(world, actor, step.recipe, taskId);
    case "civic": return civicAction(world, actor, taskId, step.step, step.targetId);
    case "order": return step.step === "offer" ? offerAction(world, actor, step.request)
      : orderAction(world, actor, step.orderId, step.step);
  }
}

// An attempted action is not evidence that the promised stock or phase changed.
export function confirmedStep({ action, success, events }: ActionResult): boolean {
  if (!success) return false;
  const effect = action.effects[0];
  return events.some((event) => {
    if (event.actionId !== action.id || event.taskId !== action.taskId || event.agentId !== action.agentId) return false;
    switch (effect?.kind) {
      case "production": return event.type === "stock_changed" && event.payload.recipe === effect.recipe;
      case "civic": return event.payload.step === effect.step && event.payload.targetId === effect.targetId;
      case "order": return event.payload.status ===
        { offer: "offered", accept: "accepted", refuse: "refused", deliver: "fulfilled" }[effect.step];
      case "moveAgent": return event.type === "agent_moved";
      case "stockOperation": return event.type === "task_completed";
      default: return false;
    }
  });
}
