import type { Agent, AgentId, NeedKey, RoleId, SimTask, TaskId, WorldSnapshot } from "../types.js";
import { getAgent, hardDeadline, isMeal, taskIsAvailable } from "../world.js";
import { settlementOptions } from "../settlement/methods.js";
import { availableStock } from "../settlement/stock.js";

interface Motive {
  source: "guild" | "family" | "personal";
  roleId: RoleId;
  need: NeedKey;
  relatedAgentId?: AgentId;
}

export interface RankedGoal extends Motive {
  taskId: TaskId;
  deadlineTick?: number;
  available: boolean;
  blockedReason?: string;
  components: {
    taskPriority: number;
    rolePriority: number;
    need: number;
    relationship: number;
    urgency: number;
  };
  score: number;
}

function motiveFor(world: WorldSnapshot, agent: Agent, task: SimTask): Motive | undefined {
  const order = world.guildOrders[task.id];
  if (order) {
    if (order.status !== "accepted" || order.courierId !== agent.id) return;
    return { source: "guild", roleId: "healer", need: "duty", relatedAgentId: order.issuerId };
  }
  if (isMeal(task) && task.roleId) {
    const person = task.targetEntityIds[0];
    return person && person !== agent.id
      ? { source: "family", roleId: task.roleId, need: "food", relatedAgentId: person }
      : { source: "personal", roleId: task.roleId, need: "food" };
  }
  if (task.semanticTags.includes("family")) {
    const relative = task.targetEntityIds.find((id) => world.agents[id]);
    return { source: "family", roleId: "family", need: "social", relatedAgentId: relative };
  }
  const roleId = task.roleId ?? agent.roles[0]?.id;
  if (roleId) return { source: "personal", roleId, need: "safety" };
}

function compareGoals(a: RankedGoal, b: RankedGoal): number {
  if (a.score !== b.score) return b.score - a.score;
  const first = a.deadlineTick ?? Infinity;
  const second = b.deadlineTick ?? Infinity;
  if (first !== second) return first - second;
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}

function settlementGoals(world: WorldSnapshot, agent: Agent): RankedGoal[] {
  const state = world.settlement!;
  const options = settlementOptions(world, agent.id);
  const ids = new Set([...agent.activeTasks, ...options.map((o) => o.taskId)]);
  const goals: RankedGoal[] = [];
  for (const taskId of ids) {
    const task = world.tasks[taskId];
    const option = options.find((o) => o.taskId === taskId);
    if (!option && (!task || task.status !== "open" || !task.assignedAgentIds.includes(agent.id))) continue;
    const meal = task && isMeal(task);
    const order = state.orders[taskId];
    const request = option?.steps[0];
    const resource = order?.resource ?? (request?.kind === "order" && request.step === "offer" ? request.request.resource : undefined);
    const relatedAgentId = meal ? task!.targetEntityIds[0] : order?.executorId === agent.id ? order.issuerId : option?.waitFor;
    const role = agent.roles.find((r) => r.id === task?.roleId) ?? agent.roles[0]!;
    const seekingFood = (resource === "food" || resource === "grain") && order?.kind !== "sell" &&
      (!order || order.issuerId === agent.id);
    const need: NeedKey = meal || seekingFood ? "food" : state.civic[taskId]?.kind === "illness" ? "safety"
      : order?.kind === "sell" || resource === "tools" ? "wealth" : "duty";
    const source = meal && relatedAgentId !== agent.id ? "family" : "personal";
    const deadlineTick = option?.deadlineTick ?? task?.deadlineTick;
    const beneficiary = meal && relatedAgentId ? getAgent(world, relatedAgentId) : agent;
    const relation = relatedAgentId && agent.relations[relatedAgentId];
    const components = {
      taskPriority: option?.priority ?? task!.priority, rolePriority: role.priority,
      need: beneficiary.needs[need] / 10, relationship: relation ? (relation.trust - relation.conflict) / 2 : 0,
      urgency: Math.max(0, 10 - ((deadlineTick ?? Infinity) - world.tick)),
    };
    let blockedReason: string | undefined;
    if (!option) {
      if (agent.occupation) blockedReason = agent.occupation.kind;
      else if (meal) {
        const family = task!.ownerId!;
        const reserved = (["food", "grain"] as const).some((r) => state.stocks[family]![r] && !availableStock(world, family, r));
        blockedReason = reserved ? "reserved_stock" : "waiting_for_food";
      } else if (order && order.status === "offered") blockedReason = "awaiting_reply";
      else blockedReason = "awaiting_partner";
    }
    goals.push({ taskId, roleId: role.id, source, need, relatedAgentId, deadlineTick, components,
      score: Object.values(components).reduce((sum, value) => sum + value, 0), available: !!option, blockedReason });
  }
  return goals;
}

// Keep blocked goals visible, but only select a goal the NPC can pursue now.
export function rankGoals(world: WorldSnapshot, agentId: AgentId) {
  const agent = getAgent(world, agentId);
  const goals = world.rules === "settlement" ? settlementGoals(world, agent) : [];
  for (const taskId of world.rules === "settlement" ? [] : agent.activeTasks) {
    const task = world.tasks[taskId];
    if (!task || !task.assignedAgentIds.includes(agentId)) continue;
    if (task.status !== "open" && task.status !== "blocked") continue;
    if ((hardDeadline(task) ?? Infinity) < world.tick) continue;

    const motive = motiveFor(world, agent, task);
    if (!motive) continue;
    const role = agent.roles.find((entry) => entry.id === motive.roleId);
    if (!role) continue;
    const relation = motive.relatedAgentId && agent.relations[motive.relatedAgentId];
    const beneficiary = isMeal(task) && motive.relatedAgentId ? getAgent(world, motive.relatedAgentId) : agent;
    const remaining = task.deadlineTick === undefined ? Infinity : task.deadlineTick - world.tick;
    // Needs use a 0–100 scale. Urgency gains one point per tick in the last ten ticks.
    const components = {
      taskPriority: task.priority,
      rolePriority: role.priority,
      need: beneficiary.needs[motive.need] / 10,
      relationship: relation ? (relation.trust - relation.conflict) / 2 : 0,
      urgency: Math.max(0, 10 - remaining),
    };
    goals.push({
      ...motive, taskId, deadlineTick: task.deadlineTick, components,
      available: taskIsAvailable(task, world, agentId),
      score: Object.values(components).reduce((total, value) => total + value, 0),
    });
  }
  goals.sort(compareGoals);
  return {
    agentId, tick: world.tick, goals,
    tieBreak: ["earliest_deadline", "task_id_ascending"] as const,
    selectedTaskId: goals.find((goal) => goal.available)?.taskId ?? null,
  };
}
