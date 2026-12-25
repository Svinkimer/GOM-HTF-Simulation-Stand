export type EntityId = string;
export type AgentId = string;
export type LocationId = string;
export type ItemId = string;
export type TaskId = string;
export type OrganizationId = string;
export type RoleId = string;
export type AiPluginId = "scripted" | "goap" | "htn" | "ghtn" | "ma-htn" | "gom-htf";

export type AiArchitecture = "SCRIPTED" | "GOAP" | "HTN" | "GHTN" | "MA_HTN" | "GOM_HTF";
export type PluginData = Record<string, unknown>;

export interface WorldEntity {
  readonly id: EntityId;
  readonly kind: "agent" | "location" | "item" | "task" | "organization";
  name: string;
  tags: string[];
  pluginData: PluginData;
}

export interface AgentStats {
  stamina: number;
  social: number;
  cunning: number;
  discipline: number;
}

export type NeedKey = "food" | "wealth" | "safety" | "social" | "duty";
export type TraitTag = "aggressive" | "cautious" | "generous" | "impulsive" | "loyal" | "greedy";
export type SkillTag = "combat" | "craft" | "trade" | "medicine" | "stealth" | "leadership";

export interface RoleRef {
  id: RoleId;
  name: string;
  priority: number;
}

export interface OrganizationMembership {
  organizationId: OrganizationId;
  role: string;
  rank: number;
  loyalty: number;
}

export interface RelationshipState {
  trust: number;
  conflict: number;
}

export interface BeliefState {
  knownFacts: string[];
  lastObservedTick: number;
}

export interface Agent extends WorldEntity {
  readonly kind: "agent";
  occupation?: { kind: "illness" | "visit" | "service" | "courier"; taskId: TaskId; untilTick?: number };
  locationId: LocationId;
  stats: AgentStats;
  needs: Record<NeedKey, number>;
  traits: TraitTag[];
  skills: SkillTag[];
  inventory: ItemId[];
  roles: RoleRef[];
  organizationMemberships: OrganizationMembership[];
  relations: Record<AgentId, RelationshipState>;
  beliefs: BeliefState;
  activeTasks: TaskId[];
}

export interface LocationEdge {
  to: LocationId;
  cost: number;
}

export interface AccessRule {
  requiredRole?: RoleId;
  requiredSkill?: SkillTag;
}

export interface WorldFact {
  key: string;
  weight: number;
}

export interface Location extends WorldEntity {
  readonly kind: "location";
  neighbors: LocationEdge[];
  access: AccessRule[];
  agents: AgentId[];
  items: ItemId[];
  tasks: TaskId[];
  facts: WorldFact[];
  resources: Record<string, number>;
}

export interface ItemAffordance {
  actionType: ActionType;
  taskType: string;
  effectWeight: number;
}

export interface ItemState {
  reservedBy?: AgentId;
  durability: number;
}

export interface Item extends WorldEntity {
  readonly kind: "item";
  ownerId?: AgentId | OrganizationId;
  locationId?: LocationId;
  containerId?: ItemId;
  state: ItemState;
  quantity?: number;
  singleUse?: boolean;
  portable: boolean;
  affordances: ItemAffordance[];
  requiredSkills: SkillTag[];
  effects: WorldEffect[];
}

export type TaskKind = "goal" | "primitive" | "compound" | "assignment" | "roleTarget" | "questSeed";
export type TaskStatus = "open" | "blocked" | "completed" | "failed";

export interface SimTask extends WorldEntity {
  readonly kind: "task";
  taskKind: TaskKind;
  taskType: string;
  ownerId?: AgentId | OrganizationId;
  issuerId?: AgentId | OrganizationId;
  roleId?: RoleId;
  assignedAgentIds: AgentId[];
  targetLocationId?: LocationId;
  targetEntityIds: EntityId[];
  goal: WorldPredicate;
  preconditions: WorldPredicate[];
  effects: WorldEffect[];
  priority: number;
  /** Inclusive: all agents get their turn before the deadline is evaluated. */
  deadlineTick?: number;
  /** A missed meal remains open. Record the miss separately from eventual completion. */
  deadlineMissedAtTick?: number;
  /** Delivery consumes this dose. */
  requiredDoseId?: ItemId;
  dependencies: TaskId[];
  status: TaskStatus;
  semanticTags: string[];
}

export interface Organization extends WorldEntity {
  readonly kind: "organization";
  memberIds: AgentId[];
  resources: Record<string, number>;
  policies: string[];
}

export type WorldPredicate =
  | { kind: "agentAt"; agentId?: AgentId; locationId: LocationId }
  | { kind: "hasItem"; agentId?: AgentId; itemId?: ItemId; tag?: string }
  | { kind: "taskStatus"; taskId: TaskId; status: TaskStatus }
  | { kind: "needAtMost"; agentId?: AgentId; need: NeedKey; value: number }
  | { kind: "factPresent"; key: string }
  | { kind: "itemAvailable"; itemId: ItemId }
  | { kind: "relationAtLeast"; sourceId?: AgentId; targetId: AgentId; trust: number }
  | { kind: "resourceAtLeast"; locationId: LocationId; resource: string; value: number };

