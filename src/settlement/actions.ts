import type { AgentId, SimAction, SimTask, WorldSnapshot } from "../types.js";
import { canApplyAction, isMeal, shortestPath, taskIsActive } from "../world.js";
import { productionAction } from "./production.js";

// Re-evaluate the shared pantry on every turn: the other parent may have acted first.
export function scriptedMealAction(world: WorldSnapshot, agentId: AgentId, task: SimTask): SimAction | undefined {
  const state = world.settlement;
  if (!state || !isMeal(task) || !taskIsActive(task, world, agentId)) return;
  const family = task.ownerId!;
  const { home, adults } = state.households[family]!;
  const { food = 0, grain = 0 } = state.stocks[family]!;
  const from = world.agents[agentId]!.locationId;
  const ready = state.nextHarvestTick[family]!;
  const base = {
    agentId, taskId: task.id, cost: 1, narrativeRisk: 0, expectedLiterals: [],
    preconditions: [{ kind: "agentAt" as const, locationId: from }],
  };
  let action: SimAction;
  if (from === home && food) {
    action = {
      ...base, id: `meal-${agentId}-${world.tick}`, name: task.name,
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
    const to = shortestPath(world, from, from === home ? "field" : home)[1];
    if (!to) return;
    action = {
      ...base, id: `move-${agentId}-${world.tick}`, name: `Перейти: ${from} → ${to}`,
      actionType: "move", taskType: "move", targetLocationId: to, targetAgentIds: [],
      semanticTags: ["movement"], effects: [{ kind: "moveAgent", to }],
    };
  }
  if (canApplyAction(action, world).ok) return action;
}
