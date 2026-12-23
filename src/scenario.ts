import { Rng } from "./random.js";
import { medicineScenario } from "./scenarios/medicine.js";
import { createSettlement, type SettlementConfig } from "./scenarios/settlement.js";
import { makeEvent, taskIsAvailable } from "./world.js";
import type {
  Agent,
  AgentId,
  InitialConditions,
  Item,
  Location,
  Organization,
  RoleRef,
  ScenarioConfig,
  SimTask,
  SkillTag,
  TaskKind,
  TraitTag,
  WorldEffect,
  WorldPredicate,
  WorldEvent,
  WorldState,
} from "./types.js";

export interface ScenarioBuildOptions {
  settlement?: Partial<SettlementConfig>;
  iterations: number;
  agentCount: number;
  locationCount: number;
  seed: string;
}

export interface ScenarioBuildResult {
  initialConditions?: InitialConditions;
  config: ScenarioConfig;
  world: WorldState;
  /** Return external events before conflict detection. The world logs them. */
  onTick?: (world: WorldState) => WorldEvent[];
  replenishTasks?: (world: WorldState) => WorldEvent[];
}

type ScenarioFactory = (options: ScenarioBuildOptions) => ScenarioBuildResult;

export const DEFAULT_SCENARIO = "sandbox";
const factories = new Map<string, ScenarioFactory>([
  [DEFAULT_SCENARIO, (options) => ({
    ...createInitialWorld(options),
    onTick: advanceSandbox,
    replenishTasks: replenishDynamicTasks,
  })],
  ["static", (options) => createInitialWorld(options, "static")],
  ["settlement", (options) => createSettlement(options, emptyWorld(), connectRelations)],
  ["medicine-control", medicineScenario("control", createBaseWorld)],
  ["medicine-shortage", medicineScenario("shortage", createBaseWorld)],
  ["medicine-disruption", medicineScenario("disruption", createBaseWorld)],
  ["medicine-storekeeper", medicineScenario("storekeeper", createBaseWorld)],
]);

export function listScenarios(): string[] {
  return [...factories.keys()];
}

export function createScenario(options: ScenarioBuildOptions, name = DEFAULT_SCENARIO): ScenarioBuildResult {
  const factory = factories.get(name);
  if (!factory) throw new Error(`Unknown scenario "${name}". Available scenarios: ${listScenarios().join(", ")}`);
  return factory(options);
}

export const DOMAIN_TASK_TYPES = [
  "move",
  "collect_resource",
  "deliver_item",
  "repair_location",
  "help_ally",
  "investigate_rumor",
  "resolve_conflict",
  "organization_assignment",
  "protect_witness",
  "trade_goods",
  "satisfy_need",
  "coordinate",
] as const;

const itemTags = ["food", "medicine", "tool", "evidence", "package", "relic"] as const;
const rolePool: RoleRef[] = [
  { id: "worker", name: "Worker", priority: 5 },
  { id: "family", name: "Family member", priority: 4 },
  { id: "guard", name: "Guard", priority: 6 },
  { id: "merchant", name: "Merchant", priority: 5 },
  { id: "healer", name: "Healer", priority: 5 },
  { id: "member", name: "Organization member", priority: 7 },
];
const traitPool: TraitTag[] = ["aggressive", "cautious", "generous", "impulsive", "loyal", "greedy"];
const skillPool: SkillTag[] = ["combat", "craft", "trade", "medicine", "stealth", "leadership"];
const dynamicTaskTypes = [
  "move",
  "collect_resource",
  "deliver_item",
  "repair_location",
  "help_ally",
  "investigate_rumor",
  "resolve_conflict",
  "organization_assignment",
  "protect_witness",
  "trade_goods",
  "satisfy_need",
] as const;
const nonItemDynamicTaskTypes = ["move", "help_ally", "resolve_conflict", "organization_assignment", "protect_witness"] as const;

const needTaskTypes: Record<string, string> = {
  food: "satisfy_need",
  wealth: "trade_goods",
  safety: "protect_witness",
  social: "help_ally",
  duty: "organization_assignment",
};

const taskItemTags: Record<string, string> = {
  collect_resource: "relic",
  deliver_item: "package",
  repair_location: "tool",
  trade_goods: "package",
  satisfy_need: "food",
  investigate_rumor: "evidence",
};

function createInitialWorld(options: ScenarioBuildOptions, id = "default-social-rpg-sandbox"): ScenarioBuildResult {
  const { config, world, rng } = createBaseWorld(options, id);
  createItems(world, config.agentCount, config.locationCount);
  createTasks(world, rng);
  return { config, world };
}

