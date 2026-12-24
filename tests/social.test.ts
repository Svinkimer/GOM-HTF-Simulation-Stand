import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { moveStep, offerAction, orderAction } from "../src/settlement/actions.js";
import { productionAction } from "../src/settlement/production.js";
import { availableStock } from "../src/settlement/stock.js";
import { acceptGuildDelivery, offerGuildDelivery, type DeliveryRequest } from "../src/social.js";
import { applyAction, canApplyAction, finishWorldTick, moveAgent, transferItemToAgent } from "../src/world.js";

function market() {
  const { world } = createScenario({ seed: "orders", iterations: 10, agentCount: 16, locationCount: 12,
    settlement: { householdFood: [0, 0], householdStock: { money: 2, grain: 1 }, merchantStock: { food: 1, money: 0 } },
  }, "settlement");
  const buy = (actor: string) => offerAction(world, actor, {
    kind: "buy", executorId: "merchant", resource: "food", quantity: 1, deadlineTick: 4,
  });
  return { world, state: world.settlement!, buy };
}

test("two buyers compete for one portion, with payment only on the winner's handover", () => {
  const { world, state, buy } = market();
  const first = buy("family-1-adult-1"), second = buy("family-2-adult-1");
  const before = structuredClone(state.stocks);
  assert.ok(applyAction(first, world).success && applyAction(second, world).success);
  const act = (id: string, step: "accept" | "refuse" | "deliver") => orderAction(world, "merchant", id, step);
  const one = first.taskId!, two = second.taskId!;
  world.tick++;
  assert.ok(applyAction(act(one, "accept"), world).success);
  assert.equal(availableStock(world, "merchant", "food"), 0);
  assert.equal(availableStock(world, "family-1", "money"), 0);
  assert.equal(applyAction(act(two, "accept"), world).reason, "insufficient_stock");
  assert.ok(applyAction(act(two, "refuse"), world).success);
  assert.equal(availableStock(world, "family-2", "money"), 2);
  assert.deepEqual(state.stocks, before);
  const delivery = act(one, "deliver");
  assert.equal(applyAction(delivery, world).reason, "wrong_location");
  moveAgent(world, first.agentId, "market");
  assert.equal(applyAction({ ...delivery, agentId: second.agentId }, world).reason, "wrong_executor");
  assert.ok(!canApplyAction({ ...delivery, effects: [...delivery.effects, { kind: "completeTask", taskId: two }] }, world).ok);
  assert.deepEqual(state.stocks, before);
  world.tick = 4;
  const result = applyAction(delivery, world);
  assert.ok(result.success);
  assert.equal(result.events.at(-1)!.type, "stock_changed");
  assert.equal(state.orders[one]!.history.at(-1)!.eventId, result.events.at(-1)!.id);
  finishWorldTick(world);
  assert.equal(state.orders[one]!.status, "fulfilled");
  assert.equal(state.orders[two]!.status, "refused");
  assert.deepEqual(state.stocks.merchant, { food: 0, money: 2 });
  assert.deepEqual(state.stocks["family-1"], { food: 1, money: 0, grain: 1 });
  assert.deepEqual(state.stocks["family-2"], before["family-2"]);
  assert.ok(!applyAction(delivery, world).success);
  assert.deepEqual(state.appliedOperations, [one]);
  for (const id of [one, two]) {
    for (const actor of world.tasks[id]!.assignedAgentIds) assert.ok(!world.agents[actor]!.activeTasks.includes(id));
  }
});

test("refusal or expiry releases each reservation once, without a stock operation", () => {
  const { world, state, buy } = market();
  const request = buy("family-1-adult-1");
  const id = request.taskId!;
  const before = structuredClone(state.stocks);
  assert.ok(applyAction(request, world).success);
  assert.ok(applyAction(orderAction(world, "merchant", id, "accept"), world).success);
  const branch = structuredClone(world);
  const refusal = orderAction(world, "merchant", id, "refuse");
  assert.ok(applyAction(refusal, world).success);
  assert.ok(!applyAction(refusal, world).success);
  branch.tick = 4;
  assert.equal(finishWorldTick(branch).filter((e) => e.taskId === id).length, 1);
  assert.equal(finishWorldTick(branch).filter((e) => e.taskId === id).length, 0);
  assert.equal(branch.settlement!.orders[id]!.status, "expired");
  for (const snapshot of [world, branch]) {
    assert.deepEqual(snapshot.settlement!.stocks, before);
    assert.deepEqual(snapshot.settlement!.appliedOperations, []);
    assert.equal(availableStock(snapshot, "family-1", "money"), 2);
    assert.equal(availableStock(snapshot, "merchant", "food"), 1);
    assert.equal(snapshot.settlement!.orders[id]!.history.length, 3);
  }
});

