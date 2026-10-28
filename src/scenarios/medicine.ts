import { makeEvent } from "../events.js";
import type { Rng } from "../random.js";
import type { ScenarioBuildOptions, ScenarioBuildResult } from "../scenario.js";
import { acceptGuildDelivery, offerGuildDelivery } from "../social.js";
import type { SimTask, WorldEvent, WorldState } from "../types.js";
import { isPredicateSatisfied, moveAgent } from "../world.js";

type BaseWorld = (options: ScenarioBuildOptions, id: string) => ScenarioBuildResult & { rng: Rng };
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
                         destination: string, goal: { doseId: string } | { relativeId: string }): void {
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
    task.deadlineTick = 12;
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

export function medicineScenario(variant: "control" | "shortage", createBase: BaseWorld) {
  return (options: ScenarioBuildOptions): ScenarioBuildResult => {
    const { config, world, rng } = createBase(
      { ...options, agentCount: 4, locationCount: places.length }, `medicine-${variant}`,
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
    placeDose(world, "dose-2", variant === "control" ? "loc-0" : "loc-3");
    const order = offerGuildDelivery(world, {
      id: "guild-delivery", guildId: "org-guild", issuerId: issuer.id, destinationId: "loc-1",
      doseId: "dose-1", deadlineTick: 12, requiredSkill: "medicine", minimumTrust: 3, priority: 9,
    });
    if (!order.courierId) throw new Error("No eligible guild courier");
    acceptGuildDelivery(world, order.id, order.courierId);
    addPersonalGoal(world, healer.id, "family-care", "Care for a sick relative", "loc-2", { relativeId: relative.id });
    addPersonalGoal(world, rival.id, "watch-delivery", "Bring medicine to the watch post", "loc-5",
      { doseId: variant === "control" ? "dose-2" : "dose-1" });
    return { config, world, onTick: updateDeliveries };
  };
}
