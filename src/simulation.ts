import { attachMetrics } from "./metrics.js";
import { createAiPlugin, normalizePluginId } from "./plugins.js";
import { createScenario } from "./scenario.js";
import { traceSituations } from "./quests/situations.js";
import { advanceIntervention, currentRequest, receiveRequest, type Intervention } from "./quests/player.js";
import { ObstacleLog } from "./quests/obstacles.js";
import { advanceSettlementIntervention, startSettlementIntervention, type SettlementIntervention } from "./quests/settlement-player.js";
import type { ActionResult, AiPluginId, SimulationOptions, SimulationProgress, SimulationResult, SimulationRunHooks, WorldEvent } from "./types.js";
import { advanceWorldTick, applyAction, finishWorldTick, makeEvent, snapshotWorld } from "./world.js";

export function runSimulation(options: SimulationOptions, hooks: SimulationRunHooks = {}): SimulationResult {
  const pluginId = normalizePluginId(options.ai) as AiPluginId;
  const { config, world, initialConditions, onTick, replenishTasks } = createScenario({
    iterations: Math.max(0, options.iterations),
    agentCount: Math.max(1, options.agents),
    locationCount: Math.max(3, options.locations),
    seed: options.seed,
    settlement: options.settlement,
  }, options.scenario);
  const plugin = createAiPlugin(pluginId);
  plugin.initialize(world, config);
  plugin.hydrateWorld(world);
  for (const agent of Object.values(world.agents)) {
    plugin.hydrateAgent(agent, world);
  }

  const actionResults: ActionResult[] = [];
  const agentIds = initialConditions?.turnOrder ?? Object.keys(world.agents).sort();
  // The simulator owns the calendar. Planners only see events that have already reached the world.
  const observation = config.settlement ? {
    ...config, settlement: { ...config.settlement, threatTicks: [], illnesses: [], medicineRestocks: [] },
  } : config;
  let intervention: Intervention | undefined;
  const obstacles = config.settlement && new ObstacleLog(initialConditions!.world.settlement!.stocks, config.settlement.observationTicks);
  let settlementIntervention: SettlementIntervention | undefined;
  let awaitingRequest = !!(options.playerDecision || hooks.onRequest);
  let actionsApplied = 0;
  let lastEvent: WorldEvent | undefined;
  emitProgress(hooks, {
    phase: "start",
    tick: 0,
    totalTicks: config.iterations,
    actionsApplied,
    plansBuilt: 0,
    worldEvents: world.events.length,
  });

  const endTick = Math.min(config.iterations - 1, hooks.stopAfterTick ?? Infinity);
  for (let tick = 0; tick <= endTick; tick += 1) {
    world.tick = tick;
    for (const event of advanceWorldTick(world, onTick?.(world))) {
      lastEvent = event;
      plugin.onWorldEvent(event, world);
    }
    for (const event of replenishTasks?.(world) ?? []) {
      lastEvent = event;
      plugin.onWorldEvent(event, world);
    }

    if (obstacles) {
      obstacles.observe(world);
      const decisions = obstacles.decisions(world, config.iterations);
      for (const obstacle of decisions) {
        if (settlementIntervention) break;
        const decision = hooks.onSettlementDecision
          ? hooks.onSettlementDecision(structuredClone({ obstacle, world, actionResults, turnOrder: agentIds,
            schedule: initialConditions!.schedule, controller: plugin.replayState() }))
          : options.playerDecision;
        if (!decision) continue;
        if (decision === "help" && hooks.replayBranchId) world.branchId = hooks.replayBranchId;
        settlementIntervention = startSettlementIntervention(world, obstacle, decision);
      }
      if (settlementIntervention) {
        const event = advanceSettlementIntervention(world, settlementIntervention, config.settlement!);
        if (event) {
          plugin.onWorldEvent(event, world);
          obstacles.observe(world);
        }
      }
    } else if (awaitingRequest) {
      const situation = currentRequest(world);
      if (situation) {
        awaitingRequest = false;
        hooks.onRequest?.(structuredClone({ situation, world, actionResults, schedule: initialConditions?.schedule ?? [] }));
        if (hooks.replayBranchId) world.branchId = hooks.replayBranchId;
        if (options.playerDecision) intervention = receiveRequest(world, options.playerDecision, situation);
      }
    }
    const step = intervention && advanceIntervention(world, intervention);
    for (const event of step?.events ?? []) {
      lastEvent = event;
      plugin.onWorldEvent(event, world);
    }
    for (const agentId of agentIds) {
      if (step?.action.agentId === agentId) continue;
      const action = plugin.selectAction(agentId, snapshotWorld(world), {
        tick,
        scenario: observation,
        searchMode: options.searchMode,
        searchLimits: options.searchLimits,
        onPlanningRequest: hooks.onPlanningRequest,
        onInactiveRequest: hooks.onInactiveRequest,
        onPlanBuilt(plan) {
          const event = makeEvent(world, "plan_built", plan.id, plan.agentId, undefined, plan.goalTaskId);
          event.planId = plan.id;
          const pickup = plan.actions.find((step) => step.actionType === "collect");
          if (pickup?.targetItemId) {
            const at = pickup.preconditions.find((p) => p.kind === "agentAt");
            event.payload = { itemId: pickup.targetItemId, locationId: at?.locationId, stepIndex: pickup.stepIndex };
          }
          world.events.push(event);
          lastEvent = event;
          plugin.onWorldEvent(event, world);
        },
      });
      if (!action) continue;
      const result = applyAction(action, world);
      if (result.success) actionsApplied += 1;
      actionResults.push(result);
      plugin.onActionResult(result, world);
      for (const event of result.events) {
        lastEvent = event;
        plugin.onWorldEvent(event, world);
      }
      obstacles?.observe(world);
      emitProgress(hooks, {
        phase: "action",
        tick,
        totalTicks: config.iterations,
        agentId,
        action,
        lastEvent,
        actionsApplied,
        plansBuilt: plugin.getPlanCount(),
        worldEvents: world.events.length,
      });
    }

    for (const event of finishWorldTick(world)) {
      lastEvent = event;
      plugin.onWorldEvent(event, world);
    }
    obstacles?.observe(world);
    if (settlementIntervention?.status === "active" && tick === settlementIntervention.deadlineTick) {
      settlementIntervention.status = "failed";
      settlementIntervention.reason = "deadline";
    }
    emitProgress(hooks, {
      phase: "tick",
      tick,
      totalTicks: config.iterations,
      lastEvent,
      actionsApplied,
      plansBuilt: plugin.getPlanCount(),
      worldEvents: world.events.length,
    });
  }

  const result = attachMetrics({
    intervention,
    ...(obstacles && { obstacles: obstacles.history, settlementIntervention }),
    situations: traceSituations(world.events),
    initialConditions,
    config,
    pluginId,
    architecture: plugin.architecture,
    world,
    diagnostics: plugin.getDiagnostics(),
    actionResults,
  });
  emitProgress(hooks, {
    phase: "done",
    tick: config.iterations,
    totalTicks: config.iterations,
    lastEvent,
    actionsApplied,
    plansBuilt: result.diagnostics.plansBuilt,
    worldEvents: world.events.length,
  });
  return result;
}

export function defaultSimulationOptions(): SimulationOptions {
  return {
    ai: "goap",
    iterations: 250,
    agents: 40,
    locations: 12,
    seed: "nir-semester-2",
  };
}

function emitProgress(hooks: SimulationRunHooks, progress: SimulationProgress): void {
  hooks.onProgress?.(progress);
}
