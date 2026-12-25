import { issueReserveAction } from "../scenarios/medicine.js";
import type { ActionResult, Agent, SimAction, WorldState } from "../types.js";
import { applyAction, canCollectAt, canIssueReserve, isPredicateSatisfied, makeEvent, shortestPath } from "../world.js";
import { traceSituations, type Situation } from "./situations.js";

const playerId = "player";
const reserveId = "dose-2";
const pharmacy = "loc-0";

export interface Intervention {
  situation: Situation;
  status: "refused" | "active" | "failed" | "delivered";
  reason?: string;
  results: ActionResult[];
}

export function createPlayer(locationId = pharmacy): Agent {
  return {
    id: playerId, kind: "agent", name: "Player", locationId, tags: ["player"], pluginData: {},
    inventory: [], roles: [], traits: [], skills: [], organizationMemberships: [], activeTasks: [], relations: {},
    stats: { stamina: 0, social: 0, cunning: 0, discipline: 0 },
    needs: { food: 0, wealth: 0, safety: 0, social: 0, duty: 0 },
    beliefs: { knownFacts: [], lastObservedTick: 0 },
  };
}

export function currentRequest(world: WorldState): Situation | undefined {
  if (world.rules !== "medicine" || world.playerRequest) return;
  return traceSituations(world.events).find((s) => s.tick === world.tick);
}

export function receiveRequest(world: WorldState, decision: "help" | "refuse",
                               situation = currentRequest(world)): Intervention | undefined {
  if (!situation) return;
  const { taskId, eventIds } = situation;
  if (decision === "refuse") return { situation, status: "refused", results: [] };
  const task = world.tasks[taskId];
  if (!task?.requiredDoseId || task.requiredDoseId === reserveId || !world.locations[pharmacy] ||
      Object.values(world.tasks).some((t) => t.requiredDoseId === reserveId && (t.status === "open" || t.status === "blocked"))) {
    return { situation, status: "failed", reason: "no_spare_dose", results: [] };
  }
  world.playerRequest = { playerId, taskId, reserveId };
  world.agents[playerId] = createPlayer();
  world.locations[pharmacy].agents.push(playerId);
  world.events.push(makeEvent(world, "player_request_accepted", task.name, playerId, undefined, taskId,
    { eventIds, reserveId, requesterId: situation.agentId }));
  return { situation, status: "active", results: [] };
}

// Recheck both legs each turn. The handover uses the storekeeper's turn.
function nextStep(world: WorldState, taskId: string): SimAction | string {
  const task = world.tasks[taskId];
  if (!task?.targetLocationId || (task.status !== "open" && task.status !== "blocked")) return "inactive_task";
  const player = world.agents[playerId]!;
  const dose = world.items[reserveId];
  if (!dose?.singleUse || dose.quantity !== 1) return "missing_reserve";
  const held = dose.ownerId === playerId;
  const keeper = !held && dose.ownerId ? world.agents[dose.ownerId] : undefined;
  if (!held && dose.ownerId && !canIssueReserve(world, dose.ownerId, reserveId)) return "reserve_unavailable";
  if (!isPredicateSatisfied({ kind: "itemAvailable", itemId: reserveId }, world, keeper?.id ?? playerId)) {
    return "reserve_unavailable";
  }
  const pickup = held ? player.locationId : keeper?.locationId ?? dose.locationId;
  if (!pickup) return "missing_reserve";
  if (!held && !keeper && !canCollectAt(world, playerId, pickup)) return "pickup_restricted";
  const approach = shortestPath(world, player.locationId, pickup);
  const delivery = shortestPath(world, pickup, task.targetLocationId);
  if (approach.at(-1) !== pickup || delivery.at(-1) !== task.targetLocationId) return "no_route";
  const moves = approach.length + delivery.length - 2;
  const finish = world.tick + moves + (held ? 0 : 1);
  if (task.deadlineTick !== undefined && finish > task.deadlineTick) return "deadline";

  const base = {
    id: `player-${world.tick}-${taskId}`, agentId: playerId, taskId, targetAgentIds: [],
    semanticTags: ["medicine"], preconditions: [], cost: 1, narrativeRisk: 0, expectedLiterals: [],
  };
  const to = held ? delivery[1] : approach[1];
  if (to) return { ...base, name: "Move", actionType: "move", taskType: "move",
    targetLocationId: to, effects: [{ kind: "moveAgent", to }] };
  if (held) return { ...base, name: "Deliver reserve", actionType: "complete", taskType: "deliver_item",
    targetItemId: reserveId, effects: [{ kind: "completeTask", taskId }] };
  if (keeper) return { ...issueReserveAction(world, playerId), taskId };
  return { ...base, name: "Collect reserve", actionType: "collect", taskType: "collect_resource",
    targetItemId: reserveId, effects: [{ kind: "transferItemToAgent", itemId: reserveId }] };
}

export function advanceIntervention(world: WorldState, intervention: Intervention): ActionResult | undefined {
  if (intervention.status !== "active" || intervention.results.at(-1)?.tick === world.tick) return;
  const action = nextStep(world, intervention.situation.taskId);
  if (typeof action === "string") {
    intervention.status = "failed";
    intervention.reason = action;
    return;
  }
  const result = applyAction(action, world);
  intervention.results.push(result);
  if (!result.success) {
    intervention.status = "failed";
    intervention.reason = result.reason;
  } else if (action.actionType === "complete") {
    intervention.status = "delivered";
  }
  return result;
}
