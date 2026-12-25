import { performance } from "node:perf_hooks";
import { rankGoals } from "./gom-htf/goals.js";
import { createIntentions, recordIntentionResult, selectIntentionAction, type IntentionState } from "./gom-htf/intentions.js";
import { continuationError, defaultSearchLimits, planGoal, refusalKey, type PlanningTrace } from "./gom-htf/planner.js";
import { settlementPlan } from "./settlement/policies.js";
import type {
  ActionResult,
  Agent,
  AgentId,
  AiArchitecture,
  AiPlan,
  AiPlugin,
  AiPluginId,
  Item,
  PlanningContext,
  PluginConstants,
  PluginDiagnostics,
  PluginInitResult,
  SimAction,
  SimTask,
  WorldEffect,
  WorldEvent,
  WorldFact,
  WorldSnapshot,
  WorldState,
} from "./types.js";
import {
  blockedStep,
  canApplyAction,
  candidateTasksForAgent,
  findItemForTask,
  getAgent,
  isMeal,
  isPredicateSatisfied,
  literalForAction,
  medicineObstacle,
  shortestPath,
  taskIsAvailable,
  taskRequiresItem,
} from "./world.js";

interface PluginRegistration {
  id: AiPluginId;
  architecture: AiArchitecture;
  implemented: boolean;
  description: string;
  create?: () => AiPlugin;
}

const defaultConstants: PluginConstants = {
  actionWeights: {
    move: 1,
    collect: 1.4,
    complete: 1,
    coordinate: 2,
    reserve: 0.8,
    social: 1.8,
    work: 2.2,
    trade: 1.6,
    wait: 0.2,
  },
  searchLimit: 5,
  semanticRiskThreshold: 0.5,
};

export const pluginRegistry: Record<AiPluginId, PluginRegistration> = {
  scripted: {
    id: "scripted",
    architecture: "SCRIPTED",
    implemented: true,
    description: "Direct scripting of NPC tasks using shared world actions.",
    create: () => new ScriptedPlugin(),
  },
  goap: {
    id: "goap",
    architecture: "GOAP",
    implemented: true,
    description: "Goal-Oriented Action Planning over shared world actions.",
    create: () => new GoapPlugin(),
  },
  htn: {
    id: "htn",
    architecture: "HTN",
    implemented: true,
    description: "Classic single-agent Hierarchical Task Network baseline.",
    create: () => new HtnPlugin(),
  },
  ghtn: {
    id: "ghtn",
    architecture: "GHTN",
    implemented: true,
    description: "Goal-oriented HTN with role-aware methods and defaults.",
    create: () => new GhtnPlugin(),
  },
  "ma-htn": {
    id: "ma-htn",
    architecture: "MA_HTN",
    implemented: true,
    description: "Multi-agent HTN with coordination and conflict resolution.",
    create: () => new MaHtnPlugin(),
  },
  "gom-htf": {
    id: "gom-htf",
    architecture: "GOM_HTF",
    implemented: true,
    description: "Concurrent role intentions, hierarchical methods and breadth-first action search.",
    create: () => new GomHtfPlugin(),
  },
};

export function normalizePluginId(value: string): AiPluginId {
  const normalized = value.trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "mahtn") return "ma-htn";
  if (normalized === "gomhtf") return "gom-htf";
  if (isPluginId(normalized)) return normalized;
  throw new Error(`Unknown AI plugin: ${value}`);
}

export function createAiPlugin(id: AiPluginId): AiPlugin {
  const registration = pluginRegistry[id];
  if (!registration.implemented || !registration.create) {
    throw new Error(`${id} is registered as a future integration point, but is not implemented yet.`);
  }
  return registration.create();
}

export function listAiPlugins(): PluginRegistration[] {
  return Object.values(pluginRegistry);
}

abstract class BasePlugin implements AiPlugin {
  abstract readonly id: AiPluginId;
  abstract readonly architecture: AiArchitecture;
  readonly constants: PluginConstants = defaultConstants;

  protected planCache = new Map<AgentId, AiPlan>();
  private attempts = 0;
  protected diagnostics: PluginDiagnostics;

  constructor() {
    this.diagnostics = this.createDiagnostics();
  }

  initialize(world: WorldState): PluginInitResult {
    this.planCache.clear();
    this.attempts = 0;
    this.diagnostics = this.createDiagnostics();
    for (const agent of Object.values(world.agents)) {
      agent.pluginData[this.id] = { initialized: true };
    }
    return {
      initializedAgents: Object.keys(world.agents).length,
      notes: [`${this.id} initialized`],
    };
  }

