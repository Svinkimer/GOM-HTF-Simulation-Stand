import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { median } from "../analysis/tables.js";
import { createScenario } from "../scenario.js";
import { search, type SearchLimits, type SearchMode } from "../search/bfs.js";
import { actionOptions, createSearchState, goalReached, transition, type SearchState } from "../search/domain.js";
import { offerAction, orderAction } from "../settlement/actions.js";
import { applyStock } from "../settlement/stock.js";
import type { SimAction, StockOperation } from "../types.js";
import { applyAction } from "../world.js";
import { searchOrder } from "./search.js";

// Isolated control: all pre-authorized batches must arrive before forging.
// The first 'width' pending receipts are legal. Each receipt unlocks the
// next one, without changing the order, cost or effect of any other receipt.
export function stockControl(receipts = 2, width = receipts) {
  if (!Number.isInteger(receipts) || !Number.isInteger(width) || receipts < 2 || receipts > 8 || width < 1 || width > receipts) {
    throw new RangeError("Invalid stock control");
  }
  const { world } = createScenario({ seed: "F06", iterations: 18, agentCount: 16, locationCount: 12,
    settlement: { smithyStock: {}, warehouseStock: { iron: receipts, wood: receipts } } }, "settlement");
  const offer = offerAction(world, "family-1-adult-1", {
    kind: "forge", executorId: "smith", resource: "tools", quantity: 1, deadlineTick: 8,
  });
  const taskId = offer.taskId!;
  if (!applyAction(offer, world).success || !applyAction(orderAction(world, "smith", taskId, "accept"), world).success) {
    throw new Error("Cannot initialize the stock control");
  }
  const initial = createSearchState(world, {
    actor: "smith", taskId, goal: { kind: "settlement", operation: { kind: "production", recipe: "forge_tool" } },
    constraints: { allowedActions: ["work"], preconditions: [], protectedFacts: [], protectedItems: [], deadlineTick: 8 },
  });
  const batches = Array.from({ length: receipts }, (_, i): StockOperation => {
    const resource = i % 2 ? "wood" : "iron";
    const operationId = i < 2 ? resource : resource + "-" + (1 + Math.floor(i / 2));
    return { kind: "stockOperation", operationId,
      movements: [{ kind: "transfer", from: "warehouse", to: "smithy", resource, quantity: 1 }] };
  });
  const domain = {
    actionOptions(state: SearchState): SimAction[] {
      const pending = batches.filter((b) => !state.world.settlement!.appliedOperations.includes(b.operationId));
      if (!pending.length) return actionOptions(state);
      return pending.slice(0, width).map((effect) => ({
        id: effect.operationId, name: effect.operationId, agentId: state.task.actor, taskId: state.task.taskId,
        actionType: "work", taskType: "receive", cost: 1, effects: [effect], preconditions: [],
        targetAgentIds: [], semanticTags: [], expectedLiterals: [], narrativeRisk: 0,
      }));
    },
    transition(state: SearchState, action: SimAction): SearchState | null {
      const effect = action.effects[0];
      if (effect?.kind !== "stockOperation") return transition(state, action);
      if (state.world.tick > state.task.constraints.deadlineTick! || action.agentId !== state.task.actor ||
          !domain.actionOptions(state).some((candidate) => isDeepStrictEqual(candidate, action))) return null;
      const world = structuredClone(state.world);
      if (!applyStock(world, action.agentId, effect, action.id, action.taskId)) return null;
      world.tick++;
      return { ...state, world };
    },
  };
  return { initial, batches, domain };
}

export function measureStockControl(receipts: number, width: number, limits: SearchLimits, modes: SearchMode[],
                                    repeats: number, attemptId: number) {
  if (!Number.isInteger(repeats) || repeats < 1 || !modes.includes("bfs")) throw new RangeError("Invalid control run");
  const { initial, domain } = stockControl(receipts, width);
  const original = structuredClone(initial);
  const times = new Map(modes.map((mode) => [mode, [] as number[]]));
  const results = new Map<SearchMode, ReturnType<typeof search>>();
  for (let r = -1; r < repeats; r++) {
    for (const mode of searchOrder(attemptId, Math.max(r, 0), modes)) {
      const start = performance.now();
      const result = search(initial, limits, mode, domain);
      const ms = performance.now() - start;
      if (r < 0) continue;
      if (results.has(mode) && !isDeepStrictEqual(results.get(mode), result)) throw new Error("Unstable control");
      times.get(mode)!.push(ms);
      results.set(mode, result);
    }
  }
  if (!isDeepStrictEqual(initial, original)) throw new Error("Mutated control input");
  const rows = modes.map((mode) => {
    const { status, plan, stats } = results.get(mode)!;
    let state = initial;
    for (const action of plan) {
      const next = domain.transition(state, action);
      if (!next) throw new Error("Illegal action in control replay");
      state = next;
    }
    const cost = plan.reduce((sum, action) => sum + action.cost, 0);
    const withinDeadline = state.world.tick - 1 <= initial.task.constraints.deadlineTick!;
    if (status !== "found" || !goalReached(state) || !withinDeadline || cost !== receipts + 1 ||
        state.world.settlement!.stocks.smithy!.tools !== 1) throw new Error("Failed control: " + mode);
    return { mode, status, ...stats, cost, withinDeadline, actions: plan.map((a) => a.id), medianMs: median(times.get(mode)!) };
  });
  const baseline = rows.find((row) => row.mode === "bfs")!;
  if (!rows.every((row) => isDeepStrictEqual(row.actions, baseline.actions) && row.cost === baseline.cost &&
      row.withinDeadline === baseline.withinDeadline)) throw new Error("Control differs from BFS");
  return { depth: receipts + 1, width, rows };
}
