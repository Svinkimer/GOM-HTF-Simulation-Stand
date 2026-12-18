import type { ReplayBranch, runReplay } from "./quests/replay.js";
import type { WorldEvent } from "./types.js";

const roles: Record<string, string> = {
  Watchman: "Стражник", Healer: "Лекарь", Storekeeper: "Кладовщик", Player: "Игрок",
};
const destinations: Record<string, string> = { "guild-delivery": "в лазарет", "watch-delivery": "на пост стражи" };
function goalFor(id: string) {
  return id === "family-care" ? "позаботиться о больном родственнике" : `доставить лекарство ${destinations[id]}`;
}
const places: Record<string, string> = { "loc-0": "в аптеке", "loc-3": "на складе" };

function reference(event: WorldEvent): string {
  return `[такт ${event.tick} · ${event.branchId}/${event.id}]`;
}

export function formatDemo({ main, comparison, quest }: ReturnType<typeof runReplay>): string {
  const { world, config, diagnostics } = main;
  const role = (id: string) => id === "player" ? "Игрок" : roles[world.agents[id]?.name ?? ""] ?? id;
  const lines = [
    "Последняя доза",
    `${main.pluginId} · ${config.id} · seed ${config.seed} · тактов ${config.iterations}`, "",
  ];
  const plans = new Map(diagnostics.plans.map((plan) => [plan.id, plan]));
  const log = (event: WorldEvent, text: string) => lines.push(`${reference(event)} ${text}`);
  const history = quest && comparison ? world.events.slice(0, comparison.sharedEventCount) : world.events;
  for (const event of history) {
    const { type, agentId, taskId, payload } = event;
    const actor = agentId && role(agentId);
    const goal = taskId && goalFor(taskId);
    if (type === "guild_order_accepted") {
      log(event, `${actor} принимает поручение гильдии — ${goal}.`);
    } else if (type === "conflict_detected" && Array.isArray(payload.taskIds) && payload.taskIds.length > 1) {
      log(event, "Лекарю и стражнику нужна одна и та же доза.");
    } else if (type === "plan_built" && event.planId && goal) {
      const plan = plans.get(event.planId);
      if (!plan || plan.actions.every((a) => a.actionType === "wait")) continue;
      const method = plan.planning?.methods.find((m) => m.taskId === taskId && m.feasible);
      const pickup = places[String(payload.locationId)];
      if (pickup && taskId) {
        const choice = method?.name === "deliver_medicine" ? "выбирает прямую доставку —" : "планирует";
        log(event, `${actor} ${choice} взять дозу ${pickup} и отнести её ${destinations[taskId]}.`);
      } else {
        log(event, `${actor} планирует ${goal}.`);
      }
    } else if (type === "item_collected") {
      log(event, `${actor} забирает дозу.`);
    } else if (type === "resource_shifted") {
      log(event, `Место выдачи изменилось. Теперь доза ${places[String(payload.to)] ?? payload.to}.`);
    } else if (type === "task_blocked") {
      log(event, `${actor} не может ${goal}. Доза недоступна.`);
    } else if (type === "task_completed" && goal) {
      log(event, `${actor} выполняет задачу «${goal}».`);
    }
  }

  if (!comparison) {
    lines.push("", "Квеста нет. За время наблюдения запрос о помощи не возник.");
    return lines.join("\n");
  }
  const { situation, refusal, trial } = comparison;
  const { taskId, agentId } = situation;
  const goal = goalFor(taskId);
  if (quest) {
    const obstacle = history.find((e) => e.id === situation.eventIds.at(-1))!;
    const pickup = quest.assistance.pickup === "handover" ? "получить запасную дозу у кладовщика" : "забрать запасную дозу со склада";
    lines.push("");
    log(obstacle, `Задание игроку — ${pickup} и ${goal} до конца такта ${quest.deadlineTick}.`);
    for (const event of trial.events) {
      if (!quest.assistance.eventIds.includes(event.id)) continue;
      if (event.type === "player_request_accepted") log(event, "Игрок принимает задание.");
      if (event.type === "item_transferred") log(event, "Кладовщик передаёт резервную дозу игроку.");
      if (event.type === "item_collected") log(event, "Игрок забирает резервную дозу со склада.");
    }
  } else {
    lines.push("", comparison.targetChanged ? "Квест не подтверждён." : "Квеста нет. Исход задачи одинаков в обеих ветвях.");
    if (trial.reason === "no_spare_dose") lines.push("Свободной резервной дозы нет.");
  }

  function ending(branch: ReplayBranch): string {
    const event = branch.events.find((e) => e.taskId === taskId &&
      (e.type === "task_completed" || e.type === "task_expired"));
    if (!event) return `к концу такта ${branch.endTick} задача ещё не завершена`;
    const result = event.type === "task_expired" ? "срок истёк" : `${role(event.agentId!)} доставляет лекарство`;
    return `${reference(event)} ${result}`;
  }
  lines.push("", `${role(agentId)} — ${goal}`, `Отказ   ${ending(refusal)}`, `Помощь  ${ending(trial)}`);
  if (quest) {
    const names = quest.involvement.contributors.map(({ agentId }) => role(agentId).toLowerCase());
    lines.push(`Подтверждённый вклад NPC (${names.length}) — ${names.join(", ")}.`);
  }
  return lines.join("\n");
}