export const stockResources = ["grain", "food", "wood", "iron", "tools", "weapons", "medicine", "money"] as const;
export type Resource = typeof stockResources[number];
export type Stock = Partial<Record<Resource, number>>;
export type StockMovement = { resource: Resource; quantity: number } & (
  | { kind: "transfer"; from: string; to: string }
  | { kind: "consume"; from: string }
  | { kind: "produce"; to: string }
);
export interface StockOperation {
  kind: "stockOperation";
  operationId: string;
  movements: StockMovement[];
}

export type WorldEffect =
  | { kind: "production"; recipe: import("./settlement/production.js").Recipe }
  | import("./settlement/orders.js").OrderEffect
  | import("./settlement/civic.js").CivicEffect
  | StockOperation
  | { kind: "moveAgent"; agentId?: AgentId; to: LocationId }
  | { kind: "transferItemToAgent"; agentId?: AgentId; itemId: ItemId }
  | { kind: "completeTask"; taskId: TaskId; completedBy?: AgentId }
  | { kind: "changeNeed"; agentId?: AgentId; need: NeedKey; delta: number }
  | { kind: "addFact"; fact: WorldFact }
  | { kind: "removeFact"; key: string }
  | { kind: "adjustRelation"; sourceId?: AgentId; targetId: AgentId; trustDelta: number; conflictDelta: number }
  | { kind: "reserveItem"; agentId?: AgentId; itemId: ItemId }
  | { kind: "releaseItem"; itemId: ItemId }
  | { kind: "resolveConflict"; key: string };

export type ActionType =
  | "move"
  | "collect"
  | "use"
  | "work"
  | "trade"
  | "social"
  | "coordinate"
  | "reserve"
  | "complete"
  | "wait";

export interface PlanStepRef {
  planId?: string;
  /** Position in the original plan, before any steps were consumed. */
  stepIndex?: number;
}

export interface SimAction extends PlanStepRef {
  id: string;
  agentId: AgentId;
  name: string;
  actionType: ActionType;
  taskId?: TaskId;
  targetLocationId?: LocationId;
  targetItemId?: ItemId;
  targetAgentIds: AgentId[];
  taskType: string;
  semanticTags: string[];
  preconditions: WorldPredicate[];
  effects: WorldEffect[];
  cost: number;
  narrativeRisk: number;
  expectedLiterals: WorldFact[];
}

export interface AiPlan {
  planning?: import("./gom-htf/planner.js").PlanningTrace;
  id: string;
  agentId: AgentId;
  architecture: AiArchitecture;
  goalTaskId?: TaskId;
  createdAtTick: number;
  actions: SimAction[];
  taskTypes: string[];
  involvedAgentIds: AgentId[];
  semanticRisk: number;
  expectedLiterals: WorldFact[];
}

export interface PluginConstants {
  actionWeights: Record<string, number>;
  searchLimit: number;
  semanticRiskThreshold: number;
}

export interface PluginInitResult {
  initializedAgents: number;
  notes: string[];
}

export interface PlanningContext {
  tick: number;
  scenario: ScenarioConfig;
  searchMode?: import("./search/bfs.js").SearchMode;
  searchLimits?: import("./search/bfs.js").SearchLimits;
  onPlanningRequest?: SimulationRunHooks["onPlanningRequest"];
  onInactiveRequest?: SimulationRunHooks["onInactiveRequest"];
  onPlanBuilt?: (plan: AiPlan) => void;
}

export type ActionSelection = {
  agentId: AgentId;
  tick: number;
  planId?: string;
  refusal?: import("./gom-htf/planner.js").PlanningTrace;
  actionType: ActionType | null;
} & (
  | { cache: "hit" }
  | { cache: "miss"; attemptId: number; buildMs: number }
);

export interface PluginDiagnostics {
  pluginId: AiPluginId;
  architecture: AiArchitecture;
  plansBuilt: number;
  actionsSelected: number;
  failedActions: number;
  reactionTimesMs: number[];
  /** Same order as reactionTimesMs. Only cache misses invoke buildPlan. */
  selections: ActionSelection[];
  plans: AiPlan[];
  conflictsDetected: number;
  conflictsResolved: number;
  notes: string[];
}

