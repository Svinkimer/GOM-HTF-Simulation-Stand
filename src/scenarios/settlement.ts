import { makeEvent } from "../events.js";
import { Rng } from "../random.js";
import type { ScenarioBuildOptions, ScenarioBuildResult } from "../scenario.js";
import { advanceCivic, type CivicCase } from "../settlement/civic.js";
import { validateStocks } from "../settlement/stock.js";
import type { SettlementOrder } from "../settlement/orders.js";
import { addTask } from "../tasks.js";
import type { AgentId, LocationId, SkillTag, Stock, WorldEvent, WorldState } from "../types.js";

export interface SettlementConfig {
  toolDurability: number;
  harvestInterval: number;
  harvestYield: number;
  manualYield: number;
  hungerPerTick: number;
  hungerThreshold: number;
  mealRelief: number;
  mealDeadlineTicks: number;
  marketInterval: number;
  householdFood: [number, number];
  householdStock: Stock;
  // Per-family overrides of householdStock.tools, including zero.
  householdTools: Record<string, number>;
  smithyStock: Stock;
  merchantStock: Stock;
  warehouseStock: Stock;
  treasury: number;
  threatTicks: number[];
  illnesses: { tick: number; agentId: AgentId }[];
  medicineRestocks: { tick: number; quantity: number }[];
  illnessTicks: number;
  serviceTicks: number;
  playerStock: Stock;
  playerTurns: number;
  observationTicks: number;
}

export interface SettlementState {
  orders: Record<string, SettlementOrder>;
  civic: Record<string, CivicCase>;
  illnessTicks: number;
  serviceTicks: number;
  marketDayTick?: number;
  nextMarketTick?: number;
  farming: Pick<SettlementConfig, "toolDurability" | "harvestInterval" | "harvestYield" | "manualYield">;
  nextHarvestTick: Record<string, number>;
  toolUsesLeft: Record<string, number>;
  lastHungerTick?: number;
  households: Record<string, { home: LocationId; adults: AgentId[]; children: AgentId[] }>;
  stocks: Record<string, Stock>;
  appliedOperations: string[];
}

export type SettlementEvent =
  | { tick: number; type: "market_day" | "threat"; locationId: LocationId }
  | { tick: number; type: "illness"; agentId: AgentId }
  | { tick: number; type: "medicine_restock"; quantity: number };

const defaults: SettlementConfig = {
  toolDurability: 3, harvestInterval: 8, harvestYield: 3, manualYield: 1,
  hungerPerTick: 5, hungerThreshold: 70, mealRelief: 45, mealDeadlineTicks: 4,
  marketInterval: 6, householdFood: [1, 3], householdStock: { grain: 2, tools: 1, money: 4 },
  householdTools: {},
  smithyStock: { iron: 1, wood: 2 }, merchantStock: { food: 3, grain: 2, money: 8 },
  warehouseStock: { weapons: 1, medicine: 2, wood: 3 }, treasury: 10,
  threatTicks: [14, 34], illnessTicks: 10, serviceTicks: 3,
  playerStock: { money: 4, wood: 1 }, playerTurns: 8, observationTicks: 8,
  illnesses: [{ tick: 20, agentId: "family-1-adult-1" }, { tick: 21, agentId: "family-2-adult-1" },
    { tick: 36, agentId: "family-1-adult-2" }],
  medicineRestocks: [{ tick: 30, quantity: 1 }],
};

const places = {
  home1: "Первый дом", home2: "Второй дом", field: "Поле", forest: "Лес", mine: "Рудник",
  smithy: "Кузница", market: "Рынок", warehouse: "Склад", infirmary: "Лазарет",
  townHall: "Ратуша", barracks: "Казарма", outpost: "Застава",
};
type Place = keyof typeof places;
const roads: [Place, Place][] = [
  ["home1", "field"], ["home2", "field"], ["home1", "market"], ["home2", "infirmary"],
  ["field", "forest"], ["forest", "mine"], ["mine", "smithy"], ["smithy", "market"],
  ["smithy", "warehouse"], ["market", "warehouse"], ["market", "townHall"], ["market", "infirmary"],
  ["townHall", "barracks"], ["warehouse", "barracks"], ["barracks", "outpost"],
];

