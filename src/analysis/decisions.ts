import { isDeepStrictEqual } from "node:util";
import { ObstacleLog } from "../quests/obstacles.js";
import { createScenario } from "../scenario.js";
import { settlementOptions } from "../settlement/methods.js";
import type { SimulationResult } from "../types.js";
import { advanceWorldTick, applyAction, finishWorldTick, isMeal } from "../world.js";

type Main = Pick<SimulationResult, "config" | "actionResults" | "world">;
const increment = (counts: Record<string, number>, key: string) => counts[key] = (counts[key] ?? 0) + 1;

// Only the uninterrupted main run counts here. Closing a blockage through
// expiry, refusal or a late meal is not the same as completing its task.
export function settlementOutcomes({ world, obstacles, config }: Pick<SimulationResult, "world" | "obstacles" | "config">) {
  const tasks = Object.values(world.tasks);
  const blocked = new Set<string>();
  const windows = new Map<string, number>();
  for (const { taskId, decisionTick, deadlineTick } of obstacles!) {
    blocked.add(taskId);
    if (decisionTick <= deadlineTick && deadlineTick < config.iterations && !windows.has(taskId)) {
      windows.set(taskId, deadlineTick);
    }
  }
  let resolvedBlockedTasks = 0, dueObligations = 0, onTimeObligations = 0;
  for (const task of tasks) {
    const completion = task.pluginData.completedAtTick;
    const onTime = (deadline: number) => task.status === "completed" && task.deadlineMissedAtTick === undefined &&
      typeof completion === "number" && completion <= deadline;
    const window = windows.get(task.id);
    if (window !== undefined && onTime(window)) resolvedBlockedTasks++;
    if (task.deadlineTick === undefined || task.deadlineTick >= config.iterations) continue;
    const order = world.settlement!.orders[task.id];
    if (order && !order.history.some((entry) => entry.status === "accepted")) continue;
    dueObligations++;
    if (onTime(task.deadlineTick)) onTimeObligations++;
  }
  return { tasks: tasks.length, blockedTasks: blocked.size, observedBlockedTasks: windows.size,
    resolvedBlockedTasks, dueObligations, onTimeObligations };
}

export function completedByMethod({ world, actionResults }: Main) {
  const counts: Record<string, number> = {};
  for (const task of Object.values(world.tasks)) {
    if (task.status !== "completed" || task.deadlineMissedAtTick !== undefined) continue;
    const tick = task.pluginData.completedAtTick;
    if (typeof tick !== "number") throw new Error("Missing completion tick: " + task.id);
    const steps = actionResults.filter((r) => r.success && r.action.taskId === task.id &&
      r.tick <= tick).map((r) => r.action.taskType);
    const order = world.settlement!.orders[task.id];
    let method: string;
    if (isMeal(task)) {
      method = steps.includes("harvest") ? "harvest_meal" : steps.includes("cook") ? "cook_meal" : "serve_meal";
    } else if (order) {
      if (order.status !== "fulfilled") throw new Error("Unfulfilled order: " + task.id);
      method = steps.includes("forge_weapon") ? "forge_weapon" : steps.includes("forge_tool") ? "forge_tool" :
        ({ buy: "market_purchase", sell: "market_sale", supply: "supply_delivery", neighbor: "neighbor_delivery",
          forge: "stock_delivery" })[order.kind];
    } else if (task.taskType === "illness") {
      method = steps.includes("treat") ? "treat" : steps.includes("care") ? "care" : "recovery";
    } else {
      method = steps.find((s) => ["pay_tax", "pay_worker", "pay_soldier"].includes(s)) ?? "other";
    }
    increment(counts, method);
  }
  return counts;
}

// Reconstruct the options from the recorded turns, without invoking a controller
// or letting an alternative choice affect later turns.
export function legalFirstActions(main: Main) {
  const { config, actionResults } = main;
  const { world, initialConditions, onTick } = createScenario(config, "settlement");
  const log = new ObstacleLog(structuredClone(world.settlement!.stocks), config.settlement!.observationTicks);
  const counts: Record<string, number> = {};
  const plans = main.world.events.filter((e) => e.type === "plan_built");
  let next = 0, plan = 0;
  for (let tick = 0; tick < config.iterations; tick++) {
    world.tick = tick;
    advanceWorldTick(world, onTick!(world));
    log.observe(world);
    log.decisions(world, config.iterations);
    for (const actor of initialConditions!.turnOrder!) {
      const options = settlementOptions(world, actor);
      const n = new Set(options.map((o) => o.first.id)).size;
      const result = actionResults[next];
      const acted = result?.tick === tick && result.action.agentId === actor;
      if (n || acted) increment(counts, String(n));
      while (plans[plan]?.tick === tick && plans[plan]?.agentId === actor) {
        world.events.push(plans[plan++]!);
        world.counters.eventsCreated++;
      }
      if (!acted) continue;
      if (applyAction(result.action, world).success !== result.success) throw new Error("Action mismatch: " + result.action.id);
      next++;
      log.observe(world);
    }
    finishWorldTick(world);
    log.observe(world);
  }
  const state = (w: typeof world) => JSON.parse(JSON.stringify([w.tasks, w.settlement]));
  if (next !== actionResults.length || plan !== plans.length || !isDeepStrictEqual(state(world), state(main.world))) {
    throw new Error("Decision replay mismatch: " + config.seed);
  }
  return counts;
}
