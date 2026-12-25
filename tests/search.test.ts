import assert from "node:assert/strict";
import test from "node:test";
import { measureSearch, replaySearch, runSearchExperiment } from "../src/experiments/search.js";

test("paired planning keeps the original intentions and sums solver calls per attempt", () => {
  const { requests, attempts, calls } = runSearchExperiment({
    scenario: "medicine-disruption", seed: "a", agents: 4, locations: 6, iterations: 18,
  });
  assert.equal(attempts.length, requests.length * 2);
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
  assert.equal(care.length, 2);
  for (const row of care) {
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