test("a buyer can retry only once the rival releases the last portion", () => {
  const { world, buy } = market();
  const first = buy("family-1-adult-1"), second = buy("family-2-adult-1");
  assert.ok(applyAction(first, world).success && applyAction(second, world).success);
  assert.ok(applyAction(orderAction(world, "merchant", first.taskId!, "accept"), world).success);
  assert.ok(applyAction(orderAction(world, "merchant", second.taskId!, "refuse"), world).success);
  world.tick++;
  assert.equal(applyAction(buy(second.agentId), world).reason, "unchanged_order");
  assert.ok(applyAction(orderAction(world, "merchant", first.taskId!, "refuse"), world).success);
  assert.ok(applyAction(buy(second.agentId), world).success);
});

test("the market checks both parties, the trading day and the return route after expiry", () => {
  const { world, state, buy } = market();
  assert.equal(applyAction(buy("family-1-child"), world).reason, "wrong_participant");
  const seller = "family-1-adult-1";
  state.stocks.merchant!.money = 1;
  const sale = offerAction(world, seller, {
    kind: "sell", executorId: "merchant", resource: "grain", quantity: 1, deadlineTick: 2,
  });
  const id = sale.taskId!;
  assert.ok(applyAction(sale, world).success);
  assert.ok(applyAction(orderAction(world, "merchant", id, "accept"), world).success);
  const delivery = orderAction(world, "merchant", id, "deliver");
  const move = moveStep(world, seller, id, "market")!;
  assert.ok(applyAction(move, world).success);
  assert.equal(applyAction(delivery, world).reason, "not_market_day");
  assert.equal(availableStock(world, "merchant", "money"), 0);
  assert.equal(availableStock(world, "family-1", "grain"), 0);
  world.tick = 2;
  finishWorldTick(world);
  world.tick++;
  assert.equal(availableStock(world, "merchant", "money"), 1);
  assert.equal(availableStock(world, "family-1", "grain"), 1);
  assert.ok(!canApplyAction(delivery, world).ok);
  assert.ok(!canApplyAction(moveStep(world, seller, id, "smithy")!, world).ok);
  assert.ok(applyAction(moveStep(world, seller, id, "home1")!, world).success);
  assert.equal(world.agents[seller]!.locationId, "home1");
});

test("a refused neighbor request can switch adults but cannot repeat without a change", () => {
  const { world, state } = market();
  const issuer = "family-1-adult-1", first = "family-2-adult-1", second = "family-2-adult-2";
  const ask = (executorId: string) => offerAction(world, issuer, {
    kind: "neighbor", executorId, resource: "grain", quantity: 1, deadlineTick: 6,
  });
  const initial = ask(first);
  assert.ok(applyAction(initial, world).success);
  assert.ok(applyAction(orderAction(world, first, initial.taskId!, "refuse"), world).success);
  world.tick++;
  assert.equal(applyAction(ask(first), world).reason, "unchanged_order");
  const next = ask(second);
  assert.ok(applyAction(next, world).success);
  assert.ok(applyAction(orderAction(world, second, next.taskId!, "accept"), world).success);
  assert.equal(applyAction(productionAction(world, first, "cook"), world).reason, "reserved_stock");
  assert.equal(state.stocks["family-2"]!.grain, 1);
  moveAgent(world, second, "home1");
  assert.ok(applyAction(orderAction(world, second, next.taskId!, "deliver"), world).success);
  assert.equal(state.stocks["family-1"]!.grain, 2);
  assert.equal(state.stocks["family-2"]!.grain, 0);
  world.tick++;
  assert.ok(applyAction(ask(first), world).success);
});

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
