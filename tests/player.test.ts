import assert from "node:assert/strict";
import test from "node:test";
import { advanceIntervention, receiveRequest } from "../src/quests/player.js";
import { runSimulation } from "../src/simulation.js";
import { applyAction, finishWorldTick } from "../src/world.js";

const options = { ai: "gom-htf", iterations: 18, agents: 4, locations: 6, seed: "a" } as const;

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
