import "dotenv/config";
import { setTimeout as delay } from "node:timers/promises";
import { generateSnapshot } from "../src/lib/metrics";
import { getPrisma } from "../src/lib/prisma";
import { rollbackBreachedCanaries } from "../src/lib/automatic-rollback";

const configuredPollMs = Number(process.env.MONITOR_ROLLBACK_POLL_MS ?? 1000);
const pollMs = Number.isInteger(configuredPollMs) && configuredPollMs >= 100 && configuredPollMs <= 30_000
  ? configuredPollMs : 1000;

let stopped = false;
const shutdown = new AbortController();
async function run() {
  let nextSnapshotAt = 0;
  while (!stopped) {
    const started = performance.now();
    try {
      const decisions = await rollbackBreachedCanaries();
      for (const decision of decisions) console.log(JSON.stringify({ event: "automatic_rollback", ...decision }));
    } catch (error) { console.error("Automatic rollback evaluation failed", error); }
    try {
      if (Date.now() >= nextSnapshotAt) {
        const snapshot = await generateSnapshot();
        nextSnapshotAt = Date.now() + 30_000;
        console.log(JSON.stringify({ event: "monitor_sample", at: snapshot.generatedAt,
          requests: snapshot.requestCount, alerts: snapshot.alerts.length,
          runtimes: snapshot.runtimeHealth.map((item) => ({ slot: item.slot, healthy: item.healthy })) }));
      }
    } catch (error) {
      console.error("Monitoring worker sample failed", error);
    }
    try { await delay(Math.max(1, pollMs - (performance.now() - started)), undefined, { signal: shutdown.signal }); }
    catch { /* shutdown interrupts the polling interval */ }
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => { stopped = true; shutdown.abort(); });
}
try { await run(); } finally { await getPrisma().$disconnect(); }
