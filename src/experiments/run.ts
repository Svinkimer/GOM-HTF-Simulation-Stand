import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runBatch } from "./batch.js";

try {
  const { values } = parseArgs({ options: {
    config: { type: "string", default: "experiments/pilot.json" },
    id: { type: "string" },
    out: { type: "string", default: "runs" },
    series: { type: "string", default: "both" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run experiment -- [--config=experiments/pilot.json] [--id=run-01] [--out=runs] [--series=architectures|search|both]");
  } else {
    const config = JSON.parse(readFileSync(values.config, "utf8").replace(/^\uFEFF/, ""));
    const id = values.id ?? new Date().toISOString().replaceAll(":", "-");
    const result = runBatch(config, id, values.out, values.series);
    console.log(`Результаты в ${result.dir}. Записей с учётом прогрева — ${result.rows}, ошибок — ${result.errors}.`);
    if (result.errors) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
