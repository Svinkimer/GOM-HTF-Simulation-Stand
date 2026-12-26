import assert from "node:assert/strict";
import test from "node:test";
import { measureStockControl, stockControl } from "../src/experiments/controls.js";
import { search, type SearchMode } from "../src/search/bfs.js";
import { goalReached, stateKey, type SearchState } from "../src/search/domain.js";
import { prepareStock } from "../src/settlement/stock.js";

const limits = { maxDepth: 3, maxExpansions: 8 };
const modes: SearchMode[] = ["bfs", "bfs-visited", "direct", "direct-neighbor"];

const { batches, domain: control } = stockControl();
const fixture = () => stockControl().initial;

test("the stock control separates growing depth from growing branching and replays every plan", () => {
  const run = (receipts: number, width: number) =>
    measureStockControl(receipts, width, { maxDepth: 16, maxExpansions: 256, maxAttemptWork: 256 }, modes, 1, 1);
  for (const n of [2, 3, 4, 5]) {
    const linear = run(n, 1);
    assert.equal(linear.depth, n + 1);
    assert.ok(linear.rows.every((row) => row.expansions === n + 1 && row.cost === n + 1));
    const full = run(n, n);
    const [plain, merged] = full.rows;
    // At depth k there are n!/(n-k)! paths but only C(n,k) distinct subsets.
    // Only the first full set is expanded: its forge action reaches the goal.
    let paths = 1, expected = 2;
    for (let k = 0; k < n - 1; k++) {
      paths *= n - k;
      expected += paths;
    }
    assert.equal(plain!.expansions, expected);
    assert.equal(merged!.expansions, 2 ** n);
    assert.ok(full.rows.every((row) => row.status === "found" && row.withinDeadline && row.calls === 1));
  }
  const widths = [1, 2, 3, 4, 5].map((width) => run(5, width).rows[0]!.expansions);
  assert.ok(widths.every((count, i) => i === 0 || count > widths[i - 1]!));
  assert.throws(() => stockControl(2, 3), RangeError);
});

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
