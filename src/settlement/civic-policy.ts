import type { AgentId, SimAction, WorldSnapshot } from "../types.js";
import { canApplyAction } from "../world.js";
import { civicAction, moveStep, offerAction } from "./actions.js";
import { canVisit, defenseCost, freeWorker, wages, type CivicCase, type CivicStep, type Defense } from "./civic.js";
import { availableStock } from "./stock.js";

function rule(world: WorldSnapshot, defense: Defense): SimAction | undefined {
  const state = world.settlement!;
  const step = (name: CivicStep, target?: string) => civicAction(world, "ruler", defense.id, name, target);
  if (defense.phase === "served") return step("pay_soldier");
  if (defense.phase === "reported") {
    if (availableStock(world, "treasury", "money") < defenseCost(world)) {
      const families = Object.keys(state.households).sort((a, b) =>
        availableStock(world, b, "money") - availableStock(world, a, "money"));
      if (families.some((id) => world.tasks[`tax-${defense.id}-${id}`]?.status === "open")) return;
      const family = families.find((id) => !state.civic[`tax-${defense.id}-${id}`] &&
        availableStock(world, id, "money") >= wages.tax);
      if (family) return step("levy", family);
      if (defense.postponedAtTick === undefined) return step("postpone");
      return;
    }
    if (availableStock(world, "warehouse", "weapons")) return step("authorize");
    return offerAction(world, "ruler", {
      kind: "forge", executorId: "smith", resource: "weapons", quantity: 1, defenseId: defense.id,
      deadlineTick: world.tasks[defense.id]!.deadlineTick! - state.serviceTicks,
    });
  }
  if (defense.phase !== "watch" && !defense.transportId && availableStock(world, "warehouse", "wood")) {
    const worker = Object.values(state.households).flatMap((h) => h.adults).find((id) => freeWorker(world, id));
    if (worker) return step("call_worker", worker);
  }
}

function nextCivicStep(world: WorldSnapshot, actor: AgentId, entries: CivicCase[]): SimAction | undefined {
  const state = world.settlement!;
  const place = world.agents[actor]!.locationId;
  for (const entry of entries) {
    const step = (name: CivicStep, target?: string) => civicAction(world, actor, entry.id, name, target);
    const travel = (to: string, name: CivicStep) => place === to ? step(name) : moveStep(world, actor, entry.id, to);
    if (entry.kind === "illness") {
      const patient = world.agents[entry.patient]!;
      if (actor === entry.patient && entry.phase === "sick") return step("call_healer");
      if (actor === "healer") {
        if (entry.phase === "accepted") {
          if (availableStock(world, "healer", "medicine")) return travel(patient.locationId, "treat");
          return moveStep(world, actor, entry.id, "warehouse");
        }
      } else if (actor === "storekeeper") {
        if (entry.phase === "accepted" && world.agents.healer!.locationId === "warehouse" &&
            !availableStock(world, "healer", "medicine")) return step("dispense");
      } else if (actor !== entry.patient && entry.phase !== "treated" && !entry.caredBy && patient.locationId === place) {
        return step("care", patient.id);
      }
    } else if (entry.kind === "tax") {
      const home = state.households[entry.family]!.home;
      if (actor === "collector") {
        if (entry.phase === "assigned" || (entry.phase === "deferred" && world.tick >= entry.deferredUntil!)) {
          return travel(home, "demand");
        }
      } else if (place === home && entry.phase === "demanded") {
        const balance = availableStock(world, entry.family, "money");
        const hungry = !availableStock(world, entry.family, "food") && !availableStock(world, entry.family, "grain");
        if (entry.deferredUntil === undefined && (balance < wages.tax || (hungry && balance === wages.tax))) return step("defer");
        if (balance >= wages.tax) return step("pay_tax");
      }
    } else if (entry.kind === "transport") {
      if (actor === entry.worker) {
        if (entry.phase === "collect") return moveStep(world, actor, entry.id, "warehouse");
        if (entry.phase === "carrying") return travel("outpost", "unload");
        if (entry.phase === "return") return travel(state.households[entry.family]!.home, "return_home");
      }
      if (actor === "storekeeper" && entry.phase === "collect" &&
          world.agents[entry.worker]!.occupation?.taskId === entry.id &&
          world.agents[entry.worker]!.locationId === "warehouse") return step("load");
      if (actor === "ruler" && entry.phase === "returned") return step("pay_worker");
    } else {
      if (actor === "guard" && entry.phase === "watch") return step("report");
      if (actor === "ruler") {
        const action = rule(world, entry);
        if (action) return action;
      }
      if (actor === "storekeeper" && entry.phase === "authorized" &&
          world.agents.soldier!.locationId === "warehouse") return step("equip");
      if (actor === "soldier") {
        if (entry.phase === "authorized") return moveStep(world, actor, entry.id, "warehouse");
        if (entry.phase === "commissioned") return moveStep(world, actor, entry.id, "smithy");
        if (entry.phase === "equipped") return travel("outpost", "serve");
      }
    }
  }
}

export function scriptedCivicAction(world: WorldSnapshot, actor: AgentId): SimAction | undefined {
  const agent = world.agents[actor]!;
  const cases = world.settlement!.civic;
  const entries = agent.activeTasks.map((id) => cases[id]).filter((entry) => entry);
  // A busy healer can still decline a second call. A refusal takes a turn, just like acceptance.
  if (actor === "healer") {
    const waiting = entries.find((entry) => entry.kind === "illness" && entry.phase === "called");
    if (waiting) return civicAction(world, actor, waiting.id, canVisit(world) ? "accept_visit" : "refuse_visit");
  }
  const active = agent.occupation ? entries.filter((entry) => entry.id === agent.occupation!.taskId) : entries;
  const action = nextCivicStep(world, actor, active);
  if (action && canApplyAction(action, world).ok) return action;
}