  hydrateWorld(world: WorldState): WorldState {
    world.pluginData.activePlugin = this.id;
    return world;
  }

  hydrateAgent(agent: Agent): Agent {
    agent.pluginData[this.id] = { hydrated: true };
    return agent;
  }

  abstract buildPlan(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan;

  protected buildForTurn(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan {
    return this.buildPlan(agentId, world, context);
  }

  protected reusePlan(plan: AiPlan, world: WorldSnapshot): boolean {
    // The pantry, the counterparty and the available time may all have changed since the last turn.
    return world.rules !== "settlement" && plan.actions.length > 0 && this.isPlanStillUsable(plan, world);
  }

  protected settlement(agentId: AgentId, world: WorldSnapshot, context: PlanningContext,
                       policy: Exclude<AiPluginId, "gom-htf">): AiPlan {
    const actions = settlementPlan(world, agentId, policy);
    return this.createPlan(agentId, undefined, actions, context);
  }

  protected captureRequest?(attemptId: number, agentId: AgentId, world: WorldSnapshot, context: PlanningContext): void;

  selectAction(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): SimAction | null {
    let start = performance.now();
    let plan = this.planCache.get(agentId);
    let newPlan: AiPlan | undefined;
    let buildMs: number | undefined;
    if (!plan || !this.reusePlan(plan, world)) {
      if (context.onPlanningRequest && this.captureRequest) {
        const captureStart = performance.now();
        this.captureRequest(this.attempts + 1, agentId, world, context);
        start += performance.now() - captureStart;
      }
      const buildStart = performance.now();
      const built = this.buildForTurn(agentId, world, context);
      buildMs = performance.now() - buildStart;
      this.attempts++;
      if (!built.actions.length) {
        this.planCache.delete(agentId);
        this.diagnostics.selections.push({
          agentId, tick: context.tick, actionType: null, cache: "miss", attemptId: this.attempts,
          buildMs, refusal: built.planning,
        });
        this.diagnostics.reactionTimesMs.push(performance.now() - start);
        return null;
      }
      this.diagnostics.plansBuilt += 1;
      built.actions.forEach((action, stepIndex) => {
        action.planId = built.id;
        action.stepIndex = stepIndex;
      });
      newPlan = structuredClone(built);
      this.diagnostics.plans.push(newPlan);
      plan = structuredClone(built);
      this.planCache.set(agentId, plan);
    }

    const action = plan.actions.shift() ?? null;
    if (action) {
      this.diagnostics.actionsSelected += 1;
    }
    this.diagnostics.reactionTimesMs.push(performance.now() - start);
    const selection = { agentId, tick: context.tick, planId: plan.id, actionType: action?.actionType ?? null };
    this.diagnostics.selections.push(buildMs === undefined
      ? { ...selection, cache: "hit" }
      : { ...selection, cache: "miss", attemptId: this.attempts, buildMs });
    if (newPlan) context.onPlanBuilt?.(newPlan);
    return action;
  }

  onActionResult(result: ActionResult, _world: WorldState): void {
    if (!result.success) {
      this.diagnostics.failedActions += 1;
      this.planCache.delete(result.action.agentId);
    }
  }

  onWorldEvent(event: WorldEvent, _world: WorldState): void {
    if (event.type === "resource_shifted") {
      this.planCache.clear();
    }
    if (event.type === "conflict_detected") {
      this.diagnostics.conflictsDetected += 1;
    }
    if (event.type === "conflict_resolved") {
      this.diagnostics.conflictsResolved += 1;
    }
  }

  getDiagnostics(): PluginDiagnostics {
    return structuredClone(this.diagnostics);
  }

  // Timings are not part of a decision. A replay must rebuild the actual cache.
  replayState(): unknown {
    return { attempts: this.attempts, plansBuilt: this.diagnostics.plansBuilt, planCache: this.planCache };
  }

  getPlanCount(): number {
    return this.diagnostics.plansBuilt;
  }

  protected createPlan(agentId: AgentId, task: SimTask | undefined, actions: SimAction[], context: PlanningContext): AiPlan {
    const involved = new Set<AgentId>([agentId]);
    const expected = new Map<string, WorldFact>();
    for (const action of actions) {
      involved.add(action.agentId);
      for (const targetAgentId of action.targetAgentIds) involved.add(targetAgentId);
      for (const literal of [literalForAction(action), ...action.expectedLiterals]) {
        expected.set(literal.key, { key: literal.key, weight: Math.max(expected.get(literal.key)?.weight ?? 0, literal.weight) });
      }
    }

    return {
      id: `${this.id}-plan-${context.tick}-${agentId}-${this.diagnostics.plansBuilt + 1}`,
      agentId,
      architecture: this.architecture,
      goalTaskId: task?.id ?? actions[0]?.taskId,
      createdAtTick: context.tick,
      actions,
      taskTypes: actions.map((action) => action.taskType),
      involvedAgentIds: [...involved],
      semanticRisk: average(actions.map((action) => action.narrativeRisk)),
      expectedLiterals: [...expected.values()],
    };
  }

  protected waitPlan(agentId: AgentId, context: PlanningContext, world: WorldState,
                     blocked?: { task: SimTask; reason: string }): AiPlan {
    if (world.rules === "settlement") return this.createPlan(agentId, blocked?.task, [], context);
    const action = makeAction({
      pluginId: this.id,
      agentId,
      tick: context.tick,
      index: 0,
      name: blocked
        ? `Wait for ${blocked.task.id}: ${blockedStep(blocked.reason)} (${blocked.reason})`
        : "Wait for a relevant task",
      taskId: blocked?.task.id,
      actionType: "wait",
      taskType: "wait",
      cost: 0.2,
      narrativeRisk: 0,
      effects: world.rules === "medicine" ? [] : [{ kind: "addFact", fact: { key: `wait:${agentId}:${context.tick}`, weight: 0.1 } }],
    });
    return this.createPlan(agentId, blocked?.task, [action], context);
  }

  protected isPlanStillUsable(plan: AiPlan, world: WorldState): boolean {
    if (plan.goalTaskId && world.tasks[plan.goalTaskId]?.status !== "open") return false;
    const next = plan.actions[0];
    if (!next) return false;
    return canApplyAction(next, world).ok;
  }

  private createDiagnostics(): PluginDiagnostics {
    return {
      pluginId: this.id,
      architecture: this.architecture,
      plansBuilt: 0,
      actionsSelected: 0,
      failedActions: 0,
      reactionTimesMs: [],
      selections: [],
      plans: [],
      conflictsDetected: 0,
      conflictsResolved: 0,
      notes: [],
    };
  }
}

export class GomHtfPlugin extends BasePlugin {
  readonly id = "gom-htf" as const;
  readonly architecture = "GOM_HTF" as const;
  private intentions = new Map<AgentId, IntentionState>();
  private invalidated = new Map<AgentId, NonNullable<PlanningTrace["replan"]>>();
  private refusals = new Map<AgentId, string>();

  replayState(): unknown {
    return { base: super.replayState(), intentions: this.intentions, invalidated: this.invalidated, refusals: this.refusals };
  }

  protected captureRequest(attemptId: number, agentId: AgentId, world: WorldSnapshot, context: PlanningContext): void {
    const ranked = rankGoals(world, agentId);
    if (context.onInactiveRequest && !ranked.selectedTaskId) {
      const satisfied = world.agents[agentId]!.activeTasks.find((id) => {
        const task = world.tasks[id];
        return task && (task.status === "completed" || task.status === "open" && isPredicateSatisfied(task.goal, world, agentId));
      });
      const status = satisfied ? "already_satisfied" : ranked.goals.length ? "blocked_before_search" : "no_active_goal";
      context.onInactiveRequest({ attemptId, agentId, tick: world.tick, status, taskId: satisfied ?? ranked.goals[0]?.taskId });
      return;
    }
    context.onPlanningRequest?.(structuredClone({
      attemptId, targetTaskId: ranked.selectedTaskId, scenario: context.scenario, world: { ...world, events: [] },
      intentions: this.intentions.get(agentId) ?? createIntentions(agentId),
      limits: context.searchLimits ?? defaultSearchLimits,
      replan: this.invalidated.get(agentId),
    }));
  }

  initialize(world: WorldState): PluginInitResult {
    this.intentions.clear();
    this.invalidated.clear();
    this.refusals.clear();
    return super.initialize(world);
  }

  selectAction(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): SimAction | null {
    const state = this.intentions.get(agentId);
    if (state?.pending || state?.lastActionTick === world.tick) return null;
    const key = this.refusals.get(agentId);
    if (key !== undefined) {
      const start = performance.now();
      if (key === refusalKey(world, agentId)) {
        this.diagnostics.selections.push({ agentId, tick: context.tick, actionType: null, cache: "hit" });
        this.diagnostics.reactionTimesMs.push(performance.now() - start);
        return null;
      }
      this.refusals.delete(agentId);
    }
    return super.selectAction(agentId, world, context);
  }

  protected reusePlan(plan: AiPlan, world: WorldSnapshot): boolean {
    if (world.rules === "settlement" || !plan.actions.length) return false;
    if (this.invalidate(plan, world, world.tick) || rankGoals(world, plan.agentId).selectedTaskId !== plan.goalTaskId) return false;
    const state = this.intentions.get(plan.agentId)!;
    return !!selectIntentionAction(state, world, ({ goal }) =>
      goal.taskId === plan.goalTaskId ? plan.actions[0]! : null);
  }

  buildPlan(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan {
    const state = structuredClone(this.intentions.get(agentId) ?? createIntentions(agentId));
    return this.planIntention(state, world, context);
  }

  protected buildForTurn(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan {
    const state = this.intentions.get(agentId) ?? createIntentions(agentId);
    this.intentions.set(agentId, state);
    const plan = this.planIntention(state, world, context);
    const replan = this.invalidated.get(agentId);
    if (replan) plan.planning!.replan = replan;
    if (plan.actions.length) this.invalidated.delete(agentId);
    else if (world.rules === "medicine") this.refusals.set(agentId, refusalKey(world, agentId));
    return plan;
  }

  planIntention(state: IntentionState, world: WorldSnapshot, context: PlanningContext): AiPlan {
    const { agentId } = state;
    const trace: PlanningTrace = { goals: [], methods: [], searches: [], rejected: [] };
    const previous = state.lastTaskId;
    const previousMethod = previous && state.intentions[previous]?.method;
    let actions: SimAction[] = [];
    const selected = selectIntentionAction(state, world, (intention, protectedItems) => {
      actions = planGoal(world, agentId, intention.goal, protectedItems, trace, context.searchMode, context.searchLimits);
      return actions[0] ?? null;
    });
    if (world.rules === "settlement") {
      const current = selected?.taskId;
      const method = current && trace.methods.at(-1)?.name;
      if (previous && (previous !== current || previousMethod !== method)) {
        const prior = state.intentions[previous]!;
        const resumed = !!current && current !== previous && state.intentions[current]!.completedSteps.length > 0;
        const reason = state.cause ?? prior.reason ?? (prior.status === "completed" ? "completed"
          : previous === current ? "method_changed" : "higher_priority");
        trace.change = { from: previous, to: current, reason, resumed };
      }
      if (current) {
        state.intentions[current]!.method = method;
        delete state.cause;
      }
    }
    for (const intention of Object.values(state.intentions)) {
      if (intention.status === "completed" || intention.status === "failed") continue;
      trace.goals.push(intention.goal);
      const { taskId } = intention.goal;
      if (intention.reason && !trace.rejected.some((r) => r.taskId === taskId)) {
        trace.rejected.push({ taskId, reason: intention.reason });
      }
    }
    if (!selected) trace.reason = trace.rejected[0]?.reason ?? "no_active_goal";
    const task = selected?.taskId ? world.tasks[selected.taskId] : undefined;
    return { ...this.createPlan(agentId, task, selected ? actions : [], context), planning: trace };
  }

  private invalidate(plan: AiPlan, world: WorldSnapshot, nextTick: number, failure?: string): boolean {
    const reason = failure ?? continuationError(plan, world, nextTick);
    if (!reason) return false;
    this.planCache.delete(plan.agentId);
    this.invalidated.set(plan.agentId, { previousPlanId: plan.id, tick: world.tick, reason });
    return true;
  }

  onActionResult(result: ActionResult, world: WorldState): void {
    const actor = result.action.agentId;
    recordIntentionResult(this.intentions.get(actor)!, result, world);
    const plan = this.planCache.get(actor);
    if (plan && world.rules !== "settlement") {
      this.invalidate(plan, world, result.tick + 1, result.success ? undefined : result.reason ?? "action_failed");
    }
    super.onActionResult(result, world);
  }

  onWorldEvent(event: WorldEvent, world: WorldState): void {
    if (event.type !== "resource_shifted") super.onWorldEvent(event, world);
    if (world.rules === "settlement") {
      for (const [actor, state] of this.intentions) {
        if (!state.lastTaskId) continue;
        const task = world.tasks[state.lastTaskId];
        if (actor === event.agentId && ["illness_started", "recovered"].includes(event.type)) {
          state.cause = event.type;
        } else if (event.type === "order_refused" && event.taskId === state.lastTaskId) {
          state.cause = "order_refused";
        } else if (event.type === "stock_changed" && event.payload.status === "fulfilled" &&
            (task?.ownerId === event.payload.from || task?.ownerId === event.payload.to)) {
          state.cause = "sale";
        }
      }
      return;
    }
    if (event.type === "plan_built" || event.type.startsWith("action_")) return;
    for (const plan of this.planCache.values()) {
      if (event.type === "agent_moved" && event.agentId !== plan.agentId) continue;
      const state = this.intentions.get(plan.agentId)!;
      if (state.pending || !plan.actions.length) continue;
      const nextTick = state.lastActionTick === world.tick ? world.tick + 1 : world.tick;
      this.invalidate(plan, world, nextTick);
    }
  }
}

class ScriptedPlugin extends BasePlugin {
  readonly id = "scripted" as const;
  readonly architecture = "SCRIPTED" as const;

  buildPlan(agentId: AgentId, world: WorldSnapshot, context: PlanningContext): AiPlan {
    const agent = getAgent(world, agentId);
    if (world.rules === "settlement") return this.settlement(agentId, world, context, this.id);
    // Keep assignment order even when another goal could bypass a blocked delivery.
    for (const id of agent.activeTasks) {
      const task = world.tasks[id];
      if (!task || (task.status !== "open" && task.status !== "blocked")) continue;
      if (!taskIsAvailable(task, world, agentId)) {
        if (world.rules !== "medicine") continue;
        const reason = medicineObstacle(task, world, agentId) ?? "blocked";
        return this.waitPlan(agentId, context, world, { task, reason });
      }

      // Bind the current item and destination without scoring alternative plans.
      return buildTaskPlan(this.id, this.architecture, agent, task, world, context, {
        style: "scripted",
        includeCoordination: false,
        preferRoleSafety: true,
        includeReportStep: false,
      });
    }
    return this.waitPlan(agentId, context, world);
  }
}

class GoapPlugin extends BasePlugin {
  readonly id = "goap" as const;
  readonly architecture = "GOAP" as const;

  buildPlan(agentId: AgentId, worldSnapshot: WorldSnapshot, context: PlanningContext): AiPlan {
    if (worldSnapshot.rules === "settlement") return this.settlement(agentId, worldSnapshot, context, this.id);
    const world = worldSnapshot as WorldState;
    const agent = getAgent(world, agentId);
    const tasks = candidateTasksForAgent(agent, world).slice(0, this.constants.searchLimit);
    if (tasks.length === 0) return this.waitPlan(agentId, context, world);

    const candidates = tasks.map((task) => buildTaskPlan(this.id, this.architecture, agent, task, world, context, {
      style: "goap",
      includeCoordination: false,
      preferRoleSafety: false,
      includeReportStep: false,
    }));
    candidates.sort((a, b) => planCost(a) - planCost(b) || b.semanticRisk - a.semanticRisk);
    return candidates[0]!;
  }
}

class HtnPlugin extends BasePlugin {
  readonly id = "htn" as const;
  readonly architecture = "HTN" as const;

  buildPlan(agentId: AgentId, worldSnapshot: WorldSnapshot, context: PlanningContext): AiPlan {
    if (worldSnapshot.rules === "settlement") return this.settlement(agentId, worldSnapshot, context, this.id);
    const world = worldSnapshot as WorldState;
    const agent = getAgent(world, agentId);
    const task = agent.activeTasks.map((taskId) => world.tasks[taskId]).find((candidate) => candidate && taskIsAvailable(candidate, world, agent.id));
    if (!task) return this.waitPlan(agentId, context, world);
    return buildTaskPlan(this.id, this.architecture, agent, task, world, context, {
      style: "htn",
      includeCoordination: false,
      preferRoleSafety: true,
      includeReportStep: true,
    });
  }
}

class GhtnPlugin extends BasePlugin {
  readonly id = "ghtn" as const;
  readonly architecture = "GHTN" as const;

  buildPlan(agentId: AgentId, worldSnapshot: WorldSnapshot, context: PlanningContext): AiPlan {
    if (worldSnapshot.rules === "settlement") return this.settlement(agentId, worldSnapshot, context, this.id);
    const world = worldSnapshot as WorldState;
    const agent = getAgent(world, agentId);
    const tasks = candidateTasksForAgent(agent, world);
    if (tasks.length === 0) return this.waitPlan(agentId, context, world);
    const scored = tasks
      .map((task) => ({ task, score: task.priority + roleScore(agent, task) + urgencyScore(task, context.tick) }))
      .sort((a, b) => b.score - a.score);
    return buildTaskPlan(this.id, this.architecture, agent, scored[0]!.task, world, context, {
      style: "ghtn",
      includeCoordination: false,
      preferRoleSafety: true,
      includeReportStep: false,
    });
  }
}

class MaHtnPlugin extends BasePlugin {
  readonly id = "ma-htn" as const;
  readonly architecture = "MA_HTN" as const;

  buildPlan(agentId: AgentId, worldSnapshot: WorldSnapshot, context: PlanningContext): AiPlan {
    if (worldSnapshot.rules === "settlement") return this.settlement(agentId, worldSnapshot, context, this.id);
    const world = worldSnapshot as WorldState;
    const agent = getAgent(world, agentId);
    const tasks = candidateTasksForAgent(agent, world);
    if (tasks.length === 0) return this.waitPlan(agentId, context, world);
    const groupTask = tasks.find((task) => task.assignedAgentIds.length > 1 || task.taskKind === "assignment");
    const task = groupTask ?? tasks[0]!;
    return buildTaskPlan(this.id, this.architecture, agent, task, world, context, {
      style: "ma-htn",
      includeCoordination: true,
      preferRoleSafety: true,
      includeReportStep: false,
    });
  }
}

type PlanStyle = "scripted" | "goap" | "htn" | "ghtn" | "ma-htn";

function buildTaskPlan(
  pluginId: AiPluginId,
  architecture: AiArchitecture,
  agent: Agent,
  task: SimTask,
  world: WorldState,
  context: PlanningContext,
  options: {
    style: PlanStyle;
    includeCoordination: boolean;
    preferRoleSafety: boolean;
    includeReportStep: boolean;
  },
): AiPlan {
  const actions: SimAction[] = [];
  let index = 0;
  let virtualLocation = agent.locationId;
  const targetItem = findItemForTask(task, world);
  const medicine = world.rules === "medicine";
  const coordinate = !medicine && options.includeCoordination;
  const roleMismatch = task.roleId ? !agent.roles.some((role) => role.id === task.roleId) : false;
  const baseRisk = roleMismatch && !options.preferRoleSafety ? 0.55 : roleMismatch ? 0.25 : 0.05;
  const baseInvolvedIds = task.assignedAgentIds.length > 0 ? task.assignedAgentIds : [agent.id];
  const involvedIds = coordinate ? coordinatedInvolvedAgents(agent, task, world, baseInvolvedIds) : baseInvolvedIds;

  if (coordinate && involvedIds.length > 1) {
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: `Coordinate ${task.name}`,
      actionType: "coordinate",
      taskId: task.id,
      taskType: "coordinate",
      targetAgentIds: involvedIds.filter((id) => id !== agent.id),
      semanticTags: ["social", "coordination", ...task.semanticTags],
      cost: 2.2,
      narrativeRisk: 0.05,
      effects: [
        { kind: "addFact", fact: { key: `coordination:${task.id}`, weight: 1.4 } },
      ],
    }));
  }

  if (targetItem && coordinate && taskRequiresItem(task)) {
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: `Reserve ${targetItem.name}`,
      actionType: "reserve",
      taskId: task.id,
      taskType: "coordinate",
      targetItemId: targetItem.id,
      semanticTags: ["reservation", ...task.semanticTags],
      cost: 0.8,
      narrativeRisk: 0.03,
      preconditions: [{ kind: "itemAvailable", itemId: targetItem.id }],
      effects: [
        { kind: "reserveItem", itemId: targetItem.id },
        { kind: "addFact", fact: { key: `reserved:${targetItem.id}:for:${task.id}`, weight: 0.8 } },
      ],
    }));
  }

  if (!medicine && (options.style === "htn" || options.style === "ghtn")) {
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: `Prepare method for ${task.taskType}`,
      actionType: options.style === "ghtn" ? "social" : "work",
      taskId: task.id,
      taskType: task.taskType,
      semanticTags: ["method", ...task.semanticTags],
      cost: options.style === "ghtn" ? 1.2 : 1.8,
      narrativeRisk: baseRisk,
      effects: [{ kind: "addFact", fact: { key: `prepared:${task.id}:${pluginId}`, weight: 0.7 } }],
    }));
  }

  if (targetItem && taskRequiresItem(task) && !agent.inventory.includes(targetItem.id)) {
    if (targetItem.locationId) {
      const move = makeMoveActions(pluginId, agent.id, virtualLocation, targetItem.locationId, task, world, context, index);
      actions.push(...move.actions);
      index = move.nextIndex;
      virtualLocation = targetItem.locationId;
    }
    const riskyGoapTake = !medicine && options.style === "goap" && (targetItem.state.reservedBy || agent.traits.includes("greedy") || roleMismatch);
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: riskyGoapTake ? `Opportunistically take ${targetItem.name}` : `Collect ${targetItem.name}`,
      actionType: "collect",
      taskId: task.id,
      taskType: task.taskType === "collect_resource" ? "collect_resource" : targetItem.affordances[0]?.taskType ?? "collect_resource",
      targetItemId: targetItem.id,
      semanticTags: [...task.semanticTags, ...targetItem.tags],
      cost: medicine ? 1 : riskyGoapTake ? 0.7 : 1.4,
      narrativeRisk: riskyGoapTake ? 0.7 : baseRisk,
      preconditions: [
        { kind: "agentAt", locationId: targetItem.locationId ?? virtualLocation },
        { kind: "itemAvailable", itemId: targetItem.id },
      ],
      effects: medicine ? [{ kind: "transferItemToAgent", itemId: targetItem.id }] : [
        { kind: "transferItemToAgent", itemId: targetItem.id },
        { kind: "addFact", fact: { key: `item:${targetItem.id}:${targetItem.singleUse ? "collected-for" : "used-for"}:${task.id}`, weight: 1.1 } },
      ],
    }));
  } else if (options.style === "goap" && task.taskType === "resolve_conflict" && agent.traits.includes("aggressive")) {
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: `Force shortcut for ${task.name}`,
      actionType: "social",
      taskId: task.id,
      taskType: "resolve_conflict",
      targetAgentIds: involvedIds.filter((id) => id !== agent.id),
      semanticTags: ["shortcut", "risk", ...task.semanticTags],
      cost: 0.5,
      narrativeRisk: 0.85,
      effects: [{ kind: "addFact", fact: { key: `shortcut:${task.id}`, weight: 1.5 } }],
    }));
  }

  if (task.targetLocationId) {
    const move = makeMoveActions(pluginId, agent.id, virtualLocation, task.targetLocationId, task, world, context, index);
    actions.push(...move.actions);
    index = move.nextIndex;
    virtualLocation = task.targetLocationId;
  }

  const completionPreconditions = [
    { kind: "taskStatus", taskId: task.id, status: "open" } as const,
    ...(task.targetLocationId ? [{ kind: "agentAt", locationId: task.targetLocationId } as const] : []),
    ...(targetItem && taskRequiresItem(task) ? [{ kind: "hasItem", itemId: targetItem.id } as const] : []),
  ];
  actions.push(makeAction({
    pluginId,
    agentId: agent.id,
    tick: context.tick,
    index: index++,
    name: `Complete ${task.name}`,
    actionType: "complete",
    taskId: task.id,
    taskType: task.taskType,
    targetAgentIds: (isMeal(task) ? task.targetEntityIds : involvedIds).filter((id) => id !== agent.id),
    semanticTags: task.semanticTags,
    cost: medicine ? 1 : completionCost(options.style, task),
    narrativeRisk: baseRisk,
    preconditions: completionPreconditions,
    effects: structuredClone(task.effects),
  }));

  if (!medicine && options.includeReportStep) {
    actions.push(makeAction({
      pluginId,
      agentId: agent.id,
      tick: context.tick,
      index: index++,
      name: `Report completion of ${task.name}`,
      actionType: "social",
      taskId: task.id,
      taskType: task.taskType,
      semanticTags: ["report", ...task.semanticTags],
      cost: 1,
      narrativeRisk: 0.02,
      preconditions: [{ kind: "taskStatus", taskId: task.id, status: "completed" }],
      effects: [{ kind: "addFact", fact: { key: `reported:${task.id}`, weight: 0.5 } }],
    }));
  }

  const temp = new AnonymousPlanFactory(pluginId, architecture);
  return temp.create(agent.id, task, actions, context);
}

