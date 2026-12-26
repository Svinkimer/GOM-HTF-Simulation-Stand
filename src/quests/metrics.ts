import { normalizedSequenceDistance } from "../metrics.js";
import type { StockChange } from "../events.js";
import type { WorldEvent } from "../types.js";
import type { Quest } from "./generator.js";
import type { Involvement } from "./involvement.js";
import type { Situation } from "./situations.js";

export type QuestStep = Situation["cause"] | "blockage" | "handover" | "delivery";

// The generator has already linked the obstacle, pickup and delivery to their events.
// Only a handover adds another actor's action to the delivery.
export function questStructure(quest: Pick<Quest, "obstacle" | "assistance">): QuestStep[] {
  const steps: QuestStep[] = [quest.obstacle.cause, "blockage"];
  if (quest.assistance.pickup === "handover") steps.push("handover");
  steps.push("delivery");
  return steps;
}

// Phase prerequisites, not all the events that happened to share a task ID.
const prerequisites: Record<string, string[]> = {
  report: ["threat"], authorize: ["report"], equip: ["authorize"], serve: ["equip", "forge_delivery"],
  service_ended: ["serve"], pay_soldier: ["service_ended"], levy: ["report"], demand: ["levy", "defer"],
  defer: ["demand"], pay_tax: ["demand"], call_worker: ["authorize", "forge_delivery"],
  load: ["call_worker", "player_takeover"], unload: ["load", "player_takeover"], return_home: ["unload"],
  pay_worker: ["return_home"], call_healer: ["illness_started"], accept_visit: ["call_healer"],
  refuse_visit: ["call_healer"], dispense: ["accept_visit"], treat: ["accept_visit", "dispense"],
  care: ["illness_started"], recovered: ["illness_started", "care", "treat"],
  order_accepted: ["order_offered"], order_refused: ["order_offered", "order_accepted"],
  fulfilled: ["order_accepted"], task_completed: ["meal"], player_takeover: ["call_worker", "load"],
};

const labels: Record<string, string> = {
  report: "report", authorize: "approval", equip: "issue", serve: "service", pay_soldier: "payment",
  levy: "levy", demand: "demand", defer: "deferral", pay_tax: "payment", call_worker: "assignment",
  load: "issue", unload: "delivery", return_home: "return", pay_worker: "payment", call_healer: "request",
  accept_visit: "acceptance", refuse_visit: "refusal", dispense: "issue", treat: "treatment", care: "care",
  recovered: "recovery", order_offered: "offer", order_accepted: "acceptance", order_refused: "refusal",
  production: "production", meal: "consumption", task_completed: "completion", player_buy: "trade",
  player_authorized: "approval", player_issue: "issue", player_deliver: "delivery", player_takeover: "labor_transfer",
  player_request_accepted: "accept_help", goal_blocked: "blockage", agent_moved: "travel",
};

function operation(event: WorldEvent) {
  const p = event.payload;
  if (event.type !== "stock_changed") return event.type;
  if (p.recipe) return "production";
  if (p.status === "fulfilled") return "fulfilled";
  if (typeof p.step === "string") return p.step;
  if (p.source === "scheduled_restock") return "restock";
  return event.taskId && p.operationId === event.taskId ? "meal" : "stock_change";
}

// Each balance has a FIFO queue of credits. Opening units have no producer;
// a debit links only to the lots it actually consumes, never to a nearby sale.
function stockSources(lots: Map<string, { amount: number; source?: string }[]>, event: WorldEvent, links: Set<string>) {
  if (event.type !== "stock_changed" || !Array.isArray(event.payload.changes)) return;
  for (const change of event.payload.changes as StockChange[]) {
    const key = JSON.stringify([change.ownerId, change.resource]);
    const balance = lots.get(key) ?? [{ amount: change.before }];
    lots.set(key, balance);
    let remaining = change.spent;
    while (remaining > 0 && balance.length) {
      const lot = balance[0]!;
      const used = Math.min(remaining, lot.amount);
      if (used && lot.source) links.add(lot.source);
      remaining -= used;
      lot.amount -= used;
      if (!lot.amount) balance.shift();
    }
    if (change.received) balance.push({ amount: change.received, source: event.id });
  }
}

