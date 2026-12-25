import { makeEvent } from "../events.js";
import type { SettlementEvent } from "../scenarios/settlement.js";
import { addTask, clearAssignments } from "../tasks.js";
import type { AgentId, LocationId, SimAction, StockMovement, StockOperation, TaskId, WorldEvent,
  WorldSnapshot, WorldState } from "../types.js";
import { familyOf, weaponPrice } from "./orders.js";
import { applyStock, availableStock, prepareStock } from "./stock.js";

export interface Defense {
  id: TaskId;
  kind: "defense";
  phase: "watch" | "reported" | "authorized" | "commissioned" | "equipped" | "serving" | "served" | "paid";
  orderId?: TaskId;
  transportId?: TaskId;
  postponedAtTick?: number;
}

interface Tax {
  id: TaskId;
  kind: "tax";
  family: string;
  phase: "assigned" | "demanded" | "deferred" | "paid";
  deferredUntil?: number;
}

interface Transport {
  id: TaskId;
  kind: "transport";
  worker: AgentId;
  family: string;
  phase: "collect" | "carrying" | "return" | "returned" | "paid";
}

interface Illness {
  id: TaskId;
  kind: "illness";
  patient: AgentId;
  phase: "sick" | "called" | "accepted" | "refused" | "treated" | "recovered";
  caredBy?: AgentId;
  interruptedTaskId?: TaskId;
}

export type CivicCase = Defense | Tax | Transport | Illness;
export const wages = { soldier: 2, courier: 1, tax: 2 };
export const civicSteps = {
  report: "Сообщить об угрозе", authorize: "Разрешить выдачу оружия", equip: "Выдать оружие",
  serve: "Заступить на службу", pay_soldier: "Выплатить жалованье", levy: "Назначить сбор",
  postpone: "Отложить расход",
  demand: "Предъявить требование", defer: "Просить отсрочку", pay_tax: "Уплатить налог",
  call_worker: "Вызвать работника", load: "Выдать снабжение", unload: "Доставить снабжение",
  return_home: "Завершить доставку", pay_worker: "Оплатить доставку",
  call_healer: "Вызвать лекаря", accept_visit: "Принять вызов", refuse_visit: "Отклонить вызов",
  care: "Ухаживать за больным", dispense: "Выдать лекарство", treat: "Лечить больного",
} as const;
export type CivicStep = keyof typeof civicSteps;
export type CivicEffect = { kind: "civic"; step: CivicStep; targetId?: string };

function register(world: WorldState, entry: CivicCase, actors: AgentId[], place: LocationId, deadlineTick?: number) {
  world.settlement!.civic[entry.id] = entry;
  addTask(world, {
    id: entry.id, kind: "task", taskKind: "assignment", taskType: entry.kind, name: entry.id,
    tags: [], pluginData: {}, assignedAgentIds: actors, targetEntityIds: actors.slice(), targetLocationId: place,
    priority: 9, deadlineTick, dependencies: [], preconditions: [], effects: [], status: "open",
    goal: { kind: "taskStatus", taskId: entry.id, status: "completed" }, semanticTags: ["civic", entry.kind],
  });
}

function complete(world: WorldState, id: TaskId, actor: AgentId) {
  const task = world.tasks[id]!;
  task.status = "completed";
  task.pluginData.completedAtTick = world.tick;
  task.pluginData.completedBy = actor;
  clearAssignments(world, task);
}

