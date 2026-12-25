import { listAiPlugins, normalizePluginId } from "./plugins.js";
import { formatDemo } from "./demo.js";
import { runReplay } from "./quests/replay.js";
import { DEFAULT_SCENARIO, listScenarios } from "./scenario.js";
import { defaultSimulationOptions, runSimulation } from "./simulation.js";
import type { BenchmarkMetrics, SimulationOptions, SimulationProgress } from "./types.js";

interface CliOptions {
  compare: boolean;
  simulation: SimulationOptions;
  json: boolean;
  quiet: boolean;
  verbose: boolean;
}

export function runCli(argv: string[]): number {
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
      printHelp();
      return 0;
    }
    if (argv.includes("--list-ai")) {
      printPluginList();
      return 0;
    }

    if (argv.includes("--demo")) {
      const settlement = argv.includes("--scenario=settlement");
      const { simulation, json } = parseCliArgs([
        "--ai=gom-htf", "--scenario=medicine-storekeeper", ...(settlement ? ["--seed=F07", "--iterations=34"]
          : ["--seed=b", "--iterations=18"]),
        ...argv.filter((arg) => arg !== "--demo"),
      ]);
      if ((!settlement && !simulation.scenario?.startsWith("medicine-")) || simulation.playerDecision) {
        throw new Error("Демонстрация сравнивает помощь и отказ в сценариях settlement и medicine-*.");
      }
      if (settlement) {
        simulation.settlement = { threatTicks: [2], treasury: 1, householdStock: { money: 0, tools: 1 },
          warehouseStock: { weapons: 1, wood: 0, medicine: 1 }, illnesses: [], medicineRestocks: [],
          harvestInterval: 18, householdFood: [0, 0] };
      }
      const replay = runReplay(simulation);
      console.log(json ? JSON.stringify(replay, null, 2) : formatDemo(replay));
      return 0;
    }

    const cliOptions = parseCliArgs(argv);
    const reporter = cliOptions.json || cliOptions.quiet ? undefined : new ConsoleProgressReporter(cliOptions.verbose);
    const hooks = { onProgress: reporter?.update };
    const replay = cliOptions.compare ? runReplay(cliOptions.simulation, "help", hooks) : undefined;
    const result = replay?.main ?? runSimulation(cliOptions.simulation, hooks);
    reporter?.finish();
    if (cliOptions.json) {
      console.log(JSON.stringify(replay ?? result, null, 2));
    } else {
      printHumanResult(result.pluginId, {
        ...cliOptions.simulation, agents: result.config.agentCount, locations: result.config.locationCount,
      }, result.metrics);
      if (replay) {
        const pair = replay.comparison;
        if (replay.settlement) console.log(formatDemo(replay));
        else if (!pair) console.log("No player request");
        else {
          const { taskId, tick } = pair.situation;
          console.log(`Request at tick ${tick} for ${taskId}`);
          console.log(replay.quest ? `Quest: ${replay.quest.id}, deadline ${replay.quest.deadlineTick}, contributing NPCs: ${replay.quest.involvement.count}`
            : `No quest: ${replay.candidate?.reason}`);
          for (const branch of [pair.refusal, pair.trial]) {
            const cost = branch.npcCost + branch.playerCost;
            console.log(`${branch.decision}: ${branch.goals[taskId]}, cost ${cost}, consumed ${branch.consumedItems.join(", ") || "none"}`);
          }
        }
      }
      if (cliOptions.simulation.playerDecision) {
        const intervention = result.settlementIntervention ?? result.intervention;
        console.log("Player intervention:", intervention?.status ?? "no request", intervention?.reason ?? "");
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

export function parseArgs(argv: string[]): SimulationOptions {
  return parseCliArgs(argv).simulation;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options = defaultSimulationOptions();
  let compare = false;
  let json = false;
  let quiet = false;
  let verbose = false;
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, rawValue] = arg.slice(2).split("=", 2);
    const value = rawValue ?? "";
    switch (key) {
      case "player":
        compare = value === "compare";
        if (value === "help" || value === "refuse") options.playerDecision = value;
        else if (compare) delete options.playerDecision;
        else throw new Error("Expected --player=help, --player=refuse or --player=compare");
        break;
      case "scenario":
        options.scenario = value;
        break;
      case "ai":
        options.ai = normalizePluginId(value);
        break;
      case "iterations":
        options.iterations = parsePositiveInteger(value, "iterations");
        break;
      case "agents":
        options.agents = parsePositiveInteger(value, "agents");
        break;
      case "locations":
        options.locations = parsePositiveInteger(value, "locations");
        break;
      case "seed":
        options.seed = value || options.seed;
        break;
      case "json":
        json = true;
        quiet = true;
        break;
      case "quiet":
      case "no-progress":
        quiet = true;
        break;
      case "verbose":
        verbose = true;
        break;
      case "list-ai":
      case "help":
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }
  return { simulation: options, compare, json, quiet, verbose };
}

function printHelp(): void {
  console.log(`Quest AI Lab Stand

Usage:
  npm run demo
  npm run --silent demo -- --scenario=settlement
  npm run --silent demo -- --scenario=medicine-control --json
  npm run simulate -- --ai=goap --iterations=250 --agents=40 --locations=12 --seed=nir-semester-2
  npm run simulate -- --ai=gom-htf --scenario=medicine-control --iterations=18 --seed=a --json
  npm run simulate -- --ai=gom-htf --scenario=medicine-storekeeper --iterations=18 --seed=a --player=help

Options:
  --player=help|refuse|compare  Respond to the first eligible request or compare the sampled outcomes
  --ai=NAME                  ${listAiPlugins().filter((plugin) => plugin.implemented).map((plugin) => plugin.id).join(" | ")}
  --scenario=NAME            ${listScenarios().join(" | ")} (default: ${DEFAULT_SCENARIO})
  --iterations=N             Simulation ticks
  --agents=N                 Number of NPC agents
  --locations=N              Number of world graph locations
  --seed=TEXT                Deterministic scenario seed
  --json                     Print full JSON result
  --quiet, --no-progress     Disable live progress output
  --verbose                  Print each selected action on a separate line
  --list-ai                  List registered AI plugins

Direct scripting (--ai=scripted) follows assignments in order. For medicine deliveries it
walks to the dose, collects it, walks to the destination and delivers it.
A blocked step waits for the required conditions. The planner sees only the
current world. This comparison covers NPC actions, not authored quest systems.
`);
}

function printPluginList(): void {
  for (const plugin of listAiPlugins()) {
    const state = plugin.implemented ? "implemented" : "placeholder";
    console.log(`${plugin.id.padEnd(8)} ${plugin.architecture.padEnd(7)} ${state} - ${plugin.description}`);
  }
}

function printHumanResult(pluginId: string, options: SimulationOptions, metrics: BenchmarkMetrics): void {
  console.log(`Quest AI Lab Stand`);
  console.log(`AI plugin: ${pluginId}`);
  if (options.scenario) console.log(`Scenario: ${options.scenario}`);
  console.log(`Iterations: ${options.iterations}, agents: ${options.agents}, locations: ${options.locations}, seed: ${options.seed}`);
  console.log("");
  console.log("Benchmark metrics:");
  printMetric("Plans analyzed", metrics.plansAnalyzed);
  printMetric("Average plan length / goal distance", metrics.averagePlanLength);
  printMetric("Average absolute task diversity", metrics.averageAbsoluteTaskDiversity);
  printMetric("Average relative task diversity", metrics.averageRelativeTaskDiversity);
  printMetric("Average involved agents", metrics.averageInvolvedAgents);
  printMetric("Average novelty", metrics.averageNovelty);
  printMetric("Average quest distance", metrics.averageQuestDistance);
  printMetric("Average reaction, ms", metrics.averageReactionMs);
  printMetric("P95 reaction, ms", metrics.p95ReactionMs);
  printMetric("Semantic questionable ratio", metrics.semanticQuestionableRatio);
  printMetric("Conflict resolution ratio", metrics.conflictResolutionRatio);
  printMetric("Completed task ratio", metrics.completedTaskRatio);
  printMetric("World events", metrics.worldEvents);
}

function printMetric(name: string, value: number): void {
  const printable = Number.isInteger(value) ? String(value) : value.toFixed(4);
  console.log(`  ${name}: ${printable}`);
}

function parsePositiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--${label} must be a non-negative integer.`);
  }
  return parsed;
}

class ConsoleProgressReporter {
  private readonly isTty = Boolean(process.stderr.isTTY);
  private readonly startedAt = Date.now();
  private readonly verbose: boolean;
  private lastRenderMs = 0;
  private lastLine = "";
  private fallbackEveryTicks = 1;

  constructor(verbose: boolean) {
    this.verbose = verbose;
    this.update = this.update.bind(this);
  }

  update(progress: SimulationProgress): void {
    if (progress.phase === "start") {
      this.fallbackEveryTicks = Math.max(1, Math.floor(Math.max(1, progress.totalTicks) / 20));
      this.render(progress, true);
      return;
    }

    if (this.verbose && progress.phase === "action" && progress.action) {
      this.writeVerboseAction(progress);
      return;
    }
    if (!this.isTty && progress.phase === "action") {
      return;
    }

    const now = Date.now();
    const shouldRender =
      progress.phase === "done" ||
      progress.phase === "tick" ||
      now - this.lastRenderMs >= 80 ||
      progress.tick === progress.totalTicks - 1;

    if (!shouldRender) return;
    if (!this.isTty && progress.phase === "tick" && progress.tick % this.fallbackEveryTicks !== 0) return;
    this.render(progress, false);
  }

  finish(): void {
    if (this.isTty && this.lastLine) {
      process.stderr.write("\n");
    }
  }

  private render(progress: SimulationProgress, force: boolean): void {
    const line = this.formatLine(progress);
    if (!force && line === this.lastLine) return;
    if (this.isTty) {
      process.stderr.write(`\x1b[2K\r${line}`);
    } else {
      process.stderr.write(`${line}\n`);
    }
    this.lastLine = line;
    this.lastRenderMs = Date.now();
  }

  private formatLine(progress: SimulationProgress): string {
    const completedTicks = progress.phase === "done" ? progress.totalTicks : Math.min(progress.tick + 1, progress.totalTicks);
    const ratio = progress.totalTicks === 0 ? 1 : completedTicks / progress.totalTicks;
    const percent = Math.floor(ratio * 100);
    const width = this.isTty ? Math.max(16, Math.min(34, Math.floor((process.stderr.columns ?? 100) / 4))) : 24;
    const filled = Math.round(width * ratio);
    const bar = `${"#".repeat(filled)}${"-".repeat(width - filled)}`;
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const actionText = progress.action ? `${progress.action.agentId}:${progress.action.actionType}:${progress.action.taskType}` : undefined;
    const eventText = progress.lastEvent ? `${progress.lastEvent.type}${progress.lastEvent.taskId ? `:${progress.lastEvent.taskId}` : ""}` : undefined;
    const tail = truncate(actionText ?? eventText ?? "initializing", this.isTty ? 52 : 80);
    return `[${bar}] ${String(percent).padStart(3)}% tick ${String(completedTicks).padStart(String(progress.totalTicks).length)}/${progress.totalTicks} actions=${progress.actionsApplied} plans=${progress.plansBuilt} events=${progress.worldEvents} elapsed=${elapsed} ${tail}`;
  }

  private writeVerboseAction(progress: SimulationProgress): void {
    if (this.isTty && this.lastLine) {
      process.stderr.write("\n");
      this.lastLine = "";
    }
    const action = progress.action!;
    const event = progress.lastEvent ? ` -> ${progress.lastEvent.type}` : "";
    process.stderr.write(
      `tick=${progress.tick} agent=${action.agentId} action=${action.actionType} taskType=${action.taskType} name="${action.name}"${event}\n`,
    );
  }
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}
