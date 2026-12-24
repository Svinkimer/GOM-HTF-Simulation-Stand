import { applyStock, availableStock, prepareStock } from "./stock.js";
import type { AgentId, SimAction, StockMovement, StockOperation, TaskId, WorldSnapshot, WorldState } from "../types.js";

const recipes = {
  chop_wood: { name: "Нарубить древесину", role: "woodcutter", place: "forest", output: "wood", quantity: 1 },
  mine_iron: { name: "Добыть железо", role: "miner", place: "mine", output: "iron", quantity: 1 },
  forge_tool: { name: "Изготовить инструмент", role: "smith", place: "smithy", output: "tools", quantity: 1 },
  forge_weapon: { name: "Выковать оружие", role: "smith", place: "smithy", output: "weapons", quantity: 1 },
  harvest: { name: "Собрать урожай", role: "farmer", place: "field", output: "grain", quantity: 1 },
  cook: { name: "Приготовить еду", role: "parent", place: "home", output: "food", quantity: 2 },
} as const;

export type Recipe = keyof typeof recipes;

export function productionAction(world: WorldSnapshot, agentId: AgentId, recipe: Recipe, taskId?: TaskId): SimAction {
  return {
    id: `${recipe}-${agentId}-${world.tick}${taskId ? "-" + taskId : ""}`, agentId, name: recipes[recipe].name,
    actionType: "work", taskType: recipe, taskId, targetAgentIds: [], semanticTags: ["production"],
    cost: 1, narrativeRisk: 0, expectedLiterals: [], preconditions: [], effects: [{ kind: "production", recipe }],
  };
}

// Resolve inputs at execution time: another adult can use the last tool before this turn.
function batch(world: WorldSnapshot, actor: AgentId, recipe: Recipe) {
  const state = world.settlement;
  const agent = world.agents[actor];
  if (!state || !agent || !Object.hasOwn(recipes, recipe)) return "unknown_recipe";
  if (agent.occupation) return "occupied";
  const rule = recipes[recipe];
  if (!agent.roles.some((role) => role.id === rule.role)) return "wrong_role";
  const movements: StockMovement[] = [];
  let owner = actor;
  let quantity: number = rule.quantity;
  let harvest: { toolUsesLeft: number; nextHarvestTick: number } | undefined;
  let location: string = rule.place;
  if (recipe === "harvest" || recipe === "cook") {
    const family = Object.entries(state.households).find(([, members]) => members.adults.includes(actor));
    if (!family) return "unknown_household";
    owner = family[0];
    if (recipe === "cook") {
      location = family[1].home;
      movements.push({ kind: "consume", from: owner, resource: "grain", quantity: 1 });
    } else {
      if (world.tick < state.nextHarvestTick[owner]!) return "harvest_not_ready";
      const nextHarvestTick = world.tick + state.farming.harvestInterval;
      if (!Number.isSafeInteger(nextHarvestTick)) return "harvest_tick_overflow";
      // Only unused tools are in tradable stock. The active tool belongs to the whole family.
      let remaining = state.toolUsesLeft[owner] ?? 0;
      if (!remaining && availableStock(world, owner, "tools") > 0) {
        movements.push({ kind: "consume", from: owner, resource: "tools", quantity: 1 });
        remaining = state.farming.toolDurability;
      }
      quantity = remaining ? state.farming.harvestYield : state.farming.manualYield;
      harvest = { toolUsesLeft: Math.max(0, remaining - 1), nextHarvestTick };
    }
  } else if (rule.role === "smith") {
    owner = "smithy";
    movements.push({ kind: "consume", from: owner, resource: "iron", quantity: 1 },
      { kind: "consume", from: owner, resource: "wood", quantity: 1 });
  }
  if (agent.locationId !== location) return "wrong_location";
  movements.push({ kind: "produce", to: owner, resource: rule.output, quantity });
  const operation: StockOperation = { kind: "stockOperation", operationId: `production-${actor}-${world.tick}`, movements };
  return { operation, owner, harvest };
}

export function productionError(world: WorldSnapshot, actor: AgentId, recipe: Recipe): string | undefined {
  const result = batch(world, actor, recipe);
  if (typeof result === "string") return result;
  const changes = prepareStock(world, actor, result.operation);
  if (typeof changes === "string") return changes;
}

export function applyProduction(world: WorldState, actor: AgentId, recipe: Recipe, actionId?: string, taskId?: string) {
  const result = batch(world, actor, recipe);
  if (typeof result === "string") return null;
  const event = applyStock(world, actor, result.operation, actionId, taskId);
  if (!event) return null;
  event.payload.recipe = recipe;
  if (result.harvest) {
    const state = world.settlement!;
    state.toolUsesLeft[result.owner] = result.harvest.toolUsesLeft;
    state.nextHarvestTick[result.owner] = result.harvest.nextHarvestTick;
    event.payload.toolUsesLeft = result.harvest.toolUsesLeft;
    event.payload.nextHarvestTick = result.harvest.nextHarvestTick;
  }
  return event;
}
