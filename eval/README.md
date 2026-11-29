# Measured NeuralFlow evaluation

From the repository root, run:

```sh
node eval/run.mjs
```

Requires Node 22+, installed repository dependencies (`npm ci`), a generated Prisma client (`npm run db:generate`), and a running Docker Desktop/Compose. The first run builds the production Python runtime image from its pinned requirements. No administrator credentials or existing NeuralFlow services are required. Allow several minutes for ten bounded fault trials plus load and switch tests.

The command creates an isolated Compose project with a disposable PostgreSQL database, two real FastAPI runtimes, random loopback ports, and separate artifact storage. It applies the repository SQL migrations in their documented dependency order. It never connects to the main database. Containers are removed after logs are collected; artifacts and raw evidence remain together under `eval/results/runs/<UTC-run-id>/`. `eval/results/RESULTS.md` contains the latest report, and `eval/results/README.md` links to its raw run folder. Historical baselines are in `eval/results/archive/before-automatic-rollback/`; failed setup attempts are in `eval/results/archive/setup-failures/`. Exit status is nonzero for failed requirements (including absent automatic rollback), or blocked setup. A startup failure also produces a report rather than fabricated measurements.

## Measurement scope

- Runs the production inference API POST handler through a minimal local HTTP adapter and real PostgreSQL/runtime requests. This is an application-handler benchmark; Next.js hosting, authentication middleware, rate limiting, and TLS overhead are excluded. Deployment operations invoke the production deployment library directly.
- Sends exactly 1,000 requests at concurrency 8 with a 10% canary route. Counts returned versions, reports failures separately, and computes client HTTP p50/p95 using nearest rank. Uses three fixed Iris input vectors with an explicit dataset version/hash. This does not evaluate accuracy.
- Uses fixed seed 42 in deterministic request IDs and deterministic input cycling. Production request-ID hashing determines the canary split; timing and concurrent ordering vary. Model bytes are checked-in trained Iris artifacts with per-version evaluation metadata; hashes are saved.
- Runs error and latency canaries separately, five trials each at 10% traffic. `fault_runtime.py` imports the unchanged production FastAPI application and wraps only the two explicitly named evaluation model versions' prediction methods. The error model really raises an exception; the latency model really sleeps 500 ms and then computes a prediction. Loading, checksum checks, health and readiness remain unchanged. It captures actual runtime response timestamps; no timings or routing outcomes are synthesized.
- Starts the production monitoring worker, which evaluates automatic rollback every second and dashboard snapshots every 30 seconds. Each trial keeps four clients active until committed rollback is verified, with a 32-second timeout after the first client response from the faulty candidate. Checks deployment status and route every 100 ms, so completion timing includes up to a polling interval of observation delay. Counts failed candidate attempts separately from failed user responses, and distinguishes the rollback window from in-flight drain. Twenty additional requests verify stable-only serving after each rollback. Requires an audit event marked automatic with the expected breach reason. Any manual timeout cleanup is excluded from automatic measurements.
- Tampers with a unique, registered, not-yet-loaded artifact on disk, attempts a production load, checks runtime readiness, restores bytes in `finally`, and verifies the restored load succeeds.
- Performs five blue-green promotions with four clients continuously submitting requests and fixed before/after batches. Switch timing starts when calling promotion of an already prepared deployment and stops after the production function returns following its transaction. Also reports time through a v2 probe and checks the persisted route, pre-switch version and post-switch version. Includes all observed failures.

## Evidence and interpretation

Raw evidence includes each request's ID/input index, status, response, timestamps, latency and failure flag; candidate telemetry; route polls; actual runtime response records; deployment events; alerts; monitor/container logs; config; model and input hashes. `summary.json` supports machine parsing. `RESULTS.md` includes failures, skipped measurements and definitions. Rollback trials without completion are censored observations, not zero-duration results. Zero observed switch failures is limited to the recorded load.

The command also independently reconciles the summary against raw request rows, fault responses and telemetry using `verify.mjs`; it saves `verification.json` on success. Full container output is streamed to disk to avoid bounded capture buffers, then losslessly compressed as `containers-stream.txt.gz`.

The isolated runtime's `/eval/events` endpoint and fault wrappers exist only in this evaluation Compose configuration, never in the production app. Runtime credentials are a fixed public evaluation-only token on random loopback ports.

## Automatic rollback policy and regression checks

The production worker uses the existing SLO settings on candidate attempts only: at least `MONITOR_ALERT_MIN_REQUESTS` (default 20) attempts in the active deployment's rolling five-minute window, error percentage above `100 - MONITOR_SLO_SUCCESS_PERCENT` (default 1%), or successful candidate p95 gateway latency above `MONITOR_SLO_P95_MS` (default 80 ms). Candidate errors count even when stable fallback succeeds. `MONITOR_ROLLBACK_POLL_MS` defaults to 1000 ms. Shadow, blue-green, paused, completed and superseded rollouts are excluded.

Rollback verifies stable artifact loading/readiness before atomically restoring the route. The decision rechecks the serving route revision under the existing family lock; stale decisions cannot undo a promotion or a traffic change. The rollback event and audit log include the automatic trigger, breach metrics and policy. Failed stable readiness leaves the route intact for a later retry. In-flight predictions may finish after the route switches.

The single command first runs `tests/automatic-rollback.test.mts` against the isolated database and real runtimes. These regression checks use explicitly synthetic telemetry fixtures in separate families to test sample thresholds, fallback accounting, rollout/window isolation, duplicate workers, traffic/promotion races, paused/shadow exclusion, and readiness retry. They are not performance measurements and are excluded from measured request rows. Output is saved in `rollback-regression.txt`. The fault measurements then use actual HTTP inference traffic, real exceptions and real sleep delays.
