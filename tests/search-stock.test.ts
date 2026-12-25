import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { search, type SearchMode } from "../src/search/bfs.js";
import { actionOptions, createSearchState, goalReached, stateKey, transition, type SearchState } from "../src/search/domain.js";
import { offerAction, orderAction } from "../src/settlement/actions.js";
import { applyStock, prepareStock } from "../src/settlement/stock.js";
import type { SimAction, StockOperation } from "../src/types.js";
import { applyAction } from "../src/world.js";

const limits = { maxDepth: 3, maxExpansions: 8 };
const modes: SearchMode[] = ["bfs", "bfs-visited", "direct", "direct-neighbor"];

function fixture() {
  const { world } = createScenario({ seed: "F06", iterations: 18, agentCount: 16, locationCount: 12,
    settlement: { smithyStock: {}, warehouseStock: { iron: 2, wood: 2 } } }, "settlement");
  const offer = offerAction(world, "family-1-adult-1", {
    kind: "forge", executorId: "smith", resource: "tools", quantity: 1, deadlineTick: 8,
  });
  assert.ok(applyAction(offer, world).success);
  const taskId = offer.taskId!;
  assert.ok(applyAction(orderAction(world, "smith", taskId, "accept"), world).success);
  return createSearchState(world, {
    actor: "smith", taskId, goal: { kind: "settlement", operation: { kind: "production", recipe: "forge_tool" } },
    constraints: { allowedActions: ["work"], preconditions: [], protectedFacts: [], protectedItems: [], deadlineTick: 8 },
  });
}

// Two pre-authorized batches at the smith's bench. This isolated control uses
// the stock ledger, not the live supply policy with two different suppliers.
function batch(resource: "iron" | "wood"): StockOperation {
  return { kind: "stockOperation", operationId: resource,
    movements: [{ kind: "transfer", from: "warehouse", to: "smithy", resource, quantity: 1 }] };
}

const batches = [batch("iron"), batch("wood")];
const control = {
  actionOptions(state: SearchState): SimAction[] {
    const pending = batches.filter((b) => !state.world.settlement!.appliedOperations.includes(b.operationId));
    if (!pending.length) return actionOptions(state);
    return pending.map((effect) => ({
      id: effect.operationId, name: effect.operationId, agentId: state.task.actor, taskId: state.task.taskId,
      actionType: "work", taskType: "receive", cost: 1, effects: [effect], preconditions: [],
      targetAgentIds: [], semanticTags: [], expectedLiterals: [], narrativeRisk: 0,
    }));
  },
  transition(state: SearchState, action: SimAction): SearchState | null {
    const effect = action.effects[0];
    if (effect?.kind !== "stockOperation") return transition(state, action);
    if (action.agentId !== state.task.actor || !batches.includes(effect)) return null;
    const world = structuredClone(state.world);
    if (!applyStock(world, action.agentId, effect, action.id, action.taskId)) return null;
    world.tick++;
    return { ...state, world };
  },
};

