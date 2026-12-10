import assert from "node:assert/strict";
import test from "node:test";
import { replaySearch, runSearchExperiment } from "../src/experiments/search.js";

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
