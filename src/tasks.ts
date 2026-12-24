import type { SimTask, WorldState } from "./types.js";

export function addTask(world: WorldState, task: SimTask): void {
  world.tasks[task.id] = task;
  if (task.targetLocationId) world.locations[task.targetLocationId]?.tasks.push(task.id);
  for (const id of task.assignedAgentIds) world.agents[id]?.activeTasks.push(task.id);
}

export function clearAssignments(world: WorldState, task: SimTask): void {
  for (const id of task.assignedAgentIds) {
    const agent = world.agents[id]!;
    agent.activeTasks = agent.activeTasks.filter((key) => key !== task.id);
  }
  if (task.targetLocationId) {
    const place = world.locations[task.targetLocationId]!;
    place.tasks = place.tasks.filter((key) => key !== task.id);
  }
}