function advanceHunger(world: WorldState, settings: SettlementConfig): void {
  const state = world.settlement!;
  const initial = state.lastHungerTick === undefined;
  state.lastHungerTick = world.tick;
  const { hungerPerTick, hungerThreshold, mealRelief } = settings;
  for (const [family, { home, adults, children }] of Object.entries(state.households)) {
    for (const person of [...children, ...adults]) {
      const { needs, name } = world.agents[person]!;
      const hungry = needs.food >= hungerThreshold;
      needs.food = Math.min(100, needs.food + hungerPerTick);
      if (needs.food < hungerThreshold || (hungry && !initial)) continue;

      const child = children.includes(person);
      const id = `meal-${person}-${world.tick}`;
      addTask(world, {
        id, kind: "task", tags: [], pluginData: {}, name: child ? `Накормить: ${name}` : "Поесть",
        taskKind: "goal", taskType: child ? "feed_dependent" : "eat", ownerId: family, roleId: "parent",
        assignedAgentIds: child ? [...adults] : [person], targetLocationId: home, targetEntityIds: [person],
        deadlineTick: world.tick + settings.mealDeadlineTicks,
        goal: { kind: "needAtMost", agentId: person, need: "food", value: hungerThreshold - 1 },
        preconditions: child ? [{ kind: "agentAt", agentId: person, locationId: home }] : [],
        effects: [
          { kind: "stockOperation", operationId: id, movements: [
            { kind: "consume", from: family, resource: "food", quantity: 1 },
          ] },
          { kind: "changeNeed", agentId: person, need: "food", delta: -mealRelief },
        ],
        priority: child ? 10 : 8, dependencies: [], status: "open", semanticTags: ["family", "food"],
      });
    }
  }
}

