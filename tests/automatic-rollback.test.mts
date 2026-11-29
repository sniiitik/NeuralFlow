import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

if (!process.env.TEST_DATABASE_URL || !new URL(process.env.TEST_DATABASE_URL).pathname.endsWith("_test")) {
  throw new Error("Use an isolated *_test database with applied migrations and real runtimes.");
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { getPrisma } = await import("../src/lib/prisma");
const { createModel } = await import("../src/lib/registry");
const { validateArtifact } = await import("../src/lib/artifact-storage");
const { createDeployment, finishDeployment, updateDeploymentTraffic } = await import("../src/lib/deployments");
const { rollbackBreachedCanaries, rollbackPolicy } = await import("../src/lib/automatic-rollback");
const prisma = getPrisma();

test("automatic rollback policy and transactional safety with real PostgreSQL/runtimes", async (t) => {
  const models = [];
  for (const version of ["v1", "v2"]) {
    const bytes = await readFile(`inference/examples/iris-${version}.json`);
    models.push(await createModel({ name: `rollback-regression-${process.pid}`, version, framework: "sklearn",
      owner: "regression", description: "Regression fixtures, not measured inference traffic", runtime: "cpu-small", replicas: 1, status: "shadow" },
    await validateArtifact(new File([bytes], `${version}.json`))));
  }
  const [stable, candidate] = models;
  const deploy = (strategy: "canary" | "shadow" = "canary") => createDeployment({ modelId: stable.id,
    fromVersion: "v1", toVersion: "v2", strategy, trafficPercent: 10 });
  const add = async (id: string, count: number, status: "success" | "failed", ms: number,
    role: "stable" | "candidate" | "shadow" = "candidate", createdAt = new Date()) => {
    await prisma.inferenceRequest.createMany({ data: Array.from({ length: count }, () => ({
      requestId: randomUUID(), deploymentId: id, familyId: stable.familyId,
      versionId: role === "stable" ? stable.id : candidate.id, slot: role === "stable" ? "blue" as const : "green" as const,
      role, status, gatewayMs: ms, inferenceMs: ms, createdAt,
    })) });
  };
  const breach = { reason: "error_rate", attempts: 20, failures: 20, errorPercent: 100, p95Ms: null,
    sampledAt: new Date().toISOString(), policy: rollbackPolicy };
  let oldId = "";
  try {
    await t.test("minimum candidate sample; fallback failures count; concurrent workers create one rollback", async () => {
      const d = await deploy(); oldId = d.id;
      await add(d.id, 40, "failed", 500, "stable");
      await add(d.id, 40, "failed", 500, "shadow");
      await add(d.id, 19, "failed", 5);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
      await add(d.id, 1, "failed", 5);
      await Promise.all([rollbackBreachedCanaries(), rollbackBreachedCanaries()]);
      const events = await prisma.deploymentEvent.findMany({ where: { deploymentId: d.id, action: "rollback" } });
      assert.equal(events.length, 1);
      const details = events[0].details as { trigger: string; breach: { failures: number; reason: string } };
      assert.equal(details.trigger, "automatic");
      assert.equal(details.breach.reason, "error_rate");
      assert.equal(details.breach.failures, 20);
      const route = await prisma.servingRoute.findUniqueOrThrow({ where: { familyId: stable.familyId } });
      assert.equal(route.candidateDeploymentId, null);
      assert.equal(route.activeVersionId, stable.id);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
    });
    await t.test("previous rollout, expired samples, stable and shadow failures do not poison a healthy canary", async () => {
      const d = await deploy();
      await add(oldId, 40, "failed", 500);
      await add(d.id, 40, "failed", 500, "stable");
      await add(d.id, 40, "failed", 500, "shadow");
      await add(d.id, 40, "failed", 500, "candidate", new Date(Date.now() - rollbackPolicy.windowMs - 1000));
      await add(d.id, 20, "success", 10);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
      await add(d.id, 20, "success", 500);
      const decisions = await rollbackBreachedCanaries();
      assert.equal(decisions[0].reason, "latency_p95");
      assert.equal(decisions[0].outcome, "rolled_back");
      assert.equal(decisions[0].failures, 0);
    });
    await t.test("stale samples cannot undo traffic changes or promotions", async () => {
      const d = await deploy();
      const before = await prisma.servingRoute.findUniqueOrThrow({ where: { familyId: stable.familyId } });
      await updateDeploymentTraffic(d.id, 20);
      await assert.rejects(finishDeployment(d.id, "rollback", { expectedRouteRevision: before.revision, ...breach }),
        (e: { code: string }) => e.code === "stale_rollback_sample");
      const active = await prisma.servingRoute.findUniqueOrThrow({ where: { familyId: stable.familyId } });
      await finishDeployment(d.id, "promote");
      await assert.rejects(finishDeployment(d.id, "rollback", { expectedRouteRevision: active.revision, ...breach }),
        (e: { code: string }) => e.code === "stale_rollback_sample");
      assert.equal((await prisma.servingRoute.findUniqueOrThrow({ where: { familyId: stable.familyId } })).activeVersionId, candidate.id);
      await finishDeployment(d.id, "rollback");
    });
    await t.test("exact error-rate boundary is tolerated; paused canaries are not rolled back", async () => {
      const d = await deploy();
      await add(d.id, 99, "success", 10);
      await add(d.id, 1, "failed", 10);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
      await updateDeploymentTraffic(d.id, 0);
      await add(d.id, 20, "failed", 10);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
      await updateDeploymentTraffic(d.id, 10);
      assert.equal((await rollbackBreachedCanaries())[0].outcome, "rolled_back");
    });
    await t.test("failed stable readiness preserves route; next poll retries; shadow is excluded", async () => {
      const d = await deploy();
      await add(d.id, 20, "failed", 10);
      const previous = process.env.INFERENCE_RUNTIME_URL;
      try {
        process.env.INFERENCE_RUNTIME_URL = "http://127.0.0.1:1";
        assert.equal((await rollbackBreachedCanaries())[0].outcome, "failed");
        assert.equal((await prisma.servingRoute.findUniqueOrThrow({ where: { familyId: stable.familyId } })).candidateDeploymentId, d.id);
      } finally { process.env.INFERENCE_RUNTIME_URL = previous; }
      assert.equal((await rollbackBreachedCanaries())[0].outcome, "rolled_back");
      const shadow = await deploy("shadow");
      await add(shadow.id, 20, "failed", 500);
      assert.deepEqual(await rollbackBreachedCanaries(), []);
      await finishDeployment(shadow.id, "rollback");
    });
  } finally {
    const route = await prisma.servingRoute.findUnique({ where: { familyId: stable.familyId } });
    if (route?.candidateDeploymentId) await finishDeployment(route.candidateDeploymentId, "rollback");
    await prisma.$disconnect();
  }
});
