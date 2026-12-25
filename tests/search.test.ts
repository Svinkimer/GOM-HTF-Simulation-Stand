import assert from "node:assert/strict";
import test from "node:test";
import { measureSearch, replaySearch, runSearchExperiment, searchOrder, validatePlan } from "../src/experiments/search.js";
import { searchTable, type SearchPair } from "../src/analysis/tables.js";
import { GomHtfPlugin } from "../src/plugins.js";
import { createIntentions } from "../src/gom-htf/intentions.js";
import { createScenario } from "../src/scenario.js";
import { offerAction, orderAction } from "../src/settlement/actions.js";
import { advanceWorldTick, applyAction } from "../src/world.js";

test("paired planning keeps the original intentions and sums solver calls per attempt", () => {
  const { requests, attempts, calls } = runSearchExperiment({
    scenario: "medicine-disruption", seed: "a", agents: 4, locations: 6, iterations: 18,
  });
  assert.equal(attempts.length, requests.length * 4);
  const shifted = requests.find((request) => request.replan?.reason === "resource_shifted")!;
  assert.equal(shifted.intentions.intentions["guild-delivery"]?.completedSteps.length, 1);
  const before = structuredClone(shifted);
  const [first, second] = replaySearch(shifted);
  assert.deepEqual(shifted, before);
  assert.notEqual(first!.attempt.mode, second!.attempt.mode);
  assert.deepEqual(first!.attempt.actions, second!.attempt.actions);
  assert.deepEqual(first!.attempt.limits, second!.attempt.limits);
  assert.equal(first!.attempt.taskId, second!.attempt.taskId);

  const care = attempts.filter((row) => row.taskId === "family-care");
  assert.equal(care.length, 4);
  for (const row of care) {
    if (row.mode !== "bfs" && row.mode !== "bfs-visited") continue;
    const details = calls.filter((call) => call.attemptId === row.attemptId && call.mode === row.mode);
    assert.equal(row.calls, 2);
    assert.deepEqual(details.map((call) => call.step), ["travel", "care"]);
    assert.equal(row.expansions, details.reduce((sum, call) => sum + call.expansions, 0));
  }
});

test("the four modes reproduce the same actions, cost and deadline on paired inputs, including zero BFS calls", () => {
  for (const scenario of ["medicine-control", "medicine-disruption", "settlement"]) {
    const { requests } = runSearchExperiment({
      scenario, seed: "a", agents: 4, locations: 6, iterations: 18,
    });
    const totals = { bfs: 0, direct: 0, "direct-neighbor": 0 };
    let directSuccess = false;
    for (const request of requests) {
      const { attempt: base } = measureSearch(request, "bfs");
      totals.bfs += base.calls;
      for (const mode of ["bfs-visited", "direct", "direct-neighbor"] as const) {
        const { attempt, calls } = measureSearch(request, mode);
        assert.equal(attempt.status, base.status, scenario);
        assert.equal(attempt.taskId, base.taskId);
        assert.deepEqual(attempt.actions, base.actions);
        assert.equal(attempt.cost, base.cost);
        assert.equal(attempt.withinDeadline, base.withinDeadline);
        assert.equal(attempt.calls, calls.length);
        assert.deepEqual(calls.map((row) => row.callIndex), calls.map((_, i) => i));
        assert.equal(attempt.expansions, calls.reduce((sum, row) => sum + row.expansions, 0));
        if (mode !== "bfs-visited") totals[mode] += attempt.calls;
        if (mode === "direct-neighbor" && attempt.status === "found" && !attempt.calls) {
          directSuccess = true;
          assert.equal(attempt.directChecks, attempt.actions.length);
          assert.equal(attempt.expansions, 0);
        }
      }
    }
    assert.ok(directSuccess, scenario);
    assert.ok(totals.bfs > totals.direct && totals.direct > totals["direct-neighbor"], scenario);
  }
});