class AnonymousPlanFactory extends BasePlugin {
  readonly id: AiPluginId;
  readonly architecture: AiArchitecture;

  constructor(id: AiPluginId, architecture: AiArchitecture) {
    super();
    this.id = id;
    this.architecture = architecture;
  }

  buildPlan(): AiPlan {
    throw new Error("AnonymousPlanFactory cannot build plans.");
  }

  create(agentId: AgentId, task: SimTask, actions: SimAction[], context: PlanningContext): AiPlan {
    return this.createPlan(agentId, task, actions, context);
  }
}

function makeMoveActions(
  pluginId: AiPluginId,
  agentId: AgentId,
  from: string,
  to: string,
  task: SimTask,
  world: WorldState,
  context: PlanningContext,
  startIndex: number,
): { actions: SimAction[]; nextIndex: number } {
  const path = shortestPath(world, from, to);
  const actions: SimAction[] = [];
  let index = startIndex;
  let current = from;
  for (const step of path.slice(1)) {
    actions.push(makeAction({
      pluginId,
      agentId,
      tick: context.tick,
      index: index++,
      name: `Move from ${current} to ${step}`,
      actionType: "move",
      taskId: task.id,
      taskType: "move",
      targetLocationId: step,
      semanticTags: ["movement"],
      cost: 1,
      narrativeRisk: 0,
      preconditions: [{ kind: "agentAt", locationId: current }],
      effects: [{ kind: "moveAgent", to: step }],
    }));
    current = step;
  }
  return { actions, nextIndex: index };
}