test("one search merges two receipt orders before forging, without losing the one-use IDs", () => {
  const initial = fixture();
  const before = structuredClone(initial);
  const [iron, wood] = control.actionOptions(initial);
  const a = control.transition(control.transition(initial, iron!)!, wood!)!;
  const b = control.transition(control.transition(initial, wood!)!, iron!)!;
  assert.equal(goalReached(a), false);
  assert.equal(goalReached(b), false);
  assert.deepEqual(a.world.settlement!.stocks, b.world.settlement!.stocks);
  assert.deepEqual(a.world.settlement!.appliedOperations, ["iron", "wood"]);
  assert.deepEqual(b.world.settlement!.appliedOperations, ["wood", "iron"]);
  assert.equal(stateKey(a), stateKey(b));
  assert.deepEqual(b.world.settlement!.appliedOperations, ["wood", "iron"]);
  assert.equal(prepareStock(a.world, "smith", batches[0]!), "duplicate_operation");
  assert.equal(control.transition(b, iron!), null);
  const missingId = structuredClone(a);
  missingId.world.settlement!.appliedOperations.pop();
  assert.notEqual(stateKey(a), stateKey(missingId));
  assert.notEqual(stateKey(control.transition(initial, iron!)!), stateKey(control.transition(initial, wood!)!));

  for (const mode of modes) {
    const result = search(initial, limits, mode, control);
    assert.equal(result.status, "found");
    assert.equal(result.stats.calls, 1);
    assert.equal(result.stats.duplicates, mode === "bfs-visited" ? 1 : 0);
    assert.equal(result.stats.expansions, 4);
    assert.deepEqual(result.plan.map((action) => action.taskType), ["receive", "receive", "forge_tool"]);
    assert.equal(result.plan.reduce((cost, action) => cost + action.cost, 0), 3);
    assert.equal(result.finalState!.world.settlement!.stocks.smithy!.tools, 1);
    assert.equal(result.finalState!.world.settlement!.stocks.smithy!.iron, 0);
    assert.equal(result.finalState!.world.settlement!.stocks.smithy!.wood, 0);
    assert.deepEqual(initial, before);
  }
});

test("the merge reduces work on an unreachable goal, not on a linear or distinct branch", () => {
  const blocked = fixture();
  // Both batches fit, but the last legal tick is the second receipt.
  blocked.task.constraints.deadlineTick = blocked.world.tick + 1;
  const plain = search(blocked, limits, "bfs", control);
  const merged = search(blocked, limits, "bfs-visited", control);
  assert.equal(plain.status, "exhausted");
  assert.equal(merged.status, "exhausted");
  assert.equal(plain.stats.expansions, 5);
  assert.equal(merged.stats.expansions, 4);
  assert.equal(merged.stats.duplicates, 1);
  const budget = { ...limits, maxExpansions: 4 };
  assert.equal(search(blocked, budget, "bfs", control).status, "expansion_limit");
  assert.equal(search(blocked, budget, "bfs-visited", control).status, "exhausted");

  const linear = fixture();
  const [iron] = control.actionOptions(linear);
  const partial = control.transition(linear, iron!)!;
  const single = search(partial, limits, "bfs-visited", control);
  assert.equal(single.status, "found");
  assert.equal(single.stats.duplicates, 0);
  assert.equal(single.stats.expansions, 2);
  const distinct = search(linear, { ...limits, maxDepth: 1 }, "bfs-visited", control);
  assert.equal(distinct.status, "depth_limit");
  assert.equal(distinct.stats.actionChecks, 2);
  assert.equal(distinct.stats.duplicates, 0);
});

test("state keys retain ownership, promises, harvest readiness, occupation and method constraints", () => {
  const initial = fixture();
  const key = stateKey(initial);
  const change = (adjust: (state: SearchState) => void) => {
    const changed = structuredClone(initial);
    adjust(changed);
    assert.notEqual(stateKey(changed), key);
  };
  change(({ world }) => { world.tick++; });
  change(({ world }) => {
    world.settlement!.stocks.warehouse!.iron = 0;
    world.settlement!.stocks.merchant!.iron = 2;
  });
  change(({ world, task }) => { world.settlement!.orders[task.taskId]!.status = "offered"; });
  change(({ world, task }) => { world.settlement!.orders[task.taskId]!.quantity++; });
  change(({ world }) => { world.settlement!.nextHarvestTick["family-1"] = 4; });
  change(({ world }) => { world.agents.smith!.occupation = { kind: "illness", taskId: "case", untilTick: 3 }; });
  change(({ task }) => { task.constraints.allowedActions = ["move"]; });
  change(({ task }) => { task.constraints.deadlineTick = 0; });
  change(({ task }) => { task.constraints.protectedFacts = [{ kind: "agentAt", locationId: "smithy" }]; });
  change((state) => { state.entrySatisfied = false; });
  change((state) => { state.confirmed = true; });
});