export function advanceCivic(world: WorldState, scheduled: SettlementEvent[]): WorldEvent[] {
  const state = world.settlement!;
  const events: WorldEvent[] = [];
  for (const agent of Object.values(world.agents)) {
    const job = agent.occupation;
    if (!job || job.untilTick === undefined || job.untilTick > world.tick) continue;
    const entry = state.civic[job.taskId]!;
    delete agent.occupation;
    if (entry.kind === "illness") {
      entry.phase = "recovered";
      if (world.agents.healer!.occupation?.taskId === entry.id) delete world.agents.healer!.occupation;
      complete(world, entry.id, agent.id);
      const resume = entry.interruptedTaskId;
      if (resume && world.tasks[resume]?.status === "open") agent.occupation = { kind: "courier", taskId: resume };
      events.push(makeEvent(world, "recovered", agent.name, agent.id, undefined, entry.id, { resumedTaskId: resume }));
    } else if (entry.kind === "defense") {
      entry.phase = "served";
      events.push(makeEvent(world, "service_ended", agent.name, agent.id, undefined, entry.id));
    }
  }
  for (const event of scheduled) {
    if (event.type === "threat") {
      const id = `defense-${world.tick}`;
      register(world, { id, kind: "defense", phase: "watch" }, ["guard", "ruler", "soldier", "storekeeper"],
        "outpost", world.tick + 26);
      events.push(makeEvent(world, "threat", "Угроза заставе", undefined, undefined, id, { locationId: "outpost" }));
    } else if (event.type === "illness") {
      const patient = world.agents[event.agentId]!;
      if (patient.occupation?.kind === "illness") {
        patient.occupation.untilTick = world.tick + state.illnessTicks;
        events.push(makeEvent(world, "illness_extended", patient.name, patient.id, undefined, patient.occupation.taskId,
          { untilTick: patient.occupation.untilTick }));
        continue;
      }
      const id = `illness-${patient.id}-${world.tick}`;
      const family = familyOf(world, patient.id)!;
      const interruptedTaskId = patient.occupation?.taskId;
      register(world, { id, kind: "illness", patient: patient.id, phase: "sick", interruptedTaskId },
        [...state.households[family]!.adults, "healer", "storekeeper"], patient.locationId);
      patient.occupation = { kind: "illness", taskId: id, untilTick: world.tick + state.illnessTicks };
      events.push(makeEvent(world, "illness_started", patient.name, patient.id, undefined, id,
        { untilTick: patient.occupation.untilTick, interruptedTaskId }));
    } else if (event.type === "medicine_restock") {
      const restock = applyStock(world, "storekeeper", {
        kind: "stockOperation", operationId: `medicine-restock-${world.tick}`,
        movements: [{ kind: "produce", to: "warehouse", resource: "medicine", quantity: event.quantity }],
      });
      if (restock) {
        restock.payload.source = "scheduled_restock";
        events.push(restock);
      }
    }
  }
  return events;
}

export function defenseCost(world: WorldSnapshot): number {
  return wages.soldier + (availableStock(world, "warehouse", "weapons") ? 0 : weaponPrice)
    + (availableStock(world, "warehouse", "wood") ? wages.courier : 0);
}

export function freeWorker(world: WorldSnapshot, actor: AgentId): boolean {
  const family = familyOf(world, actor);
  const agent = world.agents[actor];
  return !!family && !!agent && !agent.occupation && !agent.activeTasks.length &&
    agent.locationId === world.settlement!.households[family]!.home;
}

export function canVisit(world: WorldSnapshot): boolean {
  return !world.agents.healer!.occupation &&
    (availableStock(world, "healer", "medicine") > 0 || availableStock(world, "warehouse", "medicine") > 0);
}

function movement(id: TaskId, step: CivicStep, change: StockMovement): StockOperation {
  return { kind: "stockOperation", operationId: `${id}-${step}`, movements: [change] };
}

