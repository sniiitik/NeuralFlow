// Independently reconcile the reported measurements against per-item evidence.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const directory = process.argv[2];
if (!directory) throw new Error('Pass an evaluation run directory');
const json = async name => JSON.parse(await readFile(path.join(directory, name), 'utf8'));
const rows = (await readFile(path.join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
const summary = await json('summary.json');
const deploymentEvents = await json('deployment-events.json');
const load = rows.filter(r => r.label === 'load');
assert.equal(load.length, 1000);
assert.equal(new Set(rows.map(r => r.requestId)).size, rows.length, 'request IDs must be unique');
assert.equal(summary.load.n, load.length);
assert.equal(summary.load.failed, load.filter(r => r.failed).length);
for (const version of ['v1', 'v2']) {
  const observed = load.filter(r => !r.failed && r.body.modelVersion === version);
  assert.equal(summary.load.versions[version].count, observed.length);
  assert.equal(summary.load.versions[version].percentOfAll, observed.length / load.length * 100);
}
const nearestRank = (items, p) => [...items].sort((a, b) => a - b)[Math.ceil(items.length * p) - 1];
assert.equal(summary.load.p50Ms, nearestRank(load.map(r => r.latencyMs), .5));
assert.equal(summary.load.p95Ms, nearestRank(load.map(r => r.latencyMs), .95));
for (const mode of ['error', 'latency']) {
  assert.equal(summary.faults[mode].trials.length, 5);
  for (const trial of summary.faults[mode].trials) {
    const label = `${mode}-${trial.trial - 1}`;
    const requests = rows.filter(r => r.label === label);
    const telemetry = await json(`${label}-telemetry.json`);
    const responses = await json(`${label}-runtime-responses.json`);
    assert.equal(trial.requestCount, requests.length);
    assert.ok(trial.firstBadResponseUnixMs !== null, `${label} must have actual fault responses`);
    const bad = responses.filter(r => mode === 'error' ? r.status >= 500 : r.duration_ms >= 500);
    assert.equal(trial.badRuntimeResponses, bad.length);
    assert.equal(trial.firstBadResponseUnixMs, Math.min(...bad.map(r => r.completed_unix_ms)));
    assert.equal(trial.failedCandidateAttempts, telemetry.filter(r => r.role === 'candidate' && r.status === 'failed').length);
    assert.equal(trial.fallbackResponses, requests.filter(r => r.body?.fallbackFromCandidate).length);
    if (trial.automaticRollbackCompleted) {
      const event = deploymentEvents.filter(e => e.deploymentId === trial.deploymentId && e.action === 'rollback');
      assert.equal(event.length, 1);
      assert.equal(event[0].details.trigger, 'automatic');
      assert.equal(event[0].details.breach.reason, mode === 'error' ? 'error_rate' : 'latency_p95');
      assert.ok(event[0].details.breach.attempts >= 20);
      assert.ok(trial.rollbackMs > 0);
      assert.equal(trial.rollbackMs, trial.rollbackObservedUnixMs - trial.firstBadResponseUnixMs);
      assert.equal(trial.failedRequestsInObservedWindow, requests.filter(r => r.failed && r.completedUnixMs >= trial.firstBadResponseUnixMs && r.completedUnixMs <= trial.rollbackObservedUnixMs).length);
      assert.equal(trial.failedCandidateAttemptsInObservedWindow, responses.filter(r => r.status >= 500 && r.completed_unix_ms >= trial.firstBadResponseUnixMs && r.completed_unix_ms <= trial.rollbackObservedUnixMs).length);
      assert.equal(trial.finalRoute.route.candidateDeploymentId, null);
      const after = rows.filter(r => r.label === `${label}-after`);
      assert.equal(after.length, 20);
      assert.equal(trial.postRollbackStableVerified, true);
      assert.ok(after.every(r => !r.failed && r.body.modelVersion === 'v1' && !r.body.fallbackFromCandidate));
    }
    if (!trial.automaticRollbackCompleted) {
      assert.equal(trial.rollbackMs, null);
      assert.ok(trial.observationMs >= 32000, 'censored trial must observe the full configured interval');
      assert.ok(trial.finalRoute.route.candidateDeploymentId, 'candidate must still be routed at observation end');
    }
  }
}
assert.equal(summary.integrity.passed, true);
assert.notEqual(summary.integrity.registeredSha256, summary.integrity.tamperedSha256);
assert.equal(summary.integrity.refused.code, 'artifact_corrupt');
assert.equal(summary.blueGreen.trials.length, 5);
let total = 0, failed = 0;
for (const trial of summary.blueGreen.trials) {
  const requests = rows.filter(r => r.label.startsWith(`blue-green-${trial.trial - 1}`));
  assert.equal(trial.requestCount, requests.length);
  assert.equal(trial.failedRequests, requests.filter(r => r.failed).length);
  assert.ok(trial.duringRequestCount >= 4, 'traffic must overlap promotion');
  assert.equal(trial.confirmedV2, true);
  assert.equal(trial.beforeAllV1, true);
  assert.equal(trial.afterAllV2, true);
  total += requests.length;
  failed += requests.filter(r => r.failed).length;
}
assert.equal(summary.blueGreen.requestCount, total);
assert.equal(summary.blueGreen.failedRequests, failed);
const evidence = { verifiedAtUTC: new Date().toISOString(), totalRequestRows: rows.length,
  result: 'PASS: raw requests, fault responses, telemetry and reported measurements reconcile' };
await writeFile(path.join(directory, 'verification.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence));
