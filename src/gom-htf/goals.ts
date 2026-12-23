import type { Agent, AgentId, NeedKey, RoleId, SimTask, TaskId, WorldSnapshot } from "../types.js";
import { getAgent, isMeal, taskIsAvailable } from "../world.js";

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

// Keep blocked goals visible, but only select a goal the NPC can pursue now.
export function rankGoals(world: WorldSnapshot, agentId: AgentId) {
  const agent = getAgent(world, agentId);
  const goals: RankedGoal[] = [];
  for (const taskId of agent.activeTasks) {
    const task = world.tasks[taskId];
    if (!task || !task.assignedAgentIds.includes(agentId)) continue;
    if (task.status !== "open" && task.status !== "blocked") continue;
    if (task.deadlineTick !== undefined && task.deadlineTick < world.tick) continue;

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