export function createSettlement(options: ScenarioBuildOptions, world: WorldState,
                                 connectRelations: (world: WorldState, rng: Rng) => void): ScenarioBuildResult {
  const { seed, iterations } = options;
  const settings = structuredClone({ ...defaults, ...options.settlement });
  // Separate streams keep the reserve independent of the population, calendar and AI.
  if (!options.settlement?.warehouseStock) settings.warehouseStock.weapons = new Rng(seed + ":reserve").int(0, 1);
  const { marketInterval, householdFood, householdStock, smithyStock, merchantStock, warehouseStock, treasury } = settings;
  const [minFood, maxFood] = householdFood;
  const { toolDurability, harvestInterval, harvestYield, manualYield } = settings;
  if ([toolDurability, harvestInterval, harvestYield, manualYield].some((n) => !Number.isSafeInteger(n) || n < 1)
      || manualYield > harvestYield) throw new Error("Invalid farming configuration");
  const { hungerPerTick, hungerThreshold, mealRelief } = settings;
  // A single serving must satisfy even a resident who waited at maximum hunger.
  if ([hungerPerTick, hungerThreshold, mealRelief].some((n) => !Number.isInteger(n) || n < 1 || n > 100)
      || 100 - mealRelief >= hungerThreshold || !Number.isSafeInteger(settings.mealDeadlineTicks)
      || settings.mealDeadlineTicks < 0) throw new Error("Invalid hunger configuration");
  if (!Number.isSafeInteger(marketInterval) || marketInterval < 1 || minFood > maxFood ||
      [minFood, maxFood].some((n) => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid settlement configuration");
  const { illnessTicks, serviceTicks, threatTicks, illnesses, medicineRestocks } = settings;
  const ticks = [...threatTicks, ...illnesses.map((e) => e.tick), ...medicineRestocks.map((e) => e.tick)];
  if ([illnessTicks, serviceTicks, settings.playerTurns, settings.observationTicks, ...medicineRestocks.map((e) => e.quantity)]
      .some((n) => !Number.isSafeInteger(n) || n < 1)
      || ticks.some((tick) => !Number.isSafeInteger(tick) || tick < 0)
      || new Set(threatTicks).size !== threatTicks.length || new Set(medicineRestocks.map((e) => e.tick)).size !== medicineRestocks.length
      || new Set(illnesses.map((e) => `${e.agentId}:${e.tick}`)).size !== illnesses.length) {
    throw new Error("Invalid civic calendar");
  }

  world.rules = "settlement";
  const settlement: SettlementState = {
    orders: {}, civic: {}, illnessTicks, serviceTicks,
    farming: { toolDurability, harvestInterval, harvestYield, manualYield },
    nextHarvestTick: {}, toolUsesLeft: {},
    households: {},
    appliedOperations: [],
    stocks: { woodcutter: {}, miner: {}, smithy: { ...smithyStock }, merchant: { ...merchantStock }, warehouse: { ...warehouseStock },
      treasury: { money: treasury }, soldier: {}, outpost: {}, healer: {}, player: { ...settings.playerStock } },
  };
  world.settlement = settlement;
  for (const [id, name] of Object.entries(places)) {
    world.locations[id] = { id, kind: "location", name, tags: [id], pluginData: {}, neighbors: [], access: [],
      agents: [], items: [], tasks: [], facts: [], resources: {} };
  }
  for (const [a, b] of roads) {
    world.locations[a]!.neighbors.push({ to: b, cost: 1 });
    world.locations[b]!.neighbors.push({ to: a, cost: 1 });
  }
  for (const [id, name] of Object.entries({ town: "Городское управление", watch: "Городская стража" })) {
    world.organizations[id] = { id, name, kind: "organization", tags: [], pluginData: {},
      memberIds: [], resources: {}, policies: [] };
  }

  const population = new Rng(seed + ":population");
  function resident(id: AgentId, name: string, locationId: Place, roles: string[], skills: SkillTag[] = [],
                    organizationId?: string) {
    world.agents[id] = {
      id, name, kind: "agent", tags: ["npc"], pluginData: {}, locationId, skills, traits: [],
      stats: { stamina: population.int(4, 9), social: population.int(3, 9),
        cunning: population.int(3, 9), discipline: population.int(3, 9) },
      needs: { food: population.int(20, 65), wealth: 30, safety: 30, social: 30, duty: 30 },
      roles: roles.map((role, i) => ({ id: role, name: role, priority: 8 - i })),
      organizationMemberships: organizationId ? [{ organizationId, role: roles[0]!, rank: 1, loyalty: 8 }] : [],
      inventory: [], activeTasks: [], relations: {}, beliefs: { knownFacts: ["world:initialized"], lastObservedTick: 0 },
    };
    world.locations[locationId]!.agents.push(id);
    if (organizationId) world.organizations[organizationId]!.memberIds.push(id);
  }

  const stock = new Rng(seed + ":stock");
  for (const [number, home] of [[1, "home1"], [2, "home2"]] as const) {
    const id = "family-" + number;
    const adults = [id + "-adult-1", id + "-adult-2"];
    const child = id + "-child";
    for (const [i, adult] of adults.entries()) {
      resident(adult, `Крестьянин ${number}.${i + 1}`, home, ["farmer", "parent"]);
    }
    resident(child, `Ребёнок ${number}`, home, ["child"]);
    settlement.households[id] = { home, adults, children: [child] };
    settlement.nextHarvestTick[id] = 0;
    settlement.stocks[id] = { food: stock.int(minFood, maxFood), ...householdStock };
  }
  for (const [id, tools] of Object.entries(settings.householdTools)) {
    if (!Object.hasOwn(settlement.households, id)) throw new Error(`Unknown household: ${id}`);
    settlement.stocks[id]!.tools = tools;
  }
  for (const household of Object.values(settlement.households)) {
    for (const id of household.adults) settlement.stocks[id] = {};
  }
  if (illnesses.some((e) => !Object.values(settlement.households).some((h) => h.adults.includes(e.agentId)))) {
    throw new Error("Invalid patient");
  }
  validateStocks(settlement.stocks);
  resident("smith", "Кузнец", "smithy", ["smith"], ["craft"]);
  resident("merchant", "Торговец", "market", ["merchant"], ["trade"]);
  resident("healer", "Лекарь", "infirmary", ["healer"], ["medicine"]);
  resident("guard", "Стражник", "outpost", ["guard"], ["combat"], "watch");
  resident("soldier", "Воин", "barracks", ["soldier"], ["combat"], "watch");
  resident("collector", "Сборщик налогов", "townHall", ["tax_collector"], [], "town");
  resident("ruler", "Правитель", "townHall", ["ruler"], ["leadership"], "town");
  resident("woodcutter", "Лесоруб", "forest", ["woodcutter"]);
  resident("miner", "Рудокоп", "mine", ["miner"]);
  resident("storekeeper", "Кладовщик", "warehouse", ["storekeeper"], [], "town");
  connectRelations(world, new Rng(seed + ":relations"));

  const turnOrder = new Rng(seed + ":turns").shuffle(Object.keys(world.agents));
  const calendar = new Rng(seed + ":calendar");
  const schedule: SettlementEvent[] = [];
  for (let tick = calendar.int(0, marketInterval - 1); tick < iterations; tick += marketInterval) {
    schedule.push({ tick, type: "market_day", locationId: "market" });
  }
  for (const tick of threatTicks) if (tick < iterations) schedule.push({ tick, type: "threat", locationId: "outpost" });
  for (const entry of illnesses) if (entry.tick < iterations) schedule.push({ ...entry, type: "illness" });
  for (const entry of medicineRestocks) if (entry.tick < iterations) schedule.push({ ...entry, type: "medicine_restock" });
  schedule.sort((a, b) => a.tick - b.tick);
  const byTick = new Map<number, SettlementEvent[]>();
  for (const event of schedule) {
    if (!byTick.has(event.tick)) byTick.set(event.tick, []);
    byTick.get(event.tick)!.push(event);
  }
  return {
    config: { id: "settlement", seed, iterations, settlement: settings, agentCount: turnOrder.length,
      locationCount: Object.keys(places).length, domainTaskTypes: ["eat", "feed_dependent", "buy", "sell",
        "neighbor", "supply", "forge", "defense", "tax", "transport", "illness"], noveltyDenominator: 10 },
    world,
    initialConditions: structuredClone({ world, turnOrder, schedule }),
    onTick(state) {
      if (state.settlement!.lastHungerTick === state.tick) return [];
      advanceHunger(state, settings);
      const events: WorldEvent[] = [];
      const scheduled = byTick.get(state.tick) ?? [];
      for (const event of scheduled) {
        if (event.type !== "market_day") continue;
        state.settlement!.marketDayTick = state.tick;
        state.settlement!.nextMarketTick = state.tick + marketInterval;
        events.push(makeEvent(state, event.type, "Торговый день", undefined, undefined, undefined, { locationId: event.locationId }));
      }
      return [...events, ...advanceCivic(state, scheduled)];
    },
  };
}
