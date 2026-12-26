import { depleted, makeEvent } from "../events.js";
import { canVisit, defenseCost, wages } from "../settlement/civic.js";
import { refusalStillApplies } from "../settlement/orders.js";
import { availableStock } from "../settlement/stock.js";
import type { AgentId, Resource, SimTask, Stock, TaskId, WorldEvent, WorldState } from "../types.js";
import { isMeal } from "../world.js";
import { chooseAid } from "./settlement-player.js";

export type GoalGroup = "household" | "production" | "civic";

interface Block {
  taskId: TaskId;
  agentId: AgentId;
  group: GoalGroup;
  ownerId: string;
  resource: Resource | "labor";
  quantity: number;
  available: number;
  condition: string;
  cause: "consumption" | "reservation" | "refusal" | "occupation" | "initial_shortage" | "shortage";
  initialDeficit: boolean;
  sourceTaskId?: TaskId;
  eventIds: string[];
}

export interface SettlementObstacle extends Block {
  id: string;
  branchId: string;
  tick: number;
  lastTick: number;
  decisionTick: number;
  deadlineTick: number;
  clearedAtTick?: number;
  clearedEventId?: string;
  resolvedBeforeDecision?: boolean;
  exclusionReason?: "no_available_aid" | "not_sampled";
}

function blockKey(block: Block) {
  return JSON.stringify([block.taskId, block.cause, block.ownerId, block.resource, block.condition]);
}

export class ObstacleLog {
  readonly history: SettlementObstacle[] = [];
  private readonly active = new Map<string, SettlementObstacle>();
  private readonly selected = new Set<GoalGroup>();

  constructor(private readonly initial: Record<string, Stock>, private readonly observationTicks: number) {}

  // Observe after each state change, not just at tick boundaries. A stockout
  // and a replenishment in the same tick are still a distinct interval.
  observe(world: WorldState) {
    const present = new Set<string>();
    for (const task of Object.values(world.tasks)) {
      if (task.status !== "open" || task.deadlineMissedAtTick !== undefined) continue;
      for (const block of blocked(world, task, this.initial)) {
        const key = blockKey(block);
        present.add(key);
        const previous = this.active.get(key);
        if (previous) {
          previous.lastTick = world.tick;
          continue;
        }
        const decisionTick = world.tick + 1;
        const deadlineTick = task.deadlineTick ?? decisionTick + this.observationTicks - 1;
        const event = makeEvent(world, "goal_blocked", block.condition, block.agentId, undefined, task.id,
          { ...block, decisionTick, deadlineTick });
        world.events.push(event);
        const obstacle: SettlementObstacle = { ...block, id: event.id, branchId: world.branchId,
          tick: world.tick, lastTick: world.tick, decisionTick, deadlineTick, eventIds: [...block.eventIds, event.id] };
        this.active.set(key, obstacle);
        this.history.push(obstacle);
      }
    }
    for (const [key, obstacle] of this.active) {
      if (present.has(key)) continue;
      const event = makeEvent(world, "goal_unblocked", obstacle.condition, obstacle.agentId, undefined, obstacle.taskId,
        { obstacleId: obstacle.id, status: world.tasks[obstacle.taskId]?.status });
      world.events.push(event);
      obstacle.clearedAtTick = world.tick;
      obstacle.clearedEventId = event.id;
      this.active.delete(key);
    }
  }

  // Only an available intervention consumes the group's slot. Its later
  // success or failure must not influence the choice.
  decisions(world: WorldState, iterations: number): SettlementObstacle[] {
    const { tick } = world;
    const selected: SettlementObstacle[] = [];
    for (const obstacle of this.history) {
      if (obstacle.decisionTick !== tick) continue;
      if (obstacle.clearedAtTick !== undefined) {
        obstacle.resolvedBeforeDecision = true;
        continue;
      }
      if (obstacle.deadlineTick < tick || obstacle.deadlineTick >= iterations) continue;
      if (this.selected.has(obstacle.group)) {
        obstacle.exclusionReason = "not_sampled";
        continue;
      }
      if (!chooseAid(world, obstacle)) {
        obstacle.exclusionReason = "no_available_aid";
        continue;
      }
      this.selected.add(obstacle.group);
      selected.push(obstacle);
    }
    return selected;
  }
}