test("the untimed replay rejects corrupted actions, costs, goals and incomplete plans", (t) => {
  const { requests } = runSearchExperiment({
    scenario: "medicine-control", seed: "a", agents: 4, locations: 6, iterations: 18,
  });
  const request = requests[0]!;
  const clone = structuredClone(request);
  const plugin = new GomHtfPlugin();
  const plan = plugin.planIntention(clone.intentions, clone.world, { scenario: clone.scenario, tick: clone.world.tick });
  const before = structuredClone(request);
  assert.deepEqual(validatePlan(request, plan), { valid: true, reason: null, reached: true, cost: plan.actions.length });
  for (const broken of [
    { ...plan, goalTaskId: "different" },
    { ...plan, actions: plan.actions.slice(0, -1), taskTypes: plan.taskTypes.slice(0, -1) },
    { ...plan, actions: [{ ...plan.actions[0]!, cost: 0 }, ...plan.actions.slice(1)] },
    { ...plan, actions: [{ ...plan.actions[0]!, effects: [] }, ...plan.actions.slice(1)] },
  ]) assert.equal(validatePlan(request, broken).valid, false);
  assert.deepEqual(request, before);
  const original = GomHtfPlugin.prototype.planIntention;
  t.mock.method(GomHtfPlugin.prototype, "planIntention", function (this: GomHtfPlugin,
    ...args: Parameters<GomHtfPlugin["planIntention"]>) {
    const result = original.apply(this, args);
    result.actions[0]!.cost++;
    return result;
  });
  const { attempt } = measureSearch(request, "direct-neighbor");
  assert.equal(attempt.status, "invalid_plan");
  assert.equal(attempt.verification!.valid, false);
});

test("direct successes, invalid plans, exhausted searches and limits share a denominator, not idle or technical rows", () => {
  const { requests } = runSearchExperiment({ scenario: "medicine-control", seed: "a", agents: 4, locations: 6, iterations: 18 });
  const request = requests[0]!;
  const direct = measureSearch(request, "direct-neighbor").attempt;
  assert.equal(direct.calls, 0);
  assert.equal(direct.status, "found");
  const limited = measureSearch({ ...request, limits: { ...request.limits, maxAttemptWork: 1 } }, "direct-neighbor").attempt;
  assert.equal(limited.status, "expansion_limit");
  assert.equal(limited.directChecks, 1);
  assert.equal(limited.expansions, 0);
  const input = (attemptId: number): SearchPair => ({ scenario: "sample", seed: "a", attemptId, modes: {}, technical: [] });
  const rows: SearchPair[] = [direct, limited, { ...direct, status: "exhausted" }, { ...direct, status: "invalid_plan" },
    { ...direct, status: "goal_changed", changedGoal: true }].map((row, i) => ({
    ...input(i), modes: { "direct-neighbor": row },
  }));
  rows.push({ ...input(5), inactive: "no_active_goal" }, { ...input(6), inactive: "already_satisfied" },
    { ...input(7), inactive: "blocked_before_search" }, { ...input(8), technical: ["direct-neighbor"] });
  const result = searchTable("all", rows, 0, 1, ["direct-neighbor"])[0]!;
  assert.equal(result.attempts, 5);
  assert.equal(result.successes, 1);
  assert.equal(result.successPercent, 20);
  assert.equal(result.zeroCallSuccesses, 1);
  assert.equal(result.changedGoals, 1);
  assert.equal(result.technical, 1);
  assert.equal(result.blockedBeforeSearch, 1);
  assert.equal(result.satisfied, 1);
  assert.equal(result.idle, 1);
  assert.equal(new Set([0, 1, 2, 3].map((repeat) => searchOrder(1, repeat)[0])).size, 4);
});

test("a valid fallback after a depth limit is not success on the requested goal", () => {
  const { world, config, onTick } = createScenario({
    seed: "F08", iterations: 18, agentCount: 16, locationCount: 12,
    settlement: { householdFood: [1, 1], threatTicks: [], illnesses: [], medicineRestocks: [] },
  }, "settlement");
  const actor = "family-1-adult-1";
  for (const agent of Object.values(world.agents)) agent.needs.food = 0;
  world.agents[actor]!.needs.food = 65;
  advanceWorldTick(world, onTick!(world));
  const offer = offerAction(world, "family-2-adult-1", { kind: "neighbor", executorId: actor, resource: "grain",
    quantity: 1, deadlineTick: 12 });
  assert.ok(applyAction(offer, world).success);
  assert.ok(applyAction(orderAction(world, actor, offer.taskId!, "accept"), world).success);
  world.tasks[offer.taskId!]!.priority = 60;
  const request = { attemptId: 1, scenario: config, world, intentions: createIntentions(actor),
    limits: { maxDepth: 1, maxExpansions: 256 }, targetTaskId: offer.taskId };
  const { attempt } = measureSearch(request, "bfs");
  assert.equal(attempt.status, "goal_changed");
  assert.equal(attempt.taskId, `meal-${actor}-0`);
  assert.equal(attempt.targetTaskId, offer.taskId);
  assert.equal(attempt.verification?.reached, true);
  assert.equal(attempt.rejected[0]?.reason, "depth_limit");
  const normal = measureSearch({ ...request, limits: { ...request.limits, maxDepth: 16 } }, "bfs").attempt;
  assert.equal(normal.status, "found");
  assert.equal(normal.taskId, offer.taskId);
  assert.equal(world.tasks[offer.taskId!]!.status, "open");
});
