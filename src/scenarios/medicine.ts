import { makeEvent } from "../events.js";
import type { Rng } from "../random.js";
import type { ScenarioBuildOptions, ScenarioBuildResult } from "../scenario.js";
import { acceptGuildDelivery, offerGuildDelivery } from "../social.js";
import type { AgentId, SimAction, SimTask, SupplyShift, WorldEvent, WorldState } from "../types.js";
import { isPredicateSatisfied, moveAgent, transferItemToAgent } from "../world.js";

type BaseWorld = (options: ScenarioBuildOptions, id: string) => ScenarioBuildResult & { rng: Rng };
type Variant = "control" | "shortage" | "disruption" | "storekeeper";
const places = ["Pharmacy", "Infirmary", "Family home", "Reserve warehouse", "Market", "Watch post"];

function placeDose(world: WorldState, id: string, locationId: string): void {
  world.items[id] = {
    id, kind: "item", name: "Medicine dose", tags: ["medicine"], pluginData: {},
    locationId, portable: true, singleUse: true, quantity: 1, state: { durability: 100 },
    affordances: [{ actionType: "collect", taskType: "collect_resource", effectWeight: 1 }],
    requiredSkills: [], effects: [],
  };
  world.locations[locationId]!.items.push(id);
}

function addPersonalGoal(world: WorldState, agentId: string, id: string, name: string,
                         destination: string, goal: { doseId: string; deadlineTick: number } | { relativeId: string }): void {
  const needsDose = "doseId" in goal;
  const target = needsDose ? goal.doseId : goal.relativeId;
  const task: SimTask = {
    id, kind: "task", name, tags: ["personal"], pluginData: {}, taskKind: "goal",
    taskType: needsDose ? "deliver_item" : "help_ally", ownerId: agentId, assignedAgentIds: [agentId],
    targetLocationId: destination, targetEntityIds: [target], priority: needsDose ? 9 : 6,
    goal: { kind: "taskStatus", taskId: id, status: "completed" },
    effects: [{ kind: "completeTask", taskId: id }], dependencies: [], preconditions: [],
    status: "open", semanticTags: needsDose ? ["medicine"] : ["family"],
  };
  if (needsDose) {
    task.requiredDoseId = target;
    task.deadlineTick = goal.deadlineTick;
  }
  world.tasks[id] = task;
  world.agents[agentId]!.activeTasks.push(id);
  world.locations[destination]!.tasks.push(id);
}

function updateDeliveries(world: WorldState): WorldEvent[] {
  const events: WorldEvent[] = [];
  for (const task of Object.values(world.tasks)) {
    const itemId = task.requiredDoseId;
    if (!itemId || (task.status !== "open" && task.status !== "blocked")) continue;
    const agentId = task.assignedAgentIds[0]!;
    const available = isPredicateSatisfied({ kind: "itemAvailable", itemId }, world, agentId);
    const status = available ? "open" : "blocked";
    if (task.status === status) continue;
    task.status = status;
    events.push(makeEvent(world, available ? "task_unblocked" : "task_blocked", task.name,
      agentId, undefined, task.id, { itemId }));
  }
  return events;
}

function advanceSupply(world: WorldState, schedule: SupplyShift[]): WorldEvent[] {
  const events: WorldEvent[] = [];
  for (const shift of schedule) {
    if (shift.tick !== world.tick) continue;
    const { itemId, from, to } = shift;
    const item = world.items[itemId];
    if (!item || item.locationId !== from || item.ownerId || !item.quantity) continue;
    const origin = world.locations[from]!;
    origin.items = origin.items.filter((id) => id !== itemId);
    world.locations[to]!.items.push(itemId);
    item.locationId = to;
    delete item.state.reservedBy;
    events.push(makeEvent(world, "resource_shifted", `${itemId} moved from ${from} to ${to}`,
      undefined, undefined, undefined, { itemId, from, to }));
  }
  return events.concat(updateDeliveries(world));
}

