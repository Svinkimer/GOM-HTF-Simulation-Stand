import type { AgentId, LocationId, SimAction, SimTask, TaskId, WorldSnapshot } from "../types.js";
import { canApplyAction, isMeal, shortestPath, taskIsActive } from "../world.js";
import { productionAction } from "./production.js";
import { orderId, type OrderEffect, type OrderRequest } from "./orders.js";
import { availableStock } from "./stock.js";
import { civicSteps, type CivicStep } from "./civic.js";

export function civicAction(world: WorldSnapshot, agentId: AgentId, taskId: TaskId, step: CivicStep, targetId?: string): SimAction {
  return {
    id: `${taskId}-${step}-${agentId}-${world.tick}`, agentId, taskId, name: civicSteps[step],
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
  if (!to) return;
  return {
    id: `move-${agentId}-${world.tick}`, agentId, taskId, name: `Перейти: ${from} → ${to}`,
    actionType: "move", taskType: "move", targetLocationId: to, targetAgentIds: [],
    cost: 1, narrativeRisk: 0, expectedLiterals: [], semanticTags: ["movement"],
    preconditions: [{ kind: "agentAt", locationId: from }], effects: [{ kind: "moveAgent", to }],
  };
}

// Re-evaluate the shared pantry on every turn: the other parent may have acted first.
export function scriptedMealAction(world: WorldSnapshot, agentId: AgentId, task: SimTask): SimAction | undefined {
  const state = world.settlement;
  if (!state || !isMeal(task) || !taskIsActive(task, world, agentId)) return;
  const family = task.ownerId!;
  const { home, adults } = state.households[family]!;
  const food = availableStock(world, family, "food"), grain = availableStock(world, family, "grain");
  const from = world.agents[agentId]!.locationId;
  const ready = state.nextHarvestTick[family]!;
  let action: SimAction | undefined;
  if (from === home && food) {
    action = {
      agentId, taskId: task.id, id: `meal-${agentId}-${world.tick}`, name: task.name,
      cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [{ kind: "agentAt", locationId: from }],
      actionType: "complete", taskType: task.taskType, targetLocationId: home,
      targetAgentIds: task.targetEntityIds.filter((id) => id !== agentId),
      semanticTags: task.semanticTags, effects: structuredClone(task.effects),
    };
  } else if (from === home && grain) {
    action = productionAction(world, agentId, "cook", task.id);
  } else if (from === "field" && !food && !grain && world.tick >= ready) {
    action = productionAction(world, agentId, "harvest", task.id);
  } else {
    if (from === home && (world.tick + 1 < ready || adults.some((id) => world.agents[id]!.locationId === "field"))) {
      return;
    }
    action = moveStep(world, agentId, task.id, from === home ? "field" : home);
  }
  if (action && canApplyAction(action, world).ok) return action;
}