function makeAction(args: {
  pluginId: AiPluginId;
  agentId: AgentId;
  tick: number;
  index: number;
  name: string;
  actionType: SimAction["actionType"];
  taskType: string;
  taskId?: string;
  targetLocationId?: string;
  targetItemId?: string;
  targetAgentIds?: AgentId[];
  semanticTags?: string[];
  cost: number;
  narrativeRisk: number;
  preconditions?: SimAction["preconditions"];
  effects: WorldEffect[];
}): SimAction {
  const expectedLiterals = args.effects.flatMap((effect): WorldFact[] => {
    if (effect.kind === "addFact") return [effect.fact];
    if (effect.kind === "completeTask") return [{ key: `task:${effect.taskId}:completed`, weight: 1.2 }];
    if (effect.kind === "resolveConflict") return [{ key: `conflict:${effect.key}:resolved`, weight: 1.6 }];
    return [];
  });
  return {
    id: `${args.pluginId}-${args.tick}-${args.agentId}-${args.index}`,
    agentId: args.agentId,
    name: args.name,
    actionType: args.actionType,
    taskId: args.taskId,
    targetLocationId: args.targetLocationId,
    targetItemId: args.targetItemId,
    targetAgentIds: args.targetAgentIds ?? [],
    taskType: args.taskType,
    semanticTags: args.semanticTags ?? [],
    preconditions: args.preconditions ?? [],
    effects: args.effects,
    cost: args.cost,
    narrativeRisk: args.narrativeRisk,
    expectedLiterals,
  };
}