function createBaseWorld(options: ScenarioBuildOptions, id: string) {
  const locationCount = Math.max(3, options.locationCount);
  const agentCount = Math.max(1, options.agentCount);
  const rng = new Rng(options.seed);
  const config: ScenarioConfig = {
    id,
    seed: options.seed,
    iterations: options.iterations,
    agentCount,
    locationCount,
    domainTaskTypes: [...DOMAIN_TASK_TYPES],
    noveltyDenominator: 10,
  };

  const world = emptyWorld();
  createLocations(world, locationCount);
  createOrganizations(world);
  createAgents(world, agentCount, locationCount, rng);
  connectRelations(world, rng);
  return { config, world, rng };
}

function emptyWorld(): WorldState {
  return {
    tick: 0,
    agents: {},
    locations: {},
    items: {},
    tasks: {},
    organizations: {},
    facts: [{ key: "world:initialized", weight: 0.5 }],
    events: [],
    branchId: "main",
    activeConflicts: {},
    guildOrders: {},
    counters: { eventsCreated: 0, conflictsDetected: 0, conflictsResolved: 0 },
    pluginData: {},
  };
}

function advanceSandbox(world: WorldState): WorldEvent[] {
  for (const agent of Object.values(world.agents)) {
    agent.needs.food = Math.min(100, agent.needs.food + 0.35);
    agent.needs.wealth = Math.min(100, agent.needs.wealth + 0.12);
    agent.needs.duty = Math.min(100, agent.needs.duty + 0.08);
  }

  if (world.tick === 0 || world.tick % 13 !== 0) return [];
  const items = Object.values(world.items).filter((item) => item.locationId);
  if (!items.length) return [];
  const item = items[world.tick % items.length]!;
  const locationIds = Object.keys(world.locations);
  const nextLocation = locationIds[(locationIds.indexOf(item.locationId!) + 2) % locationIds.length]!;
  const oldLocation = world.locations[item.locationId!];
  oldLocation.items = oldLocation.items.filter((id) => id !== item.id);
  item.locationId = nextLocation;
  world.locations[nextLocation]!.items.push(item.id);
  return [makeEvent(world, "resource_shifted", `${item.id} moved to ${nextLocation}`)];
}

export function replenishDynamicTasks(world: WorldState): WorldEvent[] {
  const events: WorldEvent[] = [];
  pruneInactiveDynamicTasks(world);
  const agents = Object.values(world.agents).sort((a, b) => entityOrdinal(a.id) - entityOrdinal(b.id));

  for (const agent of agents) {
    if (openAssignedTaskCount(agent, world) > 0) continue;
    const task = makeDynamicAgentTask(world, agent, events.length, hasOpenAssignedTask(agent, world));
    addTask(world, task);
    pushTaskSpawnedEvent(world, events, task, agent.id);
  }

  if (agents.length > 1 && world.tick > 0 && world.tick % 7 === 0) {
    const openGroupTasks = Object.values(world.tasks).filter(
      (task) => task.status === "open" && task.assignedAgentIds.length > 1,
    ).length;
    const desiredGroupTasks = Math.max(1, Math.floor(agents.length / 6));
    if (openGroupTasks < desiredGroupTasks) {
      const task = makeDynamicGroupTask(world, agents);
      addTask(world, task);
      pushTaskSpawnedEvent(world, events, task, task.assignedAgentIds[0]);
    }
  }

  return events;
}

function createLocations(world: WorldState, locationCount: number): void {
  for (let i = 0; i < locationCount; i += 1) {
    const id = `loc-${i}`;
    world.locations[id] = {
      id,
      kind: "location",
      name: `Location ${i}`,
      tags: i % 3 === 0 ? ["market"] : i % 3 === 1 ? ["residential"] : ["workshop"],
      pluginData: {},
      neighbors: [],
      access: [],
      agents: [],
      items: [],
      tasks: [],
      facts: [{ key: `location:${id}:known`, weight: 0.3 }],
      resources: {
        food: 4 + (i % 4),
        work: 3 + (i % 3),
        rumors: 2 + (i % 5),
      },
    };
  }

  const ids = Object.keys(world.locations);
  for (let i = 0; i < ids.length; i += 1) {
    const current = world.locations[ids[i]!]!;
    const next = ids[(i + 1) % ids.length]!;
    const prev = ids[(i - 1 + ids.length) % ids.length]!;
    current.neighbors.push({ to: next, cost: 1 }, { to: prev, cost: 1 });
    if (ids.length > 4) {
      current.neighbors.push({ to: ids[(i + 2) % ids.length]!, cost: 2 });
    }
  }
}