export function settlementMetrics(history: readonly WorldEvent[], completionId: string, obstacleId: string) {
  const edges = new Map<string, Set<string>>();
  const phases = new Map<string, string>();
  const lots = new Map<string, { amount: number; source?: string }[]>();
  const applied = new Map<string, WorldEvent>();
  const moves = new Map<string, string>();
  const phaseKey = (task: string, step: string) => JSON.stringify([task, step]);
  let playerStep: string | undefined;
  for (const event of history) {
    const { id, type, taskId, payload: p, agentId, actionId } = event;
    if (edges.has(id)) throw new Error(`Duplicate event in quest history: ${id}`);
    const links = new Set<string>();
    edges.set(id, links);
    if (type === "action_applied" && actionId) applied.set(actionId, event);
    const step = operation(event);
    const subject = String(p.tripId ?? taskId ?? "");
    for (const prior of prerequisites[step] ?? []) {
      const source = phases.get(phaseKey(subject, prior));
      if (source) links.add(source);
    }
    if (step === "goal_blocked" || step === "player_request_accepted") {
      if (Array.isArray(p.eventIds)) for (const source of p.eventIds) if (edges.has(source) && source !== id) links.add(source);
      if (step === "goal_blocked") {
        for (const prior of ["report", "demand", "call_healer", "order_accepted", "order_offered", "service_ended", "return_home"]) {
          const source = phases.get(phaseKey(subject, prior));
          if (source) links.add(source);
        }
      }
    }
    if (step === "order_offered" && p.defenseId) {
      const source = phases.get(phaseKey(String(p.defenseId), "report"));
      if (source) links.add(source);
    }
    if (step === "fulfilled" && p.defenseId) phases.set(phaseKey(String(p.defenseId), "forge_delivery"), id);
    if (p.taxId) phases.set(phaseKey(String(p.taxId), step), id);
    if (p.transportId) phases.set(phaseKey(String(p.transportId), step), id);
    if (p.permitId && edges.has(String(p.permitId))) links.add(String(p.permitId));
    if (agentId === "player" && p.obstacleId === obstacleId) {
      if (playerStep) links.add(playerStep);
      playerStep = id;
    }
    if (agentId && taskId) {
      const key = phaseKey(taskId, agentId);
      const move = moves.get(key);
      if (move && (type === "agent_moved" || actionId && type !== "action_applied" && type !== "action_attempted")) links.add(move);
      if (type === "agent_moved") moves.set(key, id);
    }
    stockSources(lots, event, links);
    if (subject) phases.set(phaseKey(subject, step), id);
    // The verified counterfactual ties the completed obligation to the intervention.
    if (id === completionId && playerStep) links.add(playerStep);
  }
  const visited = new Set<string>();
  const pending = [completionId];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    const sources = edges.get(id);
    if (!sources) throw new Error(`Missing quest evidence: ${id}`);
    visited.add(id);
    pending.push(...sources);
  }
  if (!visited.has(obstacleId)) throw new Error(`Missing obstacle in quest history: ${obstacleId}`);
  const structure: string[] = [];
  const contributors = new Map<string, Involvement["contributors"][number]["evidence"]>();
  const causalLinks = [];
  for (const event of history) {
    if (!visited.has(event.id)) continue;
    const { id, type, branchId, agentId, executorId, actionId, taskId, tick, payload: p } = event;
    const step = operation(event);
    const label = step === "fulfilled" ? (p.kind === "supply" || p.kind === "neighbor" ? "delivery" : "trade")
      : step === "stock_change" && p.changes ? "consumption" : labels[step];
    if (step === "goal_blocked" && p.initialDeficit) structure.push("initial_shortage");
    if (label) structure.push(label);
    causalLinks.push({ branchId, eventId: id, sources: [...edges.get(id)!] });
    const action = actionId && applied.get(actionId);
    if (!label || !agentId || agentId === "player" || !action || action.agentId !== agentId || executorId !== agentId ||
        action.tick !== tick || action.branchId !== branchId || action.taskId !== taskId ||
        event.effectIndex === undefined || !actionId) continue;
    const evidence = contributors.get(agentId) ?? [];
    evidence.push({ eventId: id, branchId, type, actionId, appliedEventId: action.id });
    contributors.set(agentId, evidence);
  }
  return { structure, causalLinks, involvement: { count: contributors.size,
    contributors: Array.from(contributors, ([agentId, evidence]) => ({ agentId, evidence })) } };
}

export interface MeasuredQuest { structure: readonly string[]; involvement: { count: number } }

// The first quest establishes the reference set; a repeated structure scores zero.
export function meanNovelty(scores: readonly (number | null)[], size = scores.length) {
  if (size < 2) return null;
  return scores.slice(1, size).reduce<number>((sum, score) => sum + score!, 0) / (size - 1);
}

export function episodeMetrics(episodes: readonly { quests: readonly MeasuredQuest[]; ticks: number }[]) {
  const quests = episodes.flatMap((episode) => episode.quests);
  const withoutTravel = quests.map((q) => q.structure.filter((step) => step !== "travel"));
  const noveltyByQuest: (number | null)[] = [];
  let distance = 0;
  let distanceWithoutTravel = 0;
  let pairs = 0;
  let participants = 0;
  for (const [index, quest] of quests.entries()) {
    participants += quest.involvement.count;
    let nearest = Infinity;
    for (let j = 0; j < index; j++) {
      const current = normalizedSequenceDistance(quest.structure, quests[j]!.structure);
      distance += current;
      nearest = Math.min(nearest, current);
      distanceWithoutTravel += normalizedSequenceDistance(withoutTravel[index]!, withoutTravel[j]!);
      pairs++;
    }
    noveltyByQuest.push(index ? nearest : null);
  }
  const ticks = episodes.reduce((sum, episode) => sum + episode.ticks, 0);
  const withQuest = episodes.filter((episode) => episode.quests.length).length;
  return {
    episodes: episodes.length,
    ticks, withQuest,
    quests: quests.length,
    pairs,
    diversity: pairs ? distance / pairs : null,
    diversityWithoutTravel: pairs ? distanceWithoutTravel / pairs : null,
    noveltyByQuest,
    novelty: meanNovelty(noveltyByQuest),
    averageInvolvement: quests.length ? participants / quests.length : null,
    questFrequency: episodes.length ? withQuest / episodes.length : null,
    questsPer100Ticks: ticks ? quests.length * 100 / ticks : null,
  };
}

export function computeQuestMetrics(episodes: readonly (Quest | null)[]) {
  const { ticks, withQuest, questsPer100Ticks, noveltyByQuest, ...metrics } = episodeMetrics(
    episodes.map((quest) => ({ quests: quest ? [quest] : [], ticks: 0 })));
  return metrics;
}