function isPluginId(value: string): value is AiPluginId {
  return Object.hasOwn(pluginRegistry, value);
}

function roleScore(agent: Agent, task: SimTask): number {
  if (!task.roleId) return 0;
  return agent.roles.some((role) => role.id === task.roleId) ? 3 : -2;
}

function urgencyScore(task: SimTask, tick: number): number {
  if (!task.deadlineTick) return 0;
  return Math.max(0, 5 - Math.floor((task.deadlineTick - tick) / 10));
}

function completionCost(style: PlanStyle, task: SimTask): number {
  if (style === "goap") return task.priority >= 8 ? 0.8 : 1;
  if (style === "ma-htn") return 1.8;
  if (style === "ghtn") return 1.2;
  return 1.5;
}

function planCost(plan: AiPlan): number {
  return plan.actions.reduce((sum, action) => sum + action.cost, 0);
}

function coordinatedInvolvedAgents(agent: Agent, task: SimTask, world: WorldState, baseInvolvedIds: AgentId[]): AgentId[] {
  if (baseInvolvedIds.length > 1) return baseInvolvedIds;
  if (!["help_ally", "organization_assignment", "protect_witness", "resolve_conflict"].includes(task.taskType)) return baseInvolvedIds;

  const organizationIds = new Set(agent.organizationMemberships.map((membership) => membership.organizationId));
  const teammate = Object.values(world.agents)
    .filter((candidate) => candidate.id !== agent.id)
    .filter((candidate) => candidate.organizationMemberships.some((membership) => organizationIds.has(membership.organizationId)))
    .sort((a, b) => (agent.relations[b.id]?.trust ?? 0) - (agent.relations[a.id]?.trust ?? 0) || a.id.localeCompare(b.id))[0];
  return teammate ? [agent.id, teammate.id] : baseInvolvedIds;
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
