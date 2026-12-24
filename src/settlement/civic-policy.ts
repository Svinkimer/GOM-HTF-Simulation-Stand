import type { AgentId, WorldSnapshot } from "../types.js";
import { defenseCost, freeWorker, wages, type CivicCase, type CivicStep } from "./civic.js";
import { offerMethod, type LocalMethod } from "./actions.js";
import { availableStock } from "./stock.js";

function* caseMethods(world: WorldSnapshot, actor: AgentId, entry: CivicCase): Generator<LocalMethod> {
  const state = world.settlement!;
  const taskId = entry.id;
  const step = (name: CivicStep, targetId?: string, to?: string, waitFor?: AgentId): LocalMethod => ({
    taskId, name, waitFor, steps: [...(to ? [{ kind: "travel" as const, to }] : []), { kind: "civic", step: name, targetId }],
  });
  const travel = (to: string, waitFor: AgentId): LocalMethod =>
    ({ taskId, name: "meet_partner", waitFor, steps: [{ kind: "travel", to }] });

  if (entry.kind === "illness") {
    const patient = world.agents[entry.patient]!;
    if (actor === entry.patient && entry.phase === "sick") yield step("call_healer", undefined, undefined, "healer");
    if (actor === "healer") {
      if (entry.phase === "called") {
        yield step("accept_visit");
        yield step("refuse_visit");
      }
      if (entry.phase === "accepted") {
        if (availableStock(world, "healer", "medicine")) yield step("treat", undefined, patient.locationId);
        else if (availableStock(world, "warehouse", "medicine", taskId)) yield travel("warehouse", "storekeeper");
      }
    } else if (actor === "storekeeper" && entry.phase === "accepted") yield step("dispense");
    else if (actor !== entry.patient && entry.phase !== "treated" && !entry.caredBy) yield step("care", patient.id);
  } else if (entry.kind === "tax") {
    const home = state.households[entry.family]!.home;
    if (actor === "collector") {
      if (entry.phase === "assigned" || (entry.phase === "deferred" && world.tick >= entry.deferredUntil!)) {
        yield step("demand", undefined, home);
      }
    } else if (entry.phase === "demanded") {
      yield step("pay_tax", undefined, home);
      if (entry.deferredUntil === undefined) yield step("defer", undefined, home, "collector");
    }
  } else if (entry.kind === "transport") {
    if (actor === entry.worker) {
      if (entry.phase === "collect") yield travel("warehouse", "storekeeper");
      if (entry.phase === "carrying") yield step("unload", undefined, "outpost");
      if (entry.phase === "return") yield step("return_home", undefined, state.households[entry.family]!.home);
    }
    if (actor === "storekeeper" && entry.phase === "collect") yield step("load");
    if (actor === "ruler" && entry.phase === "returned") yield step("pay_worker");
  } else {
    if (actor === "guard" && entry.phase === "watch") yield step("report", undefined, undefined, "ruler");
    if (actor === "ruler") {
      if (entry.phase === "served") yield step("pay_soldier");
      if (entry.phase === "reported") {
        if (availableStock(world, "treasury", "money") < defenseCost(world)) {
          const families = Object.keys(state.households);
          if (!families.some((id) => world.tasks[`tax-${taskId}-${id}`]?.status === "open")) {
            for (const id of families) {
              if (availableStock(world, id, "money") >= wages.tax) yield step("levy", id, undefined, "collector");
            }
            yield step("postpone");
          }
        } else {
          yield step("authorize", undefined, undefined, "storekeeper");
          if (!availableStock(world, "warehouse", "weapons")) {
            yield offerMethod(world, actor, {
              kind: "forge", executorId: "smith", resource: "weapons", quantity: 1, defenseId: taskId,
              deadlineTick: world.tasks[taskId]!.deadlineTick! - state.serviceTicks,
            });
          }
        }
      } else if (entry.phase !== "watch" && !entry.transportId && availableStock(world, "warehouse", "wood")) {
        for (const id of Object.values(state.households).flatMap((h) => h.adults)) {
          if (freeWorker(world, id)) yield step("call_worker", id, undefined, id);
        }
      }
    }
    if (actor === "storekeeper" && entry.phase === "authorized") yield step("equip");
    if (actor === "soldier") {
      if (entry.phase === "authorized") yield travel("warehouse", "storekeeper");
      if (entry.phase === "commissioned") yield travel("smithy", "smith");
      if (entry.phase === "equipped") yield step("serve", undefined, "outpost");
    }
  }
}

export function* civicMethods(world: WorldSnapshot, actor: AgentId): Generator<LocalMethod> {
  for (const id of world.agents[actor]!.activeTasks) {
    const entry = world.settlement!.civic[id];
    if (entry && world.tasks[id]?.status === "open") yield* caseMethods(world, actor, entry);
  }
}