export interface AiPlugin {
  readonly id: AiPluginId;
  readonly architecture: AiArchitecture;
  readonly constants: PluginConstants;
  initialize(world: WorldState, scenario: ScenarioConfig): PluginInitResult;
  hydrateWorld(world: WorldState): WorldState;
  hydrateAgent(agent: Agent, world: WorldState): Agent;
  buildPlan(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan;
  selectAction(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): SimAction | null;
  onActionResult(result: ActionResult, world: WorldState): void;
  onWorldEvent(event: WorldEvent, world: WorldState): void;
  getPlanCount(): number;
  getDiagnostics(): PluginDiagnostics;
  replayState(): unknown;
}

export interface AiPluginModule {
  readonly config: PluginConstants;
  createPlugin(): AiPlugin;
}

export interface ScenarioConfig {
  settlement?: import("./scenarios/settlement.js").SettlementConfig;
  id: string;
  seed: string;
  iterations: number;
  agentCount: number;
  locationCount: number;
  domainTaskTypes: string[];
  noveltyDenominator: number;
}

export interface ActiveConflict {
  id: string;
  taskIds: TaskId[];
  failed: boolean;
}

export interface WorldState {
  playerRequest?: { playerId: AgentId; taskId: TaskId; reserveId: ItemId };
  rules?: "medicine" | "settlement";
  settlement?: import("./scenarios/settlement.js").SettlementState;
  guildOrders: Record<TaskId, import("./social.js").GuildOrder>;
  activeConflicts: Record<ItemId, ActiveConflict>;
  branchId: string;
  tick: number;
  agents: Record<AgentId, Agent>;
  locations: Record<LocationId, Location>;
  items: Record<ItemId, Item>;
  tasks: Record<TaskId, SimTask>;
  organizations: Record<OrganizationId, Organization>;
  facts: WorldFact[];
  events: WorldEvent[];
  counters: {
    eventsCreated: number;
    conflictsDetected: number;
    conflictsResolved: number;
  };
  pluginData: PluginData;
}

export type WorldSnapshot = Readonly<WorldState>;

export interface WorldEvent extends PlanStepRef {
  conflictId?: string;
  branchId: string;
  id: string;
  tick: number;
  type: string;
  message: string;
  agentId?: AgentId;
  actionId?: string;
  executorId?: AgentId;
  effectIndex?: number;
  taskId?: TaskId;
  payload: Record<string, unknown>;
}

export interface ActionResult extends PlanStepRef {
  tick: number;
  action: SimAction;
  success: boolean;
  reason?: string;
  events: WorldEvent[];
}

export interface SimulationOptions {
  settlement?: Partial<import("./scenarios/settlement.js").SettlementConfig>;
  searchMode?: import("./search/bfs.js").SearchMode;
  searchLimits?: import("./search/bfs.js").SearchLimits;
  playerDecision?: "help" | "refuse";
  scenario?: string;
  ai: AiPluginId;
  iterations: number;
  agents: number;
  locations: number;
  seed: string;
}

export type SimulationProgressPhase = "start" | "tick" | "action" | "done";

export interface SimulationProgress {
  phase: SimulationProgressPhase;
  tick: number;
  totalTicks: number;
  agentId?: AgentId;
  action?: SimAction;
  lastEvent?: WorldEvent;
  actionsApplied: number;
  plansBuilt: number;
  worldEvents: number;
}

export interface SimulationRunHooks {
  stopAfterTick?: number;
  onSettlementDecision?: (snapshot: import("./quests/replay.js").SettlementSnapshot) => "help" | "refuse" | undefined;
  onRequest?: (snapshot: import("./quests/replay.js").RequestSnapshot) => void;
  replayBranchId?: string;
  onPlanningRequest?: (request: import("./experiments/search.js").PlanningRequest) => void;
  onInactiveRequest?: (request: import("./experiments/search.js").InactiveRequest) => void;
  onProgress?: (progress: SimulationProgress) => void;
}

export interface SupplyShift {
  tick: number;
  itemId: ItemId;
  from: LocationId;
  to: LocationId;
}

export interface InitialConditions {
  world: WorldState;
  turnOrder?: AgentId[];
  schedule: SupplyShift[] | import("./scenarios/settlement.js").SettlementEvent[];
}

export interface SimulationResult {
  obstacles?: import("./quests/obstacles.js").SettlementObstacle[];
  settlementIntervention?: import("./quests/settlement-player.js").SettlementIntervention;
  intervention?: import("./quests/player.js").Intervention;
  situations: import("./quests/situations.js").Situation[];
  initialConditions?: InitialConditions;
  conflicts: ConflictSummary;
  config: ScenarioConfig;
  pluginId: AiPluginId;
  architecture: AiArchitecture;
  world: WorldState;
  diagnostics: PluginDiagnostics;
  actionResults: ActionResult[];
  metrics: BenchmarkMetrics;
}

export interface ConflictSummary {
  detected: number;
  resolved: number;
  failed: number;
  open: number;
  resolutionRatio: number | null;
}

export interface BenchmarkMetrics {
  plansAnalyzed: number;
  averagePlanLength: number;
  averageAbsoluteTaskDiversity: number;
  averageRelativeTaskDiversity: number;
  averageInvolvedAgents: number;
  averageNovelty: number;
  averageQuestDistance: number;
  averageReactionMs: number;
  p95ReactionMs: number;
  semanticQuestionableRatio: number;
  conflictResolutionRatio: number;
  completedTaskRatio: number;
  worldEvents: number;
}
