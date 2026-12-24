import type { AgentId, SimAction, WorldSnapshot } from "../types.js";
import { applyAction, isMeal } from "../world.js";
import { confirmedStep, stepAction } from "./actions.js";
import { wages } from "./civic.js";
import { isFallback, settlementOptions, type SettlementOption } from "./methods.js";
import { availableStock } from "./stock.js";

function scripted(world: WorldSnapshot, actor: AgentId, options: SettlementOption[]) {
  const state = world.settlement!;
  const calls = options.filter((o) => o.name === "accept_visit" || o.name === "refuse_visit");
  if (calls.length) return calls[0];
  const civic = options.filter((o) => state.civic[o.taskId] || o.name === "offer_forge_weapons");
  if (civic.length) {
    const first = civic[0]!;
    if (first.name === "levy") {
      const balance = (o: SettlementOption) => {
        const effect = o.first.effects[0];
        return effect?.kind === "civic" ? availableStock(world, effect.targetId!, "money") : 0;
      };
      return civic.filter((o) => o.name === "levy" && o.taskId === first.taskId).sort((a, b) => balance(b) - balance(a))[0];
    }
    if (first.name === "pay_tax") {
      const entry = state.civic[first.taskId]!;
      if (entry.kind === "tax" && !availableStock(world, entry.family, "food") &&
          !availableStock(world, entry.family, "grain") && availableStock(world, entry.family, "money") === wages.tax) {
        return civic.find((o) => o.name === "defer" && o.taskId === first.taskId) ?? first;
      }
    }
    return first;
  }
  const orders = options.filter((o) => state.orders[o.taskId]?.executorId === actor && o.name !== "return_home")
    .sort((a, b) => a.deadlineTick! - b.deadlineTick!);
  const work = orders.find((o) => state.orders[o.taskId]!.status === "accepted");
  if (work) return work;
  const supply = options.find((o) => o.name.startsWith("offer_supply"));
  if (supply) return supply;
  const reply = orders[0];
  if (reply) {
    const order = state.orders[reply.taskId]!;
    if (actor === "smith" && agentHasForge(world, actor)) return;
    if (order.kind === "neighbor" && availableStock(world, order.from, order.resource) <= order.quantity) {
      return orders.find((o) => o.name === "refuse" && o.taskId === order.id);
    }
    return reply;
  }
  if (world.agents[actor]!.activeTasks.some((id) => {
    const o = state.orders[id];
    return o?.issuerId === actor && o.status === "accepted" && o.locationId === world.agents[actor]!.locationId;
  })) return;
  return options.find((o) => o.name === "meet_partner" || o.name === "return_home") ??
    options.filter((o) => world.tasks[o.taskId] && isMeal(world.tasks[o.taskId]!))
      .sort((a, b) => b.priority - a.priority)[0] ?? options[0];
}

function agentHasForge(world: WorldSnapshot, actor: AgentId) {
  return world.agents[actor]!.activeTasks.some((id) => {
    const order = world.settlement!.orders[id];
    return order?.executorId === actor && order.kind === "forge" && order.status === "accepted";
  });
}

// GOAP tests each local plan against actual effects. A possible future handover is not a credit.
function project(world: WorldSnapshot, option: SettlementOption): SimAction[] {
  const trial = structuredClone({ ...world, events: [] });
  const actions: SimAction[] = [];
  for (const step of option.steps) {
    while (step.kind !== "travel" || trial.agents[option.first.agentId]!.locationId !== step.to) {
      const action = stepAction(trial, option.first.agentId, option.taskId, step);
      if (!action || !confirmedStep(applyAction(action, trial))) return [];
      actions.push(action);
      trial.tick++;
      if (step.kind !== "travel") break;
    }
  }
  return actions;
}

function goap(world: WorldSnapshot, options: SettlementOption[]): SimAction[] {
  const candidates = options.map((option) => {
    const actions = project(world, option);
    return { actions, cost: actions.reduce((sum, action) => sum + action.cost, 0), priority: option.priority };
  }).filter((candidate) => candidate.actions.length);
  return candidates.sort((a, b) => b.priority - a.priority || a.cost - b.cost)[0]?.actions ?? [];
}

function roleScore(world: WorldSnapshot, actor: AgentId, option: SettlementOption) {
  const agent = world.agents[actor]!;
  const roleId = option.name === "harvest_meal" ? "farmer" : world.tasks[option.taskId]?.roleId ?? agent.roles[0]?.id;
  const role = agent.roles.find((r) => r.id === roleId);
  const remaining = (option.deadlineTick ?? Infinity) - world.tick;
  return option.priority + (role?.priority ?? 0) + Math.max(0, 10 - remaining);
}

// A shared assignment has one responsible actor. Others can still work on unrelated goals.
function maHtn(world: WorldSnapshot, actor: AgentId, options: SettlementOption[]) {
  for (const option of options) {
    const task = world.tasks[option.taskId];
    if (!task || task.assignedAgentIds.length === 1) return option;
    if (isMeal(task) || task.taskType === "tax" && actor !== "collector") {
      const peers = task.assignedAgentIds.filter((id) => id !== actor && id !== "collector" && !world.agents[id]!.occupation);
      if (peers.some((id) => settlementOptions(world, id).some((other) =>
        other.taskId === task.id && (other.ticks < option.ticks || other.ticks === option.ticks && id < actor)))) continue;
    }
    return option;
  }
}

export function settlementPlan(world: WorldSnapshot, actor: AgentId, policy: "scripted" | "goap" | "htn" | "ghtn" | "ma-htn"): SimAction[] {
  const all = settlementOptions(world, actor);
  if (policy === "scripted") {
    const chosen = scripted(world, actor, all);
    return chosen ? [chosen.first] : [];
  }
  // An explicit refusal or deferral is a fallback, not a cheap substitute for a feasible commitment.
  const options = all.filter((o) => !isFallback(o) || !all.some((other) => other.taskId === o.taskId && !isFallback(other)));
  if (policy === "goap") return goap(world, options);
  const agent = world.agents[actor]!;
  const position = (option: SettlementOption) => {
    const i = agent.activeTasks.indexOf(option.taskId);
    return i < 0 ? Infinity : i;
  };
  if (policy === "ghtn") options.sort((a, b) => roleScore(world, actor, b) - roleScore(world, actor, a));
  if (policy === "htn") options.sort((a, b) => position(a) - position(b));
  if (policy === "ma-htn") {
    options.sort((a, b) => Number(!!b.waitFor) - Number(!!a.waitFor) || b.priority - a.priority);
    const chosen = maHtn(world, actor, options);
    return chosen ? [chosen.first] : [];
  }
  return options.length ? [options[0]!.first] : [];
}