function createOrganizations(world: WorldState): void {
  world.organizations["org-watch"] = {
    id: "org-watch",
    kind: "organization",
    name: "City Watch",
    tags: ["law", "security"],
    pluginData: {},
    memberIds: [],
    resources: { authority: 8, coin: 5 },
    policies: ["protect_witness", "resolve_conflict"],
  };
  world.organizations["org-guild"] = {
    id: "org-guild",
    kind: "organization",
    name: "Trade Guild",
    tags: ["trade", "wealth"],
    pluginData: {},
    memberIds: [],
    resources: { authority: 4, coin: 9 },
    policies: ["deliver_item", "trade_goods"],
  };
}

function createAgents(world: WorldState, agentCount: number, locationCount: number, rng: Rng): void {
  for (let i = 0; i < agentCount; i += 1) {
    const id: AgentId = `agent-${i}`;
    const organizationId = i % 2 === 0 ? "org-watch" : "org-guild";
    const roles = [rolePool[i % rolePool.length]!, rolePool[(i + 2) % rolePool.length]!];
    const agent: Agent = {
      id,
      kind: "agent",
      name: `NPC ${i}`,
      tags: ["npc", i % 2 === 0 ? "urban" : "traveler"],
      pluginData: {},
      locationId: `loc-${i % locationCount}`,
      stats: {
        stamina: rng.int(4, 9),
        social: rng.int(3, 9),
        cunning: rng.int(3, 9),
        discipline: rng.int(3, 9),
      },
      needs: {
        food: rng.int(20, 65),
        wealth: rng.int(20, 70),
        safety: rng.int(10, 60),
        social: rng.int(10, 60),
        duty: rng.int(20, 70),
      },
      traits: [traitPool[i % traitPool.length]!, traitPool[(i + rng.int(1, traitPool.length - 1)) % traitPool.length]!],
      skills: [skillPool[i % skillPool.length]!, skillPool[(i + 3) % skillPool.length]!],
      inventory: [],
      roles,
      organizationMemberships: [
        {
          organizationId,
          role: organizationId === "org-watch" ? "patrol" : "runner",
          rank: 1 + (i % 4),
          loyalty: rng.int(3, 10),
        },
      ],
      relations: {},
      beliefs: { knownFacts: ["world:initialized"], lastObservedTick: 0 },
      activeTasks: [],
    };
    world.agents[id] = agent;
    world.locations[agent.locationId]!.agents.push(id);
    world.organizations[organizationId]!.memberIds.push(id);
  }
}

function connectRelations(world: WorldState, rng: Rng): void {
  const agents = Object.values(world.agents);
  for (const source of agents) {
    for (const target of agents) {
      if (source.id === target.id) continue;
      source.relations[target.id] = {
        trust: rng.int(-2, 6),
        conflict: rng.int(0, 4),
      };
    }
  }
}

function createItems(world: WorldState, agentCount: number, locationCount: number): void {
  const itemCount = Math.max(agentCount, locationCount * 2, 8);
  for (let i = 0; i < itemCount; i += 1) {
    const tag = itemTags[i % itemTags.length]!;
    const id = `item-${i}`;
    const locationId = `loc-${(i * 2) % locationCount}`;
    const item: Item = {
      id,
      kind: "item",
      name: `${tag} ${i}`,
      tags: [tag],
      pluginData: {},
      locationId,
      state: { durability: 80 + (i % 20) },
      quantity: 1,
      portable: true,
      affordances: [{ actionType: "collect", taskType: tagToTaskType(tag), effectWeight: 1 }],
      requiredSkills: tag === "medicine" ? ["medicine"] : tag === "tool" ? ["craft"] : [],
      effects: [],
    };
    world.items[id] = item;
    world.locations[locationId]!.items.push(id);
  }
}

