import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import pg from 'pg';

const out = process.env.EVAL_OUTPUT!;
const seed = 42;
const config = { seed, requests: 1000, concurrency: 8, canaryPercent: 10,
  faultTrialsPerMode: 5, faultObservationMs: 32000, faultConcurrency: 4,
  faultSleepMs: 500, blueGreenTrials: 5, blueGreenConcurrency: 4,
  blueGreenBeforeAfterRequests: 20, monitorIntervalMs: 30000,
  sloP95Ms: 80, sloSuccessPercent: 99, alertMinRequests: 20 };
Object.assign(config, { rollbackPollMs: 1000, rollbackWindowMs: 300000, rollbackMinimumCandidateAttempts: 20 });
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const samples = [
  { sepal_length: 5.1, sepal_width: 3.5, petal_length: 1.4, petal_width: 0.2 },
  { sepal_length: 7.0, sepal_width: 3.2, petal_length: 4.7, petal_width: 1.4 },
  { sepal_length: 6.3, sepal_width: 3.3, petal_length: 6.0, petal_width: 2.5 },
];
const metadata = { dateUTC: new Date().toISOString(), timezone: 'Asia/Kolkata', config,
  gitCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  node: process.version, platform: process.platform, arch: process.arch,
  dataset: { version: 'eval-iris-three-inputs-v1', sha256: hash(JSON.stringify(samples)), samples },
  scope: 'Actual inference API POST handler via local Node HTTP adapter; excludes Next.js middleware, authentication and TLS. Real PostgreSQL and two FastAPI runtimes. Release operations call production library functions.',
};
await writeFile(path.join(out, 'metadata.json'), JSON.stringify(metadata, null, 2));
const results: Record<string, any> = { failures: [], skipped: [] };
const save = (name: string, value: unknown) => writeFile(path.join(out, name), JSON.stringify(value, null, 2));
const record = (name: string, value: unknown) => appendFile(path.join(out, name), JSON.stringify(value) + '\n');
const percentile = (values: number[], p: number) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
};
const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? { median: sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2,
    min: sorted[0], max: sorted.at(-1), n: sorted.length } : null;
};
let server: ReturnType<typeof createServer> | undefined;
let monitor: ReturnType<typeof spawn> | undefined;
let prisma: any;
try {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    if ((await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rowCount) throw new Error('Evaluation database must be empty');
    await db.query('BEGIN');
    const baseline = ['20260526163757_init', '20261014_registry', '20261014_deployment_lifecycle', '20261014_z_advanced_routing'];
    const additional = (await readdir('prisma/migrations', { withFileTypes: true })).filter(e => e.isDirectory() && !baseline.includes(e.name)).map(e => e.name).sort();
    for (const migration of [...baseline, ...additional]) {
      await db.query(await readFile(`prisma/migrations/${migration}/migration.sql`, 'utf8'));
    }
    await db.query('COMMIT');
  } finally { await db.end(); }
  const { getPrisma } = await import('../src/lib/prisma');
  const { validateArtifact } = await import('../src/lib/artifact-storage');
  const { createModel } = await import('../src/lib/registry');
  const { createDeployment, finishDeployment } = await import('../src/lib/deployments');
  const { loadRuntimeVersion } = await import('../src/lib/inference');
  const { POST } = await import('../src/app/api/inference/predict/route');
  prisma = getPrisma();
  for (const url of [process.env.INFERENCE_RUNTIME_URL!, process.env.INFERENCE_RUNTIME_GREEN_URL!]) {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`${url}/healthz`)).ok) break; } catch { /* wait for runtime startup */ }
      if (i >= 60) throw new Error('Runtime did not become healthy');
      await delay(500);
    }
  }
  // Regression fixtures are separate families and never contribute to measured
  // request rows. Run before the worker starts and retain the test output.
  const regression = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/automatic-rollback.test.mts'], {
    env: { ...process.env, TEST_DATABASE_URL: process.env.DATABASE_URL }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  await writeFile(path.join(out, 'rollback-regression.txt'), regression.stdout + regression.stderr);
  if (regression.status !== 0) throw new Error('Automatic rollback regression checks failed; see rollback-regression.txt.');
  // Production handler, real HTTP request/response and runtime calls, no fake predictions.
  server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await POST(new Request('http://localhost/api/inference/predict', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': String(req.headers['x-request-id']) },
        body: Buffer.concat(chunks).toString(),
      }));
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/inference/predict`;
  const versions: Record<string, any> = {};
  const artifactHashes: Record<string, string> = {};
  for (const version of ['v1', 'v2', 'eval-error', 'eval-latency', 'eval-integrity']) {
    const bytes = await readFile(`inference/examples/iris-${version === 'v1' ? 'v1' : 'v2'}.json`);
    // Unique metadata prevents evaluation tampering from affecting another artifact.
    const unique = Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString()), evaluationVersion: version }));
    const artifact = await validateArtifact(new File([unique], `${version}.json`));
    artifactHashes[version] = artifact.sha256;
    versions[version] = await createModel({ name: 'neuralflow-evaluation', version, framework: 'sklearn',
      owner: 'Evaluation', description: 'Isolated measured evaluation', runtime: 'cpu-small', replicas: 1, status: 'shadow' }, artifact);
  }
  const familyId = versions.v1.familyId;
  await save('models.json', { versions, artifactHashes });
  const requestRows: any[] = [];
  async function request(label: string, index: number) {
    const requestId = `eval-${seed}-${label}-${index}`;
    const startedUnixMs = Date.now(), started = performance.now();
    let row: any;
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        body: JSON.stringify({ familyId, features: samples[(index + seed) % samples.length] }), signal: AbortSignal.timeout(20000) });
      const body = await response.json();
      const valid = response.ok && [versions.v1.id, versions.v2.id, versions['eval-error'].id, versions['eval-latency'].id].includes(body.modelVersionId)
        && typeof body.prediction === 'string';
      row = { label, index, requestId, startedUnixMs, completedUnixMs: Date.now(), latencyMs: performance.now() - started,
        status: response.status, failed: !valid, body };
    } catch (error) {
      row = { label, index, requestId, startedUnixMs, completedUnixMs: Date.now(), latencyMs: performance.now() - started,
        failed: true, error: String(error) };
    }
    requestRows.push(row);
    await record('requests.jsonl', row);
    return row;
  }
  async function batch(label: string, count: number, concurrency: number) {
    let next = 0;
    const rows: any[] = [];
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < count) { const index = next++; rows.push(await request(label, index)); }
    }));
    return rows;
  }
  const deploy = (target: string, strategy: 'canary' | 'blue-green') => createDeployment({
    modelId: versions.v1.id, fromVersion: 'v1', toVersion: target, strategy, trafficPercent: 10,
  });
  const snapshot = async () => ({ route: await prisma.servingRoute.findUnique({ where: { familyId } }) });

  // Integrity: mutate bytes on disk before the first load; restore even on failure.
  const artifact = await prisma.modelArtifact.findUniqueOrThrow({ where: { versionId: versions['eval-integrity'].id } });
  const artifactPath = path.join(process.env.ARTIFACT_STORAGE_DIR!, artifact.storageKey);
  const original = await readFile(artifactPath);
  let refused: any = null;
  try {
    await writeFile(artifactPath, Buffer.concat([original, Buffer.from(' ')]));
    const tamperedHash = hash(await readFile(artifactPath));
    try { await loadRuntimeVersion(versions['eval-integrity'].id, 'green'); }
    catch (error: any) { refused = { code: error.code, status: error.status, message: error.message }; }
    const ready = await fetch(`${process.env.INFERENCE_RUNTIME_GREEN_URL}/v1/models/${versions['eval-integrity'].id}/readyz?sha256=${artifact.sha256}`,
      { headers: { 'X-NeuralFlow-Runtime-Token': process.env.INFERENCE_RUNTIME_TOKEN! } });
    results.integrity = { registeredSha256: artifact.sha256, tamperedSha256: tamperedHash, refused, readinessStatus: ready.status,
      passed: refused?.code === 'artifact_corrupt' && ready.status === 503 };
  } finally { await writeFile(artifactPath, original); }
  await loadRuntimeVersion(versions['eval-integrity'].id, 'green');
  results.integrity.restoredLoadSucceeded = true;
  await save('integrity.json', results.integrity);

  const canary = await deploy('v2', 'canary');
  const load = await batch('load', config.requests, config.concurrency);
  const successful = load.filter(r => !r.failed);
  results.load = { n: load.length, failed: load.filter(r => r.failed).length,
    versions: Object.fromEntries(['v1', 'v2'].map(v => {
      const rows = successful.filter(r => r.body.modelVersion === v);
      return [v, { count: rows.length, percentOfAll: rows.length / load.length * 100,
        p50Ms: percentile(rows.map(r => r.latencyMs), .5), p95Ms: percentile(rows.map(r => r.latencyMs), .95) }];
    })), p50Ms: percentile(load.map(r => r.latencyMs), .5), p95Ms: percentile(load.map(r => r.latencyMs), .95) };
  await finishDeployment(canary.id, 'rollback');
  await save('load.json', results.load);
  console.log('Load:', JSON.stringify(results.load));

  monitor = spawn(process.execPath, ['--import', 'tsx', 'scripts/monitor-worker.mts'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  monitor.stdout!.on('data', chunk => { void appendFile(path.join(out, 'monitor.txt'), chunk); });
  monitor.stderr!.on('data', chunk => { void appendFile(path.join(out, 'monitor-errors.txt'), chunk); });
  results.faults = {};
  for (const mode of ['error', 'latency']) {
    const trials: any[] = [];
    for (let trial = 0; trial < config.faultTrialsPerMode; trial++) {
      const deployment = await deploy(`eval-${mode}`, 'canary');
      const label = `${mode}-${trial}`;
      let firstBadObserved: number | null = null, next = 0, stop = false;
      let rollbackObservedUnixMs: number | null = null;
      const poll = (async () => {
        while (!stop) {
          const d = await prisma.registryDeployment.findUniqueOrThrow({ where: { id: deployment.id } });
          const s = await snapshot();
          const at = Date.now();
          await record('route-polls.jsonl', { label, at, deploymentStatus: d.status, ...s });
          if (d.status === 'rolled_back' && !s.route.candidateDeploymentId && s.route.activeVersionId === versions.v1.id) {
            rollbackObservedUnixMs = at; stop = true; break;
          }
          await delay(100);
        }
      })();
      const trialStarted = Date.now();
      await Promise.all(Array.from({ length: config.faultConcurrency }, async () => {
        while (!stop) {
          const row = await request(label, next++);
          if (firstBadObserved === null && (row.body?.fallbackFromCandidate || row.body?.modelVersion === `eval-${mode}`)) firstBadObserved = row.completedUnixMs;
          if (firstBadObserved !== null && Date.now() - firstBadObserved >= config.faultObservationMs) stop = true;
          if (Date.now() - trialStarted > 90000) stop = true;
          await delay(10);
        }
      }));
      await poll;
      const observedEnd = Date.now();
      const events: any[] = await (await fetch(`${process.env.INFERENCE_RUNTIME_GREEN_URL}/eval/events`, {
        headers: { 'X-NeuralFlow-Runtime-Token': process.env.INFERENCE_RUNTIME_TOKEN! },
      })).json();
      const badEvents = events.filter(e => e.request_id?.startsWith(`eval-${seed}-${label}-`) && (mode === 'error' ? e.status >= 500 : e.duration_ms >= config.faultSleepMs));
      const firstBadResponseUnixMs = badEvents.length ? Math.min(...badEvents.map(e => e.completed_unix_ms)) : null;
      const end = rollbackObservedUnixMs ?? observedEnd;
      const rows = requestRows.filter(r => r.label === label);
      const rollbackEvents = await prisma.deploymentEvent.findMany({ where: { deploymentId: deployment.id, action: 'rollback' } });
      const automaticEvent = rollbackEvents.find((e: any) => e.details?.trigger === 'automatic');
      const afterRows = rollbackObservedUnixMs !== null ? await batch(`${label}-after`, 20, 4) : [];
      const attempts = await prisma.inferenceRequest.findMany({ where: { deploymentId: deployment.id }, orderBy: { createdAt: 'asc' } });
      await save(`${label}-telemetry.json`, attempts);
      await save(`${label}-runtime-responses.json`, events.filter(e => e.request_id?.startsWith(`eval-${seed}-${label}-`)));
      const trialResult = { trial: trial + 1, deploymentId: deployment.id, firstBadResponseUnixMs,
        rollbackObservedUnixMs, rollbackMs: firstBadResponseUnixMs !== null && rollbackObservedUnixMs !== null ? end - firstBadResponseUnixMs : null,
        observationMs: firstBadResponseUnixMs !== null ? end - firstBadResponseUnixMs : null,
        requestCount: rows.length, failedRequestsInObservedWindow: rows.filter(r => r.failed && firstBadResponseUnixMs !== null && r.completedUnixMs >= firstBadResponseUnixMs && r.completedUnixMs <= end).length,
        failedCandidateAttempts: attempts.filter((r: any) => r.role === 'candidate' && r.status === 'failed').length,
        failedCandidateAttemptsInObservedWindow: events.filter(e => e.request_id?.startsWith(`eval-${seed}-${label}-`) && e.status >= 500 && firstBadResponseUnixMs !== null && e.completed_unix_ms >= firstBadResponseUnixMs && e.completed_unix_ms <= end).length,
        failedRequestsAfterObservedWindow: rows.filter(r => r.failed && r.completedUnixMs > end).length,
        automaticRollbackEvent: automaticEvent ?? null,
        postRollbackStableVerified: afterRows.length === 20 && afterRows.every(r => !r.failed && r.body.modelVersion === 'v1' && !r.body.fallbackFromCandidate),
        fallbackResponses: rows.filter(r => r.body?.fallbackFromCandidate).length,
        badRuntimeResponses: badEvents.length, finalRoute: await snapshot(), automaticRollbackCompleted: rollbackObservedUnixMs !== null };
      trials.push(trialResult);
      await save(`${label}.json`, trialResult);
      console.log('Fault:', mode, trial + 1, JSON.stringify(trialResult));
      // Cleanup happens AFTER observation. Never count manual rollback as automatic.
      if (rollbackObservedUnixMs === null) await finishDeployment(deployment.id, 'rollback');
    }
    results.faults[mode] = { trials, rollbackMs: stats(trials.flatMap(r => r.rollbackMs === null ? [] : [r.rollbackMs])),
      failedRequestsObserved: stats(trials.map(r => r.failedRequestsInObservedWindow)),
      failedCandidateAttemptsInObservedWindow: stats(trials.map(r => r.failedCandidateAttemptsInObservedWindow)),
      failedCandidateAttempts: stats(trials.map(r => r.failedCandidateAttempts)) };
  }

  const switches: any[] = [];
  for (let trial = 0; trial < config.blueGreenTrials; trial++) {
    const deployment = await deploy('v2', 'blue-green');
    const label = `blue-green-${trial}`;
    const before = await batch(`${label}-before`, config.blueGreenBeforeAfterRequests, config.blueGreenConcurrency);
    let stop = false, index = 0;
    const during: any[] = [];
    let ready!: () => void;
    const flowing = new Promise<void>(resolve => { ready = resolve; });
    const traffic = Promise.all(Array.from({ length: config.blueGreenConcurrency }, async () => {
      while (!stop) {
        const item = request(label, index++);
        ready();
        during.push(await item);
      }
    }));
    await flowing;
    const startedUnixMs = Date.now(), started = performance.now();
    await finishDeployment(deployment.id, 'promote');
    const controlPlaneSwitchMs = performance.now() - started, completedUnixMs = Date.now();
    const route = await snapshot();
    const probe = await request(`${label}-probe`, 0);
    const observedServingMs = performance.now() - started;
    stop = true;
    await traffic;
    const after = await batch(`${label}-after`, config.blueGreenBeforeAfterRequests, config.blueGreenConcurrency);
    const rows = [...before, ...during, probe, ...after];
    const item = { trial: trial + 1, startedUnixMs, completedUnixMs, controlPlaneSwitchMs, observedServingMs,
      route, requestCount: rows.length, duringRequestCount: during.length, failedRequests: rows.filter(r => r.failed).length,
      confirmedV2: probe.body?.modelVersion === 'v2' && route.route.activeVersionId === versions.v2.id,
      beforeAllV1: before.every(r => r.body?.modelVersion === 'v1'), afterAllV2: after.every(r => r.body?.modelVersion === 'v2') };
    switches.push(item);
    await save(`${label}.json`, item);
    await finishDeployment(deployment.id, 'rollback');
  }
  results.blueGreen = { trials: switches, controlPlaneSwitchMs: stats(switches.map(r => r.controlPlaneSwitchMs)),
    observedServingMs: stats(switches.map(r => r.observedServingMs)), failedRequests: switches.reduce((n, r) => n + r.failedRequests, 0),
    requestCount: switches.reduce((n, r) => n + r.requestCount, 0) };
  if (!results.integrity.passed) results.failures.push('Artifact integrity check failed');
  if (results.load.failed) results.failures.push('Load test had failed requests');
  if (results.blueGreen.failedRequests || switches.some(r => !r.confirmedV2 || !r.beforeAllV1 || !r.afterAllV2)) results.failures.push('Blue-green verification failed');
  for (const mode of ['error', 'latency']) if (results.faults[mode].trials.some((r: any) => !r.automaticRollbackCompleted)) results.failures.push(`${mode}: automatic rollback did not complete during observation`);
  for (const mode of ['error', 'latency']) if (results.faults[mode].trials.some((r: any) => !r.automaticRollbackEvent || !r.postRollbackStableVerified)) results.failures.push(`${mode}: automatic rollback audit or stable-only verification failed`);
} catch (error) {
  results.failures.push(String(error));
  results.skipped.push('Any item absent from summary.json was not measured because execution failed.');
  console.error(error);
} finally {
  if (monitor) { monitor.kill('SIGTERM'); await new Promise(resolve => monitor!.once('exit', resolve)); }
  if (server) await new Promise<void>(resolve => { server!.close(() => resolve()); server!.closeIdleConnections(); });
  if (prisma) {
    try {
      await save('deployment-events.json', await prisma.deploymentEvent.findMany({ orderBy: { createdAt: 'asc' } }));
      await save('alerts.json', await prisma.alertEvent.findMany({ orderBy: { createdAt: 'asc' } }));
    } catch (error) { results.failures.push(`Evidence collection: ${error}`); }
    await prisma.$disconnect();
  }
  await save('summary.json', results);
  const lines = ['# NeuralFlow measured evaluation', '', `Date (UTC): ${metadata.dateUTC}; local timezone: Asia/Kolkata.`,
    `Source commit: ${metadata.gitCommit}; evaluation code and any worktree changes are additional to that commit.`, '',
    metadata.scope, '', '## Configuration and inputs', '',
    `Config: \`${JSON.stringify(config)}\`.`,
    `Model: constrained sklearn Iris logistic regression, checked-in iris-v1.json / iris-v2.json. Per-version artifact hashes: models.json. Fault versions use v2 coefficients with evaluation-only prediction wrappers.`,
    `Dataset: ${metadata.dataset.version}; SHA-256 ${metadata.dataset.sha256}; three fixed feature vectors, cycled deterministically. Input fixtures, not a labeled accuracy benchmark.`,
    'Request IDs use seed 42 and fixed scenario/index identifiers; canary assignment is production SHA-256 routing. Timings and concurrent completion order are not deterministic.', '',
    'Latency is client-observed HTTP round-trip including body parsing. p50/p95 use nearest rank, across all requests (including failures); per-version percentiles use successful responses. Split denominator is all submitted load requests.', '',
    '## Load', '', results.load ? `\`\`\`json\n${JSON.stringify(results.load, null, 2)}\n\`\`\`` : 'NOT MEASURED.', '',
    '## Fault tests', '',
    'First bad response uses the real runtime response log timestamp: HTTP error for error trials, successful prediction taking at least the configured fault sleep for latency trials. Rollback completion requires both rolled_back deployment status and persisted stable-only route (100 ms polling resolution).',
    'The production monitoring worker evaluates automatic rollback every 1000 ms on the active canary deployment/version/slot only. It uses a five-minute window, at least 20 candidate attempts, error rate >1% or successful candidate p95 gateway latency >80 ms. Error attempts include failures masked by stable fallback. Dashboard snapshots remain at 30-second intervals and are independent of rollback evaluation. Each decision rechecks the route revision under the family lock and persists the automatic trigger, observed metrics and policy with the rollback event.',
    'Fault modes run separately, five trials each. Observation stops after committed rollback is verified, or at the timeout if it never completes. A separate 20-request post-rollback batch verifies stable-only serving. Already-routed in-flight requests are drained and recorded separately from the rollback window. Manual cleanup is excluded. Regression fixtures are stored in separate families and excluded from measured request rows and candidate-scoped decisions; their checks are in rollback-regression.txt.', ''];
  for (const mode of ['error', 'latency']) {
    const fault = results.faults?.[mode];
    lines.push(`### ${mode}`, '', fault ? `Completed trials: ${fault.trials.length}. Automatic rollback duration median/range: ${fault.rollbackMs ? JSON.stringify(fault.rollbackMs) : 'NOT MEASURABLE: rollback did not complete in any observed trial'}. Failed user requests in a completed rollback window: ${fault.rollbackMs ? JSON.stringify(fault.failedRequestsObserved) : 'NOT MEASURABLE: no completed rollback window'}.` : 'NOT MEASURED.', '');
    if (fault) {
      lines.push('| Trial | Requests through drain | Failed user responses in window | Failed candidate attempts in window | Bad runtime responses through drain | Rollback (ms) |', '|---|---:|---:|---:|---:|---:|');
      for (const t of fault.trials) lines.push(`| ${t.trial} | ${t.requestCount} | ${t.failedRequestsInObservedWindow} | ${t.failedCandidateAttemptsInObservedWindow} | ${t.badRuntimeResponses} | ${t.rollbackMs ?? 'not completed'} |`);
      lines.push('', `Failed user requests in observed window, median/range: ${JSON.stringify(fault.failedRequestsObserved)}. Failed candidate attempts in that window, median/range: ${JSON.stringify(fault.failedCandidateAttemptsInObservedWindow)}. Candidate failures through full in-flight drain, median/range: ${JSON.stringify(fault.failedCandidateAttempts)}. A completed rollback window runs from the first bad runtime response to verified persisted stable-only routing. Any timed-out trial is censored, with no invented completion time.`, '');
    }
  }
  lines.push('## Artifact integrity', '', results.integrity ? `\`\`\`json\n${JSON.stringify(results.integrity, null, 2)}\n\`\`\`` : 'NOT MEASURED.', '',
    'Tampering appends whitespace to one isolated artifact file while preserving registered SHA-256 metadata. A fresh production load must refuse it; runtime readiness verifies it was not loaded. Original bytes are restored and loading is retried.', '',
    '## Blue-green', '', results.blueGreen ? `Control-plane switch time, promotion call start through committed route and returned deployment: ${JSON.stringify(results.blueGreen.controlPlaneSwitchMs)} ms. First successful v2 probe after promotion: ${JSON.stringify(results.blueGreen.observedServingMs)} ms. Failed requests: ${results.blueGreen.failedRequests}/${results.blueGreen.requestCount} across before/during/after switch traffic.` : 'NOT MEASURED.', '',
    'Four closed-loop clients stay active during each promotion. Prepared candidate deployment time is excluded. Zero observed failures applies only to the recorded traffic, not a universal guarantee.', '',
    '## Failures and skipped items', '', ...results.failures.map((s: string) => `- ${s}`), ...results.skipped.map((s: string) => `- SKIPPED: ${s}`), '',
    'Raw evidence: requests.jsonl (every request), route-polls.jsonl, per-trial telemetry/runtime responses, deployment-events.json, alerts.json, monitor.txt, containers-stream.txt.gz (full container logs), metadata.json and summary.json in this report directory. Raw reconciliation is recorded in verification.json on success.', '');
  await writeFile(path.join(out, 'RESULTS.md'), lines.join('\n'));
  process.exitCode = results.failures.length ? 1 : 0;
}