// An action names a step, never a payer, a stock account or a quantity.
function check(world: WorldSnapshot, actor: AgentId, entry: CivicCase, effect: CivicEffect): true | StockOperation | string {
  const { step, targetId } = effect;
  const { id, phase } = entry;
  const state = world.settlement!;
  const agent = world.agents[actor]!;
  const at = (place: LocationId) => agent.locationId === place;
  const is = (id: string, place?: LocationId) => actor === id && (!place || at(place)) &&
    agent.roles.some((r) => r.id === (id === "collector" ? "tax_collector" : id));
  const transfer = (from: string, to: string, resource: StockMovement["resource"], quantity = 1) =>
    movement(id, step, { kind: "transfer", from, to, resource, quantity });
  if (entry.kind === "defense") {
    if (step === "report" && phase === "watch" && is("guard", "outpost")) return true;
    if (step === "authorize" && phase === "reported" && is("ruler", "townHall")) {
      if (!availableStock(world, "warehouse", "weapons")) return "no_weapon";
      return availableStock(world, "treasury", "money") >= defenseCost(world) || "insufficient_payment";
    }
    if (step === "levy" && phase === "reported" && is("ruler", "townHall") && targetId && state.households[targetId]) {
      if (availableStock(world, "treasury", "money") >= defenseCost(world)) return "funds_available";
      if (state.civic[`tax-${id}-${targetId}`]) return "duplicate_tax";
      return true;
    }
    if (step === "postpone" && phase === "reported" && is("ruler", "townHall") && entry.postponedAtTick === undefined) {
      return availableStock(world, "treasury", "money") < defenseCost(world) || "funds_available";
    }
    if (step === "equip" && phase === "authorized" && is("storekeeper", "warehouse")
        && world.agents.soldier!.locationId === "warehouse") return transfer("warehouse", "soldier", "weapons");
    if (step === "serve" && phase === "equipped" && is("soldier", "outpost")) return transfer("soldier", "outpost", "weapons");
    if (step === "pay_soldier" && phase === "served" && is("ruler", "townHall")) {
      return transfer("treasury", "soldier", "money", wages.soldier);
    }
    if (step === "call_worker" && is("ruler", "townHall") && !entry.transportId && targetId &&
        ["authorized", "commissioned", "equipped", "serving", "served"].includes(phase)) {
      if (!freeWorker(world, targetId)) return "worker_unavailable";
      if (!availableStock(world, "warehouse", "wood")) return "no_supplies";
      return availableStock(world, "treasury", "money") >= wages.courier || "insufficient_payment";
    }
  } else if (entry.kind === "tax") {
    const home = state.households[entry.family]!.home;
    if (step === "demand" && is("collector", home) && (phase === "assigned" ||
        (phase === "deferred" && world.tick >= entry.deferredUntil!))) return true;
    if (phase === "demanded" && at(home) && familyOf(world, actor) === entry.family) {
      if (step === "defer" && entry.deferredUntil === undefined) return true;
      if (step === "pay_tax") return transfer(entry.family, "treasury", "money", wages.tax);
    }
  } else if (entry.kind === "transport") {
    if (step === "load" && phase === "collect" && is("storekeeper", "warehouse") &&
        world.agents[entry.worker]!.occupation?.taskId === id &&
        world.agents[entry.worker]!.locationId === "warehouse") return transfer("warehouse", entry.worker, "wood");
    if (step === "unload" && phase === "carrying" && actor === entry.worker && at("outpost")) {
      return transfer(entry.worker, "outpost", "wood");
    }
    if (step === "return_home" && phase === "return" && actor === entry.worker && at(state.households[entry.family]!.home)) {
      return true;
    }
    if (step === "pay_worker" && phase === "returned" && is("ruler", "townHall")) {
      return transfer("treasury", entry.worker === "player" ? "player" : entry.family, "money", wages.courier);
    }
  } else {
    const patient = world.agents[entry.patient]!;
    if (step === "call_healer" && phase === "sick" && actor === entry.patient) return true;
    if (phase === "called" && is("healer")) {
      if (step === "refuse_visit") return true;
      if (step === "accept_visit") return canVisit(world) || "healer_unavailable";
    }
    if (step === "care" && phase !== "treated" && !entry.caredBy && actor !== entry.patient && at(patient.locationId)
        && familyOf(world, actor) === familyOf(world, patient.id)) return true;
    if (phase === "accepted" && world.agents.healer!.occupation?.taskId === id) {
      if (step === "dispense" && is("storekeeper", "warehouse") && world.agents.healer!.locationId === "warehouse"
          && !availableStock(world, "healer", "medicine")) return transfer("warehouse", "healer", "medicine");
      if (step === "treat" && is("healer", patient.locationId)) {
        if (patient.occupation!.untilTick! <= world.tick + 1) return "recovery_imminent";
        return movement(id, step, { kind: "consume", from: "healer", resource: "medicine", quantity: 1 });
      }
    }
  }
  return "invalid_civic_step";
}

export function civicError(world: WorldSnapshot, actor: AgentId, effect: CivicEffect, id?: TaskId): string | undefined {
  const entry = id && world.settlement?.civic[id];
  if (!entry || !world.agents[actor] || world.tasks[entry.id]?.status !== "open" ||
      !world.tasks[entry.id]!.assignedAgentIds.includes(actor)) return "inactive_civic_task";
  const job = world.agents[actor]!.occupation;
  if (job && job.taskId !== id && effect.step !== "refuse_visit") return "occupied";
  const result = check(world, actor, entry, effect);
  if (typeof result === "string") return result;
  if (result !== true) {
    const changes = prepareStock(world, actor, result, entry.id);
    if (typeof changes === "string") return changes;
  }
}

