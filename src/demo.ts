import type { ReplayBranch, runReplay, SettlementBranch, SettlementReport } from "./quests/replay.js";
import type { WorldEvent } from "./types.js";
import { civicSteps, type CivicStep } from "./settlement/civic.js";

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

function settlementDemo(main: ReturnType<typeof runReplay>["main"], report: SettlementReport): string {
  const { config, world } = main;
  const lines = ["Поселение", `${main.pluginId} · seed ${config.seed} · тактов ${config.iterations}`,
    `Препятствий: ${report.totalObstacles}. Проверено: ${report.checks.length}. Квестов: ${report.quests.length}.`];
  const reasons: Record<string, string> = {
    help_changed_outcome: "Помощь изменила исход", independent_success: "Жители справились самостоятельно",
    both_failed: "Цель не достигнута в обеих ветвях", unverified_assistance: "Вклад игрока не подтверждён",
    no_available_aid: "Нет доступного способа помочь", resolved_before_decision: "Устранено до решения",
    incomplete_observation: "Недостаточно тактов для проверки", no_decision_window: "Срок истёк до решения",
    not_sampled: "Вне выборки",
  };
  if (report.firstObstacle) {
    const first = report.firstObstacle;
    lines.push(`Первое препятствие: ${first.taskId}. ${reasons[first.reason]}.`);
  }
  const actions: Record<string, string> = {
    player_request_accepted: "Игрок принимает просьбу", player_buy: "Игрок оплачивает покупку",
    player_authorized: "Получено разрешение на выдачу", player_issue: "Игрок получает запас",
    player_deliver: "Игрок передаёт ресурс", player_takeover: "Игрок берёт доставку на себя",
    task_completed: "Задача выполнена", recovered: "Житель выздоровел", task_expired: "Срок истёк",
    meal_deadline_missed: "Пропущен срок питания", order_refused: "Исполнитель отказался",
    agent_moved: "Игрок переходит в другую локацию", threat: "Угроза заставе",
  };
  const describe = (event: WorldEvent) => {
    const step = String(event.payload.step ?? event.type);
    const label = actions[step] ?? civicSteps[step as CivicStep] ?? event.message;
    const actor = event.agentId && world.agents[event.agentId]?.name;
    const details = Array.isArray(event.payload.changes) ? event.payload.changes
      .map((c) => `${c.ownerId}/${c.resource}: ${c.before} → ${c.after}`).join(", ") : "";
    lines.push(`${reference(event)} ${actor ? actor + ": " : ""}${label}${details ? " · " + details : ""}`);
  };
  for (const check of report.checks) {
    const { obstacle: o, refusal, trial } = check;
    lines.push("", `${o.taskId} · решение на такте ${o.decisionTick} · срок ${o.deadlineTick}`);
    for (const event of world.events.slice(0, check.sharedEventCount)) {
      if (event.id === o.id) {
        const cause = o.initialDeficit ? "Стартовый дефицит" : o.condition;
        lines.push(`${reference(event)} ${cause}: ${o.ownerId}/${o.resource}, нужно ${o.quantity}, доступно ${o.available}.`);
      } else if (o.eventIds.includes(event.id) || event.taskId === o.taskId &&
          (event.type === "threat" || event.payload.step === "report")) describe(event);
    }
    const ending = (branch: SettlementBranch) => branch.completed
      ? `выполнено на такте ${branch.completedAtTick}` : `не выполнено к такту ${o.deadlineTick}`;
    lines.push("Отказ:");
    for (const event of refusal.events) {
      if (event.taskId === o.taskId && (event.id === refusal.completionEventId ||
          ["task_expired", "meal_deadline_missed", "order_refused"].includes(event.type))) describe(event);
    }
    lines.push(ending(refusal), "Помощь:");
    for (const event of trial.events) {
      if (trial.eventIds.includes(event.id) || event.id === trial.completionEventId ||
          (event.taskId === o.taskId && event.payload.step && event.agentId !== "player")) describe(event);
    }
    lines.push(ending(trial), reasons[check.reason] + ".");
  }
  return lines.join("\n");
}

export function formatDemo({ main, comparison, quest, settlement }: ReturnType<typeof runReplay>): string {
  if (settlement) return settlementDemo(main, settlement);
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
