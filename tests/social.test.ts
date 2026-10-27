import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { acceptGuildDelivery, offerGuildDelivery, type DeliveryRequest } from "../src/social.js";
import { applyAction, finishWorldTick, moveAgent, transferItemToAgent } from "../src/world.js";

function guild() {
  const { world } = createScenario({ iterations: 4, agentCount: 6, locationCount: 4, seed: "guild" }, "static");
  const issuer = world.agents["agent-1"]!;
  for (const id of ["agent-0", "agent-3", "agent-5"]) {
    world.agents[id]!.skills = ["medicine"];
    issuer.relations[id]!.trust = id === "agent-0" ? 9 : 4;
  }
  const dose = Object.values(world.items).find((item) => item.tags.includes("medicine"))!;
  dose.singleUse = true;
  const request: DeliveryRequest = {
    id: "infirmary", guildId: "org-guild", issuerId: issuer.id, destinationId: "loc-0",
    doseId: dose.id, deadlineTick: 2, requiredSkill: "medicine", minimumTrust: 3, priority: 8,
  };
  return { world, issuer, dose, request };
}

test("guild membership and skill restrict candidates, then trust and ID decide", () => {
  const { world, issuer, request } = guild();
  const reversed = structuredClone(world);
  reversed.agents = Object.fromEntries(Object.entries(reversed.agents).reverse());
  const initial = offerGuildDelivery(world, request);
  assert.equal(initial.courierId, "agent-3");
  assert.equal(offerGuildDelivery(reversed, request).courierId, initial.courierId);
  issuer.relations["agent-5"]!.trust = 6;
  assert.equal(offerGuildDelivery(world, { ...request, id: "trusted" }).courierId, "agent-5");
  world.agents["agent-5"]!.skills = [];
  assert.equal(offerGuildDelivery(world, { ...request, id: "skilled" }).courierId, "agent-3");
  issuer.relations["agent-3"]!.trust = 2;
  assert.equal(offerGuildDelivery(world, { ...request, id: "none" }).status, "unassigned");
  assert.equal(initial.candidates.find((c) => c.agentId === "agent-5")?.trust, 4);
});

test("only delivery fulfills the accepted order, while a missed deadline expires it", () => {
  const { world, dose, request } = guild();
  const order = offerGuildDelivery(world, request);
  const courier = world.agents[order.courierId!]!;
  const personal = [...courier.activeTasks];
  assert.equal(world.tasks[order.id], undefined);
  assert.throws(() => acceptGuildDelivery(world, order.id, "agent-5"));
  const task = acceptGuildDelivery(world, order.id, courier.id);
  assert.deepEqual(courier.activeTasks, [...personal, task.id]);
  assert.throws(() => acceptGuildDelivery(world, order.id, courier.id));
  moveAgent(world, courier.id, dose.locationId!);
  assert.ok(transferItemToAgent(world, dose.id, courier.id));
  finishWorldTick(world);
  assert.equal(order.status, "accepted");
  world.tick = order.deadlineTick;
  const late = structuredClone(world);
  finishWorldTick(late);
  assert.equal(late.guildOrders[order.id]?.status, "expired");

  moveAgent(world, courier.id, order.destinationId);
  const result = applyAction({
    id: "deliver", agentId: courier.id, taskId: task.id, name: task.name, taskType: task.taskType,
    actionType: "complete", targetAgentIds: [], semanticTags: [], preconditions: [], effects: task.effects,
    cost: 1, narrativeRisk: 0, expectedLiterals: [],
  }, world);
  finishWorldTick(world);
  assert.ok(result.success);
  assert.deepEqual(order.history.map((entry) => entry.status), ["offered", "accepted", "fulfilled"]);
  assert.equal(order.history.at(-1)?.eventId, result.events.at(-1)?.id);
  assert.equal(order.status, "fulfilled");
});
