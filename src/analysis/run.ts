import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readArchive } from "./archive.js";
import { readStudy } from "./study.js";
import { questTables, searchTable } from "./tables.js";

function csv(path: string, rows: Record<string, unknown>[], emptyColumns: string[] = []) {
  const columns = rows.length ? Object.keys(rows[0]!) : emptyColumns;
  if (!columns.length) return;
  const cell = (value: unknown) => {
    const text = String(value ?? "");
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  const lines = rows.map((row) => columns.map((key) => cell(row[key])).join(","));
  writeFileSync(path, [columns.join(","), ...lines, ""].join("\n"));
}

function analyze(run: string, out = join(run, "results")) {
  const load = existsSync(join(run, "study.json")) ? readStudy : readArchive;
  const { config, series, episodes, pairs, failedEpisodes, failedPairs, searchModes } = load(run);
  const scopes = ["all", ...config.scenarios];
  const byScope = (scope: string) => (scenario: string) => scope === "all" || scope === scenario;
  mkdirSync(out, { recursive: true });
  if (series !== "search") {
    const tables = scopes.map((scope) => questTables(scope,
      episodes.filter((r) => byScope(scope)(r.scenario)), config.architectures));
    csv(join(out, "quests.csv"), tables.flatMap((t) => t.quests));
    csv(join(out, "comparisons.csv"), tables.flatMap((t) => t.comparisons));
    csv(join(out, "novelty.csv"), tables.flatMap((t) => t.novelty),
      ["scenario", "ai", "condition", "seed", "questInEpisode", "position", "isFirst", "novelty", "inCommonSample"]);
  }
  if (series !== "architectures") {
    const search = scopes.flatMap((scope) => searchTable(scope, pairs.filter((p) => byScope(scope)(p.scenario)),
      failedEpisodes.filter(byScope(scope)).length, failedPairs.filter(byScope(scope)).length, searchModes));
    csv(join(out, "search.csv"), search);
  }
  console.log(`Таблицы сохранены в ${out}. Эпизодов архитектур — ${episodes.length}, пар запросов — ${pairs.length}.`);
}

try {
  const { values } = parseArgs({ options: {
    run: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help || !values.run) {
    console.log("npm run analyze -- --run=runs/<id> [--out=results]");
    if (!values.help) process.exitCode = 1;
  } else analyze(values.run, values.out);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