export function issueReserveAction(world: WorldState, recipientId: AgentId): SimAction {
  const keeper = Object.values(world.agents).find((agent) => agent.roles.some((role) => role.id === "storekeeper"));
  if (!keeper) throw new Error("No storekeeper in this scenario");
  return {
    id: `issue-reserve-${world.tick}-${recipientId}`, agentId: keeper.id, name: "Issue reserve dose",
    actionType: "trade", taskType: "issue_reserve", targetAgentIds: [recipientId], targetItemId: "dose-2",
    semanticTags: ["medicine"], cost: 1, narrativeRisk: 0, expectedLiterals: [],
    preconditions: [
      { kind: "agentAt", locationId: "loc-3" },
      { kind: "hasItem", itemId: "dose-2" },
    ],
    effects: [{ kind: "transferItemToAgent", agentId: recipientId, itemId: "dose-2" }],
  };
}

export function medicineScenario(variant: Variant, createBase: BaseWorld) {
  return (options: ScenarioBuildOptions): ScenarioBuildResult => {
    const guarded = variant === "storekeeper";
    const shared = variant === "shortage" || guarded;
    const { config, world, rng } = createBase(
      { ...options, agentCount: guarded ? 5 : 4, locationCount: places.length }, `medicine-${variant}`,
    );
    // Keep only the ring roads. The reserve is three moves from the pharmacy.
    places.forEach((name, i) => {
      const location = world.locations[`loc-${i}`]!;
      location.name = name;
      location.tags = [name.toLowerCase().replaceAll(" ", "-")];
      location.neighbors = location.neighbors.filter((edge) => edge.cost === 1);
    });
    const rival = world.agents["agent-0"]!;
    const healer = world.agents["agent-1"]!;
    const relative = world.agents["agent-2"]!;
    const issuer = world.agents["agent-3"]!;
    rival.name = "Watchman";
    healer.name = "Healer";
    healer.skills = ["medicine"];
    healer.roles = [{ id: "healer", name: "Healer", priority: 8 }, { id: "family", name: "Relative", priority: 6 }];
    relative.name = "Sick relative";
    issuer.name = "Guild representative";
    issuer.relations[healer.id]!.trust = rng.int(4, 8);
    moveAgent(world, issuer.id, "loc-1");
    const healerNearby = rng.int(0, 1) === 1;
    moveAgent(world, healer.id, healerNearby ? "loc-0" : "loc-1");
    moveAgent(world, rival.id, healerNearby ? "loc-5" : "loc-0");

    placeDose(world, "dose-1", "loc-0");
    placeDose(world, "dose-2", shared ? "loc-3" : "loc-0");
    const deadlineTick = rng.int(12, 16);
    const schedule: SupplyShift[] = [];
    if (variant === "disruption") {
      // Two moves to the pharmacy even for a planner that starts moving at tick zero.
      moveAgent(world, healer.id, healerNearby ? "loc-2" : "loc-4");
      schedule.push({ tick: rng.int(1, 2), itemId: "dose-1", from: "loc-0", to: "loc-3" });
    }
    if (guarded) {
      const keeper = world.agents["agent-4"]!;
      keeper.name = "Storekeeper";
      keeper.roles = [{ id: "storekeeper", name: keeper.name, priority: 8 }];
      moveAgent(world, keeper.id, "loc-3");
      if (!transferItemToAgent(world, "dose-2", keeper.id)) throw new Error("Cannot stock the reserve");
    }
    const order = offerGuildDelivery(world, {
      id: "guild-delivery", guildId: "org-guild", issuerId: issuer.id, destinationId: "loc-1",
      doseId: "dose-1", deadlineTick, requiredSkill: "medicine", minimumTrust: 3, priority: 9,
    });
    if (!order.courierId) throw new Error("No eligible guild courier");
    acceptGuildDelivery(world, order.id, order.courierId);
    addPersonalGoal(world, healer.id, "family-care", "Care for a sick relative", "loc-2", { relativeId: relative.id });
    addPersonalGoal(world, rival.id, "watch-delivery", "Bring medicine to the watch post", "loc-5",
      { doseId: shared ? "dose-1" : "dose-2", deadlineTick });
    return {
      config, world,
      initialConditions: structuredClone({ world, schedule }),
      onTick: (state) => advanceSupply(state, schedule),
    };
  };
}
