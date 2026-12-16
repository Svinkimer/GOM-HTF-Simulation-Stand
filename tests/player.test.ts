import assert from "node:assert/strict";
import test from "node:test";
import { measureInvolvement } from "../src/quests/involvement.js";
import { advanceIntervention, receiveRequest } from "../src/quests/player.js";
import { runReplay } from "../src/quests/replay.js";
import { runSimulation } from "../src/simulation.js";
import { applyAction, finishWorldTick } from "../src/world.js";

const options = { ai: "gom-htf", iterations: 18, agents: 4, locations: 6, seed: "a" } as const;

test("quest involvement counts each actor once and requires evidence for the handover", () => {
  const { main, comparison, quest } = runReplay({ ...options, scenario: "medicine-storekeeper" });
  assert.ok(quest && comparison);
  const { count, contributors } = quest.involvement;
  assert.equal(count, 2);
  assert.deepEqual(contributors.map((c) => c.agentId), ["agent-1", "agent-4"]);
  assert.deepEqual(contributors[0]!.evidence.map((e) => e.type), ["guild_order_accepted", "item_collected"]);
  const transfer = comparison.trial.events.find((e) => e.type === "item_transferred")!;
  assert.deepEqual(contributors[1]!.evidence, [{ branchId: "help", eventId: transfer.id, type: transfer.type }]);

  const history = { ...main.world, events: main.world.events.slice(0, comparison.sharedEventCount) };
  const mentions = Array.from({ length: 5 }, (_, i) => ({ ...transfer, id: `mention-${i}`, type: "plan_built" }));
  const withoutIssue = comparison.trial.events.filter((e) => e.id !== transfer.id);
  const result = measureInvolvement(quest, history, [...withoutIssue, ...mentions, { ...transfer, branchId: "refusal" }]);
  assert.equal(result.count, 1);
  assert.deepEqual(result.contributors, [contributors[0]]);
});

test("replay isolates both outcomes and reproduces refusal from the same request", () => {
  const run = { ...options, scenario: "medicine-shortage" };
  let builds = 0;
  const { main, comparison, quest } = runReplay(run, "help", { onPlanningRequest: () => builds++ });
  assert.ok(comparison);
  assert.deepEqual(main.world, runSimulation(run).world);
  assert.equal(builds, main.diagnostics.selections.filter((s) => s.cache === "miss").length);
  const { refusal, trial, situation } = comparison;
  assert.equal(refusal.endTick, trial.endTick);
  assert.equal(refusal.goals[situation.taskId], "failed");
  assert.equal(trial.goals[situation.taskId], "completed");
  assert.deepEqual(comparison.changedGoals, [situation.taskId]);
  assert.ok(quest);
  assert.equal(quest.source.taskId, situation.taskId);
  assert.equal(quest.assistance.pickup, "collect");
  assert.ok(quest.success.completedAtTick <= quest.deadlineTick);
  assert.equal(quest.outcomes.refusal.status, "failed");
  assert.equal(quest.outcomes.help.status, "completed");
  assert.equal(refusal.playerCost, 0);
  assert.equal(trial.playerCost, 7);
  assert.deepEqual(trial.consumedItems, [...refusal.consumedItems, "dose-2"]);
  const repeated = runReplay(run, "refuse");
  assert.equal(repeated.quest, null);
  assert.equal(repeated.candidate?.reason, "unchanged_goal");
  const repeat = repeated.comparison!;
  assert.equal(repeat.costDifference, 0);
  assert.deepEqual(repeat.changedGoals, []);
  assert.deepEqual(repeat.trial.events.map((event) => ({ ...event, branchId: "refusal" })), refusal.events);
});

test("the player can deliver a free or guarded reserve without replacing the assigned NPC", () => {
  for (const scenario of ["medicine-shortage", "medicine-storekeeper"]) {
    const run = { ...options, scenario };
    const refusal = runSimulation({ ...run, playerDecision: "refuse" });
    assert.equal(refusal.intervention?.status, "refused");
    assert.deepEqual(refusal.world, runSimulation(run).world);
    const { world, intervention, actionResults } = runSimulation({ ...run, playerDecision: "help" });
    assert.equal(intervention?.status, "delivered");
    const steps = intervention.results;
    assert.equal(steps[3]?.action.actionType, scenario === "medicine-storekeeper" ? "trade" : "collect");
    assert.ok(steps.every(({ action, tick }) => !actionResults.some((r) => r.tick === tick && r.action.agentId === action.agentId)));
    assert.equal(world.guildOrders["guild-delivery"]?.status, "fulfilled");
    assert.equal(world.guildOrders["guild-delivery"]?.courierId, "agent-1");
    const target = world.tasks[intervention.situation.taskId]!;
    assert.equal(target.pluginData.completedBy, "player");
    assert.deepEqual(target.assignedAgentIds, [intervention.situation.agentId]);
    assert.equal(world.items["dose-2"]?.quantity, 0);
    assert.equal(applyAction(steps.at(-1)!.action, world).success, false);
  }
});

test("the reserve must be available and reachable by the inclusive delivery deadline", () => {
  const start = runSimulation({ ...options, scenario: "medicine-shortage", iterations: 2 }).world;
  for (const outcome of ["delivered", "deadline", "reserve_unavailable", "no_route"]) {
    const world = structuredClone(start);
    const task = world.tasks["guild-delivery"]!;
    task.deadlineTick = outcome === "deadline" ? 6 : 7;
    if (outcome === "reserve_unavailable") world.items["dose-2"]!.state.reservedBy = "agent-0";
    if (outcome === "no_route") world.locations["loc-0"]!.neighbors = [];
    const intervention = receiveRequest(world, "help")!;
    for (; world.tick <= 7; world.tick++) {
      advanceIntervention(world, intervention);
      finishWorldTick(world);
    }
    assert.equal(intervention.reason ?? intervention.status, outcome);
    assert.equal(task.status === "completed", outcome === "delivered");
    assert.equal(world.items["dose-2"]?.quantity, outcome === "delivered" ? 0 : 1);
  }
});