function createTasks(world: WorldState, rng: Rng): void {
  const agents = Object.values(world.agents);
  const itemIds = Object.keys(world.items);
  let taskIndex = 0;

  for (const [index, agent] of agents.entries()) {
    for (let offset = 0; offset < 2; offset += 1) {
      const type = DOMAIN_TASK_TYPES[(index + offset + 1) % (DOMAIN_TASK_TYPES.length - 1)]!;
      const targetItemId = itemIds[(index + offset * 3) % itemIds.length]!;
      const task = makeTask({
        id: `task-${taskIndex++}`,
        type,
        assignedAgentIds: [agent.id],
        priority: rng.int(3, 10),
        targetLocationId: `loc-${(index + offset + 2) % Object.keys(world.locations).length}`,
        targetEntityIds: [targetItemId],
        roleId: agent.roles[offset % agent.roles.length]!.id,
      });
      addTask(world, task);
    }
  }

  for (let i = 0; i < agents.length; i += 3) {
    const group = agents.slice(i, Math.min(i + 3, agents.length));
    if (group.length < 2) continue;
    const type = i % 2 === 0 ? "organization_assignment" : "resolve_conflict";
    const task = makeTask({
      id: `task-${taskIndex++}`,
      type,
      assignedAgentIds: group.map((agent) => agent.id),
      priority: 8 + (i % 3),
      targetLocationId: `loc-${(i + 1) % Object.keys(world.locations).length}`,
      targetEntityIds: [itemIds[i % itemIds.length]!],
      roleId: "member",
      ownerId: group[0]!.organizationMemberships[0]!.organizationId,
      issuerId: group[0]!.organizationMemberships[0]!.organizationId,
      taskKind: "assignment",
    });
    addTask(world, task);
  }
}

function makeTask(args: {
  id: string;
  type: string;
  assignedAgentIds: AgentId[];
  priority: number;
  targetLocationId: string;
  targetEntityIds: string[];
  roleId: string;
  ownerId?: string;
  issuerId?: string;
  taskKind?: TaskKind;
  createdAtTick?: number;
}): SimTask {
  return {
    id: args.id,
    kind: "task",
    name: `Task ${args.id} ${args.type}`,
    tags: ["quest-seed", args.type],
    pluginData: {},
    taskKind: args.taskKind ?? "questSeed",
    taskType: args.type,
    ownerId: args.ownerId,
    issuerId: args.issuerId,
    roleId: args.roleId,
    assignedAgentIds: args.assignedAgentIds,
    targetLocationId: args.targetLocationId,
    targetEntityIds: args.targetEntityIds,
    goal: { kind: "taskStatus", taskId: args.id, status: "completed" },
    preconditions: [],
    effects: effectsForTask(args.id, args.type),
    priority: args.priority,
    deadlineTick: (args.createdAtTick ?? 0) + 20 + args.priority * 6,
    dependencies: [],
    status: "open",
    semanticTags: semanticTagsForTask(args.type),
  };
}

function addTask(world: WorldState, task: SimTask): void {
  world.tasks[task.id] = task;
  if (task.targetLocationId) {
    world.locations[task.targetLocationId]?.tasks.push(task.id);
  }
  for (const agentId of task.assignedAgentIds) {
    world.agents[agentId]?.activeTasks.push(task.id);
  }
}

function makeDynamicAgentTask(world: WorldState, agent: Agent, spawnOffset: number, avoidItemTask: boolean): SimTask {
  const type = chooseDynamicTaskType(world, agent, spawnOffset, avoidItemTask);
  const targetItemId = chooseTargetItemId(world, type, agent.id);
  const organizationId = agent.organizationMemberships[0]?.organizationId;
  const task = makeTask({
    id: nextDynamicTaskId(world),
    type,
    assignedAgentIds: [agent.id],
    priority: dynamicPriority(world, agent, type),
    targetLocationId: chooseTargetLocationId(world, agent.id, spawnOffset + type.length),
    targetEntityIds: targetItemId ? [targetItemId] : [],
    roleId: type === "organization_assignment" ? "member" : agent.roles[(world.tick + spawnOffset) % agent.roles.length]!.id,
    ownerId: organizationId,
    issuerId: type === "organization_assignment" ? organizationId : undefined,
    taskKind: type === "organization_assignment" ? "assignment" : "roleTarget",
    createdAtTick: world.tick,
  });
  markDynamicTask(task, world.tick);
  return task;
}

function makeDynamicGroupTask(world: WorldState, agents: Agent[]): SimTask {
  const start = world.tick % agents.length;
  const groupSize = Math.min(3, agents.length);
  const group = Array.from({ length: groupSize }, (_, offset) => agents[(start + offset) % agents.length]!.id);
  const type = world.tick % 2 === 0 ? "organization_assignment" : "resolve_conflict";
  const leader = world.agents[group[0]!]!;
  const organizationId = leader.organizationMemberships[0]?.organizationId;
  const targetItemId = chooseTargetItemId(world, type, leader.id);
  const task = makeTask({
    id: nextDynamicTaskId(world),
    type,
    assignedAgentIds: group,
    priority: 8 + (world.tick % 3),
    targetLocationId: chooseTargetLocationId(world, leader.id, groupSize),
    targetEntityIds: targetItemId ? [targetItemId] : [],
    roleId: "member",
    ownerId: organizationId,
    issuerId: organizationId,
    taskKind: "assignment",
    createdAtTick: world.tick,
  });
  markDynamicTask(task, world.tick);
  return task;
}