export function goalGroup(world: WorldState, task: SimTask): GoalGroup {
  if (isMeal(task) || task.taskType === "illness") return "household";
  const state = world.settlement!;
  const order = state.orders[task.id];
  if (order?.originTaskId) return goalGroup(world, world.tasks[order.originTaskId]!);
  if (state.civic[task.id] || order?.defenseId) return "civic";
  return "production";
}

function latest(events: readonly WorldEvent[], match: (event: WorldEvent) => boolean) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (match(events[i]!)) return events[i];
  }
}

// Evaluate preconditions independently of the chosen policy: a rejected method
// is evidence even if it never produced an action_failed event.
function* blocked(world: WorldState, task: SimTask, initial: Record<string, Stock>): Generator<Block> {
  const state = world.settlement!;
  const taskId = task.id;
  const group = goalGroup(world, task);
  const order = state.orders[taskId];
  const entry = state.civic[taskId];
  const refusedFor = (resource: Resource, ownerId: string) => latest(world.events, (e) => {
    if (e.type !== "order_refused" || e.payload.to !== ownerId || e.payload.resource !== resource ||
        e.payload.quantity !== 1 || e.payload.originTaskId !== taskId || !e.taskId) return false;
    return refusalStillApplies(world, state.orders[e.taskId]!);
  });
  const stock = (ownerId: string, resource: Resource, quantity: number, agentId: AgentId, condition: string,
                 refusal?: WorldEvent): Block | undefined => {
    const available = availableStock(world, ownerId, resource, taskId);
    if (available >= quantity) return;
    const physical = state.stocks[ownerId]?.[resource] ?? 0;
    const reserved = physical >= quantity;
    const source = refusal ?? (reserved
      ? latest(world.events, (e) => {
        const other = e.taskId && state.orders[e.taskId];
        if (other && other.id !== taskId && (other.status === "accepted" || other.status === "offered") &&
            other.history.at(-1)?.eventId === e.id) {
          return (other.status === "accepted" && other.from === ownerId && other.resource === resource) ||
            (resource === "money" && other.payer === ownerId && other.payment > 0 &&
              (other.status === "accepted" || other.kind !== "sell"));
        }
        if (ownerId !== "warehouse") return false;
        const civic = state.civic[String(e.payload.transportId ?? e.taskId)];
        return !!civic && civic.id !== taskId && world.tasks[civic.id]?.status === "open" &&
          ((resource === "weapons" && civic.kind === "defense" && civic.phase === "authorized" && e.payload.step === "authorize") ||
           (resource === "wood" && civic.kind === "transport" && civic.phase === "collect" && e.payload.step === "call_worker") ||
           (resource === "medicine" && civic.kind === "illness" && civic.phase === "accepted" && e.payload.step === "accept_visit"));
      })
      : latest(world.events, (e) => depleted(e, ownerId, resource, quantity)));
    const initialDeficit = !source && !reserved && (initial[ownerId]?.[resource] ?? 0) < quantity;
    const cause = refusal ? "refusal" : reserved ? "reservation" : source ? "consumption"
      : initialDeficit ? "initial_shortage" : "shortage";
    return { taskId, group, agentId, ownerId, resource, quantity, available, condition, cause, initialDeficit,
      sourceTaskId: source?.taskId, eventIds: source ? [source.id] : [] };
  };
  const busy = (actor: AgentId): Block | undefined => {
    const job = world.agents[actor]?.occupation;
    if (!job || job.taskId === taskId) return;
    const source = latest(world.events, (e) => (e.taskId === job.taskId && e.agentId === actor &&
      (e.type === "illness_started" || e.payload.step === "accept_visit" || e.payload.step === "serve")) ||
      (e.payload.transportId === job.taskId && e.payload.targetId === actor));
    if (!source) return;
    return { taskId, group, agentId: actor, ownerId: actor, resource: "labor", quantity: 1, available: 0,
      condition: job.kind, cause: "occupation", initialDeficit: false, sourceTaskId: job.taskId, eventIds: [source.id] };
  };
  if (isMeal(task)) {
    const family = task.ownerId!;
    const free = task.assignedAgentIds.filter((id) => !world.agents[id]!.occupation);
    if (!free.length) {
      for (const id of task.assignedAgentIds) {
        const block = busy(id);
        if (block) yield block;
      }
      return;
    }
    if (availableStock(world, family, "grain") || availableStock(world, family, "food")) return;
    // An available harvest is a means of obtaining a meal, not a dead end.
    const ready = state.nextHarvestTick[family]!;
    if (free.some((id) => ready <= world.tick + Number(world.agents[id]!.locationId !== "field"))) return;
    const refusal = refusedFor("food", family) ?? refusedFor("grain", family);
    const block = stock(family, refusal?.payload.resource === "grain" ? "grain" : "food", 1, free[0]!, "no_food_or_grain", refusal);
    if (block) yield block;
  } else if (order) {
    const actor = order.executorId;
    const job = busy(actor);
    if (job) yield job;
    if (order.status === "offered" && order.kind !== "forge" && order.kind !== "supply") {
      const block = stock(order.from, order.resource, order.quantity, actor, "cannot_accept");
      if (block) yield block;
    }
    if (order.status === "accepted" && order.kind === "forge" &&
        availableStock(world, order.from, order.resource, taskId) < order.quantity) {
      for (const resource of ["iron", "wood"] as const) {
        const block = stock("smithy", resource, 1, actor, "forge_input", refusedFor(resource, "smithy"));
        if (block) yield block;
      }
    }
  } else if (entry?.kind === "defense") {
    if (entry.phase === "reported") {
      const block = stock("treasury", "money", defenseCost(world), "ruler", "defense_budget");
      if (block) yield block;
      const refusal = latest(world.events, (e) => e.type === "order_refused" && e.payload.defenseId === taskId &&
        e.payload.resource === "weapons" && e.payload.quantity === 1 && e.taskId === entry.orderId &&
        e.taskId !== undefined && refusalStillApplies(world, state.orders[e.taskId]!));
      if (refusal) {
        const denied = stock("warehouse", "weapons", 1, "ruler", "forge_refused", refusal);
        if (denied) yield denied;
      }
    } else if (entry.phase === "served") {
      const block = stock("treasury", "money", wages.soldier, "ruler", "soldier_wage");
      if (block) yield block;
    } else if (entry.phase === "authorized" || entry.phase === "commissioned" || entry.phase === "equipped") {
      const job = busy("soldier");
      if (job) yield job;
    }
  } else if (entry?.kind === "tax" && entry.phase === "demanded") {
    const actor = state.households[entry.family]!.adults.find((id) => !world.agents[id]!.occupation);
    const block = stock(entry.family, "money", wages.tax, actor ?? task.assignedAgentIds[1]!, "tax_due");
    if (block) yield block;
  } else if (entry?.kind === "transport") {
    const job = busy(entry.worker);
    if (job) yield job;
    if (entry.phase === "returned") {
      const block = stock("treasury", "money", wages.courier, "ruler", "courier_wage");
      if (block) yield block;
    }
  } else if (entry?.kind === "illness" && (entry.phase === "called" || entry.phase === "refused")) {
    const refusal = latest(world.events, (e) => e.taskId === taskId && e.payload.step === "refuse_visit");
    if (entry.phase === "refused" && refusal) {
      yield { taskId, group, ownerId: "healer", agentId: entry.patient, resource: "medicine", quantity: 1,
        available: 0, condition: String(refusal.payload.reason), cause: "refusal", initialDeficit: false,
        sourceTaskId: taskId, eventIds: [refusal.id] };
    } else if (!canVisit(world)) {
      const job = busy("healer");
      if (job) yield job;
      if (!availableStock(world, "healer", "medicine")) {
        const block = stock("warehouse", "medicine", 1, "healer", "no_medicine");
        if (block) yield block;
      }
    }
  }
}
