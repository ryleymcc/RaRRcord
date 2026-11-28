import { readFile, mkdir, writeFile } from "node:fs/promises";
const directory = process.argv[2] ?? "test-results";
async function json(name) {
  try {
    return JSON.parse(await readFile(directory + "/" + name, "utf8"));
  } catch {
    return undefined;
  }
}
const browser = await json("browser.json");
const benchmark = await json("benchmark/benchmark.json");
await mkdir(directory + "/summary", { recursive: true });
await writeFile(
  directory + "/summary/report.json",
  JSON.stringify({
    browser: browser?.stats
      ? {
          passed: browser.stats.expected + browser.stats.flaky,
          failed: browser.stats.unexpected,
          skipped: browser.stats.skipped,
        }
      : null,
    benchmark:
      benchmark?.reports?.slice(0, 2).map((result) => ({
        transport: result.transport,
        clients: result.clients,
        p95: result.deliveryMs.p95,
        lost: result.lost,
        duplicates: result.duplicates,
      })) ?? [],
  }),
);
