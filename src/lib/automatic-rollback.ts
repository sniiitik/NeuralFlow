import { ApiError } from "./api-errors";
import { finishDeployment } from "./deployments";
import { alertThresholds } from "./metrics";
import { getPrisma } from "./prisma";

export const rollbackPolicy = {
  windowMs: 5 * 60_000,
  minRequests: alertThresholds.minRequests,
  maxErrorPercent: 100 - alertThresholds.successPercent,
  p95Ms: alertThresholds.p95Ms,
};

type CandidateSample = {
  deploymentId: string;
  routeRevision: number;
  attempts: bigint;
  failures: bigint;
  p95Ms: number | null;
};

/** Evaluate actual candidate attempts, including failures hidden by fallback.
 * Metrics are scoped to a deployment/version/slot so previous rollouts and
 * unrelated stable/shadow traffic cannot trip a new canary's rollback policy.
 */
export async function rollbackBreachedCanaries(now = new Date()) {
  const since = new Date(now.getTime() - rollbackPolicy.windowMs);
  const samples = await getPrisma().$queryRaw<CandidateSample[]>`
    SELECT d.id AS "deploymentId", r.revision AS "routeRevision",
      COUNT(*)::bigint AS attempts,
      COUNT(*) FILTER (WHERE i.status = 'failed')::bigint AS failures,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY COALESCE(i."gatewayMs", i."inferenceMs"))
        FILTER (WHERE i.status = 'success') AS "p95Ms"
    FROM "ServingRoute" r
    JOIN "RegistryDeployment" d ON d.id = r."candidateDeploymentId" AND d."familyId" = r."familyId"
    JOIN "InferenceRequest" i ON i."deploymentId" = d.id
      AND i."familyId" = d."familyId" AND i."versionId" = r."candidateVersionId"
      AND i.slot = r."candidateSlot" AND i.role = 'candidate'
    WHERE d.strategy = 'canary' AND d.status = 'running' AND d."lifecycleState" = 'active'
      AND d."targetVersionId" = r."candidateVersionId" AND r."trafficPercent" > 0
      AND i.status IN ('success', 'failed') AND i."createdAt" >= ${since} AND i."createdAt" <= ${now}
    GROUP BY d.id, r.revision
    HAVING COUNT(*) >= ${rollbackPolicy.minRequests}`;
  const results = [];
  for (const sample of samples) {
    const attempts = Number(sample.attempts), failures = Number(sample.failures);
    const errorPercent = failures / attempts * 100;
    const reason = errorPercent > rollbackPolicy.maxErrorPercent ? "error_rate"
      : sample.p95Ms !== null && sample.p95Ms > rollbackPolicy.p95Ms ? "latency_p95" : null;
    if (!reason) continue;
    const breach = { reason, attempts, failures, errorPercent, p95Ms: sample.p95Ms,
      sampledAt: now.toISOString(), policy: rollbackPolicy };
    try {
      await finishDeployment(sample.deploymentId, "rollback", {
        expectedRouteRevision: sample.routeRevision, ...breach,
      });
      results.push({ deploymentId: sample.deploymentId, outcome: "rolled_back", ...breach });
    } catch (error) {
      // A promotion, traffic change or another worker may win the family lock.
      // Never turn a stale sample into a post-promotion/manual rollback.
      if (error instanceof ApiError && error.status === 409) {
        results.push({ deploymentId: sample.deploymentId, outcome: "stale", ...breach });
      } else {
        // Keep evaluating other families; a failed stable readiness check leaves
        // this rollout intact and a later poll retries it.
        console.error(JSON.stringify({ event: "automatic_rollback_failed", deploymentId: sample.deploymentId,
          error: error instanceof Error ? error.message : String(error) }));
        results.push({ deploymentId: sample.deploymentId, outcome: "failed", ...breach });
      }
    }
  }
  return results;
}
