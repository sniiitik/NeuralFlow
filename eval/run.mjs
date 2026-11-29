import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createReadStream } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const output = path.join(root, 'eval/results/runs', runId);
await mkdir(output, { recursive: true });
const sourceFiles = ['eval/run.mjs', 'eval/suite.mts', 'eval/fault_runtime.py', 'eval/compose.yaml', 'eval/verify.mjs',
  'src/lib/inference.ts', 'src/lib/deployments.ts', 'src/lib/metrics.ts', 'src/lib/artifact-storage.ts',
  'src/lib/automatic-rollback.ts', 'tests/automatic-rollback.test.mts',
  'scripts/monitor-worker.mts', 'package-lock.json', 'inference/requirements.txt'];
await writeFile(path.join(output, 'source-manifest.json'), JSON.stringify(Object.fromEntries(await Promise.all(
  sourceFiles.map(async file => [file, createHash('sha256').update(await readFile(file)).digest('hex')])
)), null, 2));
const project = `neuralflow-eval-${process.pid}`;
const args = ['compose', '-p', project, '-f', 'eval/compose.yaml'];
function docker(extra) {
  const result = spawnSync('docker', [...args, ...extra], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error?.message };
}
let status = 1;
let containerLog;
let containerLogDone;
try {
  const up = docker(['up', '-d', '--build', '--wait']);
  await writeFile(path.join(output, 'startup.txt'), JSON.stringify(up, null, 2));
  if (up.status !== 0) throw new Error('Evaluation containers could not start; see startup.txt.');
  const log = createWriteStream(path.join(output, 'containers-stream.txt'));
  containerLog = spawn('docker', [...args, 'logs', '--follow', '--no-color', '--timestamps']);
  containerLog.stdout.pipe(log, { end: false });
  containerLog.stderr.pipe(log, { end: false });
  containerLogDone = new Promise(resolve => containerLog.on('close', () => { log.end(); resolve(); }));
  const port = (service, internal) => {
    const result = docker(['port', service, String(internal)]);
    if (result.status !== 0) throw new Error(`Cannot discover ${service} port`);
    return result.stdout.trim().split(':').at(-1);
  };
  const env = { ...process.env,
    DATABASE_URL: `postgresql://evaluation:evaluation@127.0.0.1:${port('postgres', 5432)}/neuralflow_eval_test`,
    INFERENCE_RUNTIME_URL: `http://127.0.0.1:${port('blue', 8000)}`,
    INFERENCE_RUNTIME_GREEN_URL: `http://127.0.0.1:${port('green', 8000)}`,
    INFERENCE_RUNTIME_TOKEN: 'evaluation-only-runtime-token-not-a-secret',
    ARTIFACT_STORAGE_DIR: path.join(output, 'artifacts'), EVAL_OUTPUT: output,
    MONITOR_SLO_P95_MS: '80', MONITOR_SLO_SUCCESS_PERCENT: '99', MONITOR_ALERT_MIN_REQUESTS: '20', MONITOR_ROLLBACK_POLL_MS: '1000',
  };
  status = await new Promise(resolve => {
    const log = createWriteStream(path.join(output, 'suite.txt'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'eval/suite.mts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => { process.stdout.write(data); log.write(data); });
    child.stderr.on('data', data => { process.stderr.write(data); log.write(data); });
    child.on('error', () => resolve(1));
    child.on('exit', code => { log.end(); resolve(code ?? 1); });
  });
  try { await readFile(path.join(output, 'RESULTS.md')); }
  catch { throw new Error('Evaluation suite exited before producing a report; see suite.txt. All measurement items skipped.'); }
  const verification = spawnSync(process.execPath, ['eval/verify.mjs', output], { encoding: 'utf8' });
  await writeFile(path.join(output, 'verification.txt'), verification.stdout + verification.stderr);
  if (verification.status !== 0) {
    status = 1;
    const report = await readFile(path.join(output, 'RESULTS.md'), 'utf8');
    await writeFile(path.join(output, 'RESULTS.md'), report + '\nRaw evidence verification FAILED; see verification.txt.\n');
  }
} catch (error) {
  const report = `# NeuralFlow evaluation\n\nDate: ${new Date().toISOString()}\n\nBLOCKED: ${error.message}\n\nNo complete suite report was produced. Load split/latency, rollback, integrity and switch results are NOT REPORTED; inspect any partial evidence before drawing conclusions. See this run's startup.txt and suite.txt (if present). Items without raw measurement evidence were skipped.\n`;
  await writeFile(path.join(output, 'RESULTS.md'), report);
  await writeFile('eval/results/RESULTS.md', report);
  console.error(error.message);
} finally {
  await writeFile(path.join(output, 'containers.txt'), JSON.stringify(docker(['logs', '--tail', '200', '--no-color', '--timestamps']), null, 2));
  await writeFile(path.join(output, 'cleanup.txt'), JSON.stringify(docker(['down', '--volumes', '--remove-orphans']), null, 2));
  if (containerLog) { containerLog.kill('SIGTERM'); await containerLogDone; }
  if (containerLog) {
    const raw = path.join(output, 'containers-stream.txt');
    await pipeline(createReadStream(raw), createGzip(), createWriteStream(raw + '.gz'));
    await unlink(raw);
  }
  // Keep the report and evidence index at stable paths; run folders stay intact.
  try {
    const report = await readFile(path.join(output, 'RESULTS.md'), 'utf8');
    await writeFile('eval/results/RESULTS.md', report + `\nRaw evidence for this report: [runs/${runId}/](runs/${runId}/).\n`);
    await writeFile('eval/results/README.md', `# Evaluation results

All evaluation reports, raw measurements, logs and model artifacts are kept in this folder.

- [Latest report](RESULTS.md)
- [Latest run and raw evidence](runs/${runId}/)
- [All current evaluation runs](runs/)
- [Baseline before automatic rollback](archive/before-automatic-rollback/)
- [Earlier failed setup attempts](archive/setup-failures/)

Each run stays together, including its report, configuration, per-request results, fault trials, telemetry, logs, verification output and artifacts. Historical evidence is preserved in archive/ and excluded from the latest report.

Run \`node eval/run.mjs\` from the repository root to create another timestamped run and update this index. The command does not commit or push results.
`);
  } catch { /* suite failed before reporting */ }
}
process.exitCode = status;