function chooseDynamicTaskType(world: WorldState, agent: Agent, spawnOffset: number, avoidItemTask: boolean): string {
  if (avoidItemTask) {
    const index = (world.tick + entityOrdinal(agent.id) + spawnOffset) % nonItemDynamicTaskTypes.length;
    return nonItemDynamicTaskTypes[index]!;
  }

  const urgentNeed = Object.entries(agent.needs)
    .filter(([, value]) => value >= 82)
    .sort((a, b) => b[1] - a[1])[0];
  if (urgentNeed) return needTaskTypes[urgentNeed[0]] ?? "satisfy_need";

  const index = (world.tick + entityOrdinal(agent.id) + spawnOffset) % dynamicTaskTypes.length;
  return dynamicTaskTypes[index]!;
}

function chooseTargetItemId(world: WorldState, taskType: string, agentId: AgentId): string | undefined {
  const wantedTag = taskItemTags[taskType];
  const items = Object.values(world.items).sort((a, b) => entityOrdinal(a.id) - entityOrdinal(b.id));
  const preferred = items.filter((item) => !wantedTag || item.tags.includes(wantedTag));
  const candidates = preferred.length > 0 ? preferred : items;
  if (candidates.length === 0) return undefined;
  const available = candidates.filter((item) => {
    const reservedByOther = item.state.reservedBy && item.state.reservedBy !== agentId;
    const ownedByOther = item.ownerId && item.ownerId !== agentId;
    return item.portable && !reservedByOther && !ownedByOther;
  });
  const pool = available.length > 0 ? available : candidates;
  const leastContestedCount = Math.min(...pool.map((item) => openTargetCount(world, item.id)));
  const leastContested = pool.filter((item) => openTargetCount(world, item.id) === leastContestedCount);
  const index = (world.tick + entityOrdinal(agentId)) % leastContested.length;
  return leastContested[index]!.id;
}

function chooseTargetLocationId(world: WorldState, agentId: AgentId, offset: number): string {
  const locationIds = Object.keys(world.locations).sort((a, b) => entityOrdinal(a) - entityOrdinal(b));
  if (locationIds.length === 0) return "loc-0";
  const agent = world.agents[agentId];
  const index = (entityOrdinal(agentId) + world.tick + offset) % locationIds.length;
  const selected = locationIds[index]!;
  if (!agent || selected !== agent.locationId || locationIds.length === 1) return selected;
  return locationIds[(index + 1) % locationIds.length]!;
}

function dynamicPriority(world: WorldState, agent: Agent, taskType: string): number {
  const highestNeed = Math.max(...Object.values(agent.needs));
  const base = 4 + ((world.tick + entityOrdinal(agent.id) + taskType.length) % 5);
  return Math.min(10, base + (highestNeed >= 72 ? 2 : 0));
}

function openAssignedTaskCount(agent: Agent, world: WorldState): number {
  return agent.activeTasks.filter((taskId) => {
    const task = world.tasks[taskId];
    return task ? taskIsAvailable(task, world, agent.id) : false;
  }).length;
}

function hasOpenAssignedTask(agent: Agent, world: WorldState): boolean {
  return agent.activeTasks.some((taskId) => world.tasks[taskId]?.status === "open");
}

function nextDynamicTaskId(world: WorldState): string {
  const rawIndex = world.pluginData.nextDynamicTaskIndex;
  let index = typeof rawIndex === "number" ? rawIndex : Object.keys(world.tasks).length;
  let id = `dyn-task-${index}`;
  while (world.tasks[id]) {
    index += 1;
    id = `dyn-task-${index}`;
  }
  world.pluginData.nextDynamicTaskIndex = index + 1;
  return id;
}

function pushTaskSpawnedEvent(world: WorldState, events: WorldEvent[], task: SimTask, agentId?: AgentId): void {
  const event = makeEvent(world, "task_spawned", `${task.id} spawned as ${task.taskType}`, agentId, undefined, task.id, {
    dynamic: true,
    taskType: task.taskType,
    assignedAgentIds: task.assignedAgentIds,
  });
  world.events.push(event);
  events.push(event);
}

