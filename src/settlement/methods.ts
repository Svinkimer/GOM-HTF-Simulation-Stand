import type { AgentId, SimAction, WorldSnapshot } from "../types.js";
import { canApplyAction, hardDeadline, shortestPath } from "../world.js";
import { stepAction, type LocalMethod, type SettlementStep } from "./actions.js";
import { civicMethods } from "./civic-policy.js";
import { economicMethods } from "./economy.js";

export interface SettlementOption extends LocalMethod {
  first: SimAction;
  ticks: number;
  deadlineTick?: number;
  priority: number;
}

export function isFallback(method: LocalMethod): boolean {
  return ["refuse", "refuse_visit", "defer", "postpone"].includes(method.name);
}

// A route is a single method step, but every edge is a separate action and costs a tick.
export function settlementOptions(world: WorldSnapshot, actor: AgentId): SettlementOption[] {
  const agent = world.agents[actor]!;
  const options: SettlementOption[] = [];
  methods: for (const method of [...civicMethods(world, actor), ...economicMethods(world, actor)]) {
    let place = agent.locationId;
    let ticks = 0;
    const steps: SettlementStep[] = [];
    for (const step of method.steps) {
      if (step.kind === "travel") {
        if (place === step.to) continue;
        const path = shortestPath(world, place, step.to);
        if (path.at(-1) !== step.to) continue methods;
        ticks += path.length - 1;
        place = step.to;
      } else ticks++;
      steps.push(step);
    }
    if (!steps.length) continue;
    const first = stepAction(world, actor, method.taskId, steps[0]!);
    if (!first || !canApplyAction(first, world).ok) continue;
    const task = world.tasks[method.taskId];
    const request = steps[0]?.kind === "order" && steps[0].step === "offer" ? steps[0].request : undefined;
    const deadlineTick = task?.status === "open" ? task.deadlineTick : request?.deadlineTick;
    const deadline = task?.status === "open" ? hardDeadline(task) : request?.deadlineTick;
    if (deadline !== undefined && world.tick + ticks - 1 > deadline) continue;
    options.push({ ...method, steps, first, ticks, deadlineTick, priority: task?.priority ?? (request?.defenseId ? 9 : 6) });
  }
  return options;
}
