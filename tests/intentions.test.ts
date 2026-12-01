import assert from "node:assert/strict";
import test from "node:test";
import { createIntentions, recordIntentionResult, selectIntentionAction, type Intention } from "../src/gom-htf/intentions.js";
import { createAiPlugin } from "../src/plugins.js";
import { createScenario } from "../src/scenario.js";
import { advanceWorldTick, applyAction, finishWorldTick } from "../src/world.js";

function setup() {
  const { config, world } = createScenario({ seed: "b", iterations: 12, agentCount: 4, locationCount: 6 }, "medicine-control");
  const order = world.guildOrders["guild-delivery"]!;
  const healer = world.agents[order.courierId!]!;
  healer.needs.duty = 100;
  healer.needs.social = 0;
  const state = createIntentions(healer.id);
  // Use the existing step builder until GOM-HTF has its own decomposition methods.
  const htn = createAiPlugin("htn");
  htn.initialize(world, config);
  const step = ({ goal }: Intention) => {
    const agents = { ...world.agents, [healer.id]: { ...healer, activeTasks: [goal.taskId] } };
    return htn.buildPlan(healer.id, { ...world, agents }, { tick: world.tick, scenario: config }).actions[0]!;
  };
  return { world, order, state, step, delivery: world.tasks[order.id]!, family: world.tasks["family-care"]! };
}

test("the healer switches to family care and resumes the same delivery without collecting twice", () => {
  const { world, order, state, step, delivery, family } = setup();
  function turn() {
    advanceWorldTick(world);
    const action = selectIntentionAction(state, world, step);
    assert.ok(action);
    assert.equal(selectIntentionAction(state, world, step), null);
    const result = applyAction(action, world);
    assert.ok(result.success);
    recordIntentionResult(state, result);
    assert.equal(selectIntentionAction(state, world, step), null);
    finishWorldTick(world);
    world.tick++;
    return action;
  }

  assert.equal(turn().actionType, "collect");
  const original = state.intentions[order.id]!;
  delivery.dependencies.push(family.id);
  assert.equal(turn().taskId, family.id);
  assert.equal(original.status, "blocked");
  assert.equal(original.completedSteps.length, 1);
  assert.equal(original.promisedItemId, order.doseId);
  assert.equal(order.status, "accepted");
  while (world.tick < 10 && order.status === "accepted") turn();

  assert.equal(state.intentions[order.id], original);
  assert.equal(state.intentions[family.id]?.status, "completed");
  assert.equal(original.status, "completed");
  assert.equal(original.promisedItemId, undefined);
  assert.deepEqual(original.completedSteps.map((step) => step.type), ["collect", "move", "complete"]);
  assert.deepEqual(order.history.map((entry) => entry.status), ["offered", "accepted", "fulfilled"]);
});

test("a higher priority goal cannot take a promised dose and a failed pickup adds no progress", () => {
  const { world, order, state, step, family } = setup();
  family.priority = 100;
  family.requiredDoseId = order.doseId;
  const action = selectIntentionAction(state, world, step);
  assert.ok(action && action.taskId === order.id);
  assert.equal(state.intentions[family.id]?.reason, "item_promised");
  world.items[order.doseId]!.state.reservedBy = "agent-0";
  const result = applyAction(action, world);
  assert.equal(result.success, false);
  recordIntentionResult(state, result);
  assert.equal(state.intentions[order.id]?.completedSteps.length, 0);
  assert.equal(state.intentions[order.id]?.status, "blocked");
  assert.equal(selectIntentionAction(state, world, step), null);
});