function markDynamicTask(task: SimTask, tick: number): void {
  task.pluginData.dynamic = true;
  task.pluginData.createdAtTick = tick;
}

function pruneInactiveDynamicTasks(world: WorldState): void {
  const retentionTicks = 16;
  const staleOpenTicks = 48;
  const completedIds: string[] = [];
  const failedIds: string[] = [];

  for (const task of Object.values(world.tasks)) {
    if (task.pluginData.dynamic !== true) continue;
    if (task.status === "completed") {
      const completedAtTick = task.pluginData.completedAtTick;
      if (typeof completedAtTick === "number" && world.tick - completedAtTick > retentionTicks) completedIds.push(task.id);
      continue;
    }
    if (task.status === "open") {
      const createdAtTick = task.pluginData.createdAtTick;
      const isStale = typeof createdAtTick === "number" && world.tick - createdAtTick > staleOpenTicks;
      const isAvailableToAssignee = task.assignedAgentIds.some((agentId) => {
        const agent = world.agents[agentId];
        return agent ? taskIsAvailable(task, world, agent.id) : false;
      });
      if (isStale && !isAvailableToAssignee) failedIds.push(task.id);
    }
  }

  const prunedIds = [...completedIds, ...failedIds];
  if (prunedIds.length === 0) return;
  const pruned = new Set(prunedIds);
  for (const id of pruned) {
    delete world.tasks[id];
  }
  for (const agent of Object.values(world.agents)) {
    agent.activeTasks = agent.activeTasks.filter((taskId) => !pruned.has(taskId));
  }
  for (const location of Object.values(world.locations)) {
    location.tasks = location.tasks.filter((taskId) => !pruned.has(taskId));
  }

  const archived = world.pluginData.archivedCompletedTaskCount;
  world.pluginData.archivedCompletedTaskCount = (typeof archived === "number" ? archived : 0) + completedIds.length;
  const archivedFailed = world.pluginData.archivedFailedTaskCount;
  world.pluginData.archivedFailedTaskCount = (typeof archivedFailed === "number" ? archivedFailed : 0) + failedIds.length;
}

function openTargetCount(world: WorldState, itemId: string): number {
  return Object.values(world.tasks).filter((task) => task.status === "open" && task.targetEntityIds.includes(itemId)).length;
}

function entityOrdinal(id: string): number {
  const match = /(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
}

function tagToTaskType(tag: string): string {
  switch (tag) {
    case "food":
      return "satisfy_need";
    case "medicine":
      return "help_ally";
    case "tool":
      return "repair_location";
    case "evidence":
      return "investigate_rumor";
    case "package":
      return "deliver_item";
    default:
      return "collect_resource";
  }
}

function semanticTagsForTask(type: string): string[] {
  const base = [type];
  if (type.includes("deliver") || type.includes("trade")) base.push("package");
  if (type.includes("repair")) base.push("tool");
  if (type.includes("help")) base.push("medicine", "social");
  if (type.includes("investigate") || type.includes("protect")) base.push("evidence", "social");
  if (type.includes("conflict")) base.push("social", "risk");
  if (type.includes("need")) base.push("food");
  if (type.includes("organization")) base.push("social", "duty");
  return [...new Set(base)];
}

function effectsForTask(taskId: string, type: string): WorldEffect[] {
  const effects: WorldEffect[] = [
    { kind: "completeTask", taskId },
    { kind: "addFact", fact: { key: `quest:${type}:${taskId}`, weight: noveltyWeight(type) } },
  ];
  if (type === "satisfy_need") effects.push({ kind: "changeNeed", need: "food", delta: -25 });
  if (type === "trade_goods" || type === "deliver_item") effects.push({ kind: "changeNeed", need: "wealth", delta: -15 });
  if (type === "help_ally") effects.push({ kind: "changeNeed", need: "social", delta: -12 });
  if (type === "organization_assignment") effects.push({ kind: "changeNeed", need: "duty", delta: -20 });
  if (type === "protect_witness" || type === "resolve_conflict") effects.push({ kind: "changeNeed", need: "safety", delta: -18 });
  return effects;
}

function noveltyWeight(type: string): number {
  if (type === "resolve_conflict" || type === "protect_witness") return 2.4;
  if (type === "organization_assignment") return 2.0;
  if (type === "investigate_rumor") return 1.8;
  return 1.2;
}