export function occupationError(world: WorldSnapshot, action: SimAction): string | undefined {
  const job = world.agents[action.agentId]?.occupation;
  if (!job) return;
  const effect = action.effects[0];
  if (effect?.kind === "civic" && (job.taskId === action.taskId ||
      (job.kind === "visit" && effect.step === "refuse_visit"))) return;
  if (job.taskId === action.taskId && action.actionType === "move" &&
      (job.kind === "courier" || job.kind === "visit")) return;
  return "occupied";
}

export function applyCivic(world: WorldState, actor: AgentId, effect: CivicEffect, actionId?: string, id?: TaskId) {
  if (!id || civicError(world, actor, effect, id)) return null;
  const state = world.settlement!;
  const entry = state.civic[id]!;
  const { step, targetId } = effect;
  const result = check(world, actor, entry, effect);
  if (typeof result === "string") return null;
  const event = result === true ? makeEvent(world, step, civicSteps[step], actor, actionId, id)
    : applyStock(world, actor, result, actionId, id, id);
  if (!event) return null;
  event.payload.step = step;
  if (targetId) event.payload.targetId = targetId;
  if (entry.kind === "defense") {
    if (step === "report") entry.phase = "reported";
    if (step === "postpone") {
      entry.postponedAtTick = world.tick;
      event.payload.required = defenseCost(world);
      event.payload.available = availableStock(world, "treasury", "money");
    }
    if (step === "authorize") entry.phase = "authorized";
    if (step === "equip") entry.phase = "equipped";
    if (step === "serve") {
      entry.phase = "serving";
      const untilTick = world.tick + state.serviceTicks;
      world.agents.soldier!.occupation = { kind: "service", taskId: id, untilTick };
      event.payload.untilTick = untilTick;
    }
    if (step === "pay_soldier") {
      entry.phase = "paid";
      complete(world, id, actor);
    }
    if (step === "levy") {
      const family = targetId!;
      const { home, adults } = state.households[family]!;
      const taxId = `tax-${id}-${family}`;
      register(world, { id: taxId, kind: "tax", phase: "assigned", family }, ["collector", ...adults],
        home, world.tick + 10);
      event.payload.taxId = taxId;
      event.payload.amount = wages.tax;
    }
    if (step === "call_worker") {
      const worker = targetId!;
      const family = familyOf(world, worker)!;
      const tripId = `transport-${id}`;
      entry.transportId = tripId;
      register(world, { id: tripId, kind: "transport", phase: "collect", worker, family },
        [worker, "ruler", "storekeeper"], "outpost");
      world.agents[worker]!.occupation = { kind: "courier", taskId: tripId };
      event.payload.transportId = tripId;
    }
  } else if (entry.kind === "tax") {
    if (step === "demand") entry.phase = "demanded";
    if (step === "defer") {
      entry.phase = "deferred";
      entry.deferredUntil = world.tick + 3;
      world.tasks[id]!.deadlineTick = Math.max(world.tasks[id]!.deadlineTick! + 3, entry.deferredUntil + 4);
      event.payload.deferredUntil = entry.deferredUntil;
      event.payload.deadlineTick = world.tasks[id]!.deadlineTick;
    }
    if (step === "pay_tax") {
      entry.phase = "paid";
      complete(world, id, actor);
    }
  } else if (entry.kind === "transport") {
    if (step === "load") entry.phase = "carrying";
    if (step === "unload") entry.phase = "return";
    if (step === "return_home") {
      entry.phase = "returned";
      delete world.agents[entry.worker]!.occupation;
    }
    if (step === "pay_worker") {
      entry.phase = "paid";
      complete(world, id, actor);
    }
  } else {
    if (step === "call_healer") entry.phase = "called";
    if (step === "accept_visit") {
      entry.phase = "accepted";
      world.agents.healer!.occupation = { kind: "visit", taskId: id };
    }
    if (step === "refuse_visit") {
      entry.phase = "refused";
      event.payload.reason = world.agents.healer!.occupation ? "occupied" : "no_medicine";
    }
    const patient = world.agents[entry.patient]!.occupation!;
    if (step === "care") {
      entry.caredBy = actor;
      patient.untilTick = Math.max(world.tick + 1, patient.untilTick! - 1);
    }
    if (step === "treat") {
      entry.phase = "treated";
      patient.untilTick = Math.min(patient.untilTick!, world.tick + 1);
      delete world.agents.healer!.occupation;
    }
    event.payload.patient = entry.patient;
    event.payload.untilTick = patient.untilTick;
  }
  return event;
}
