# NeuralFlow measured evaluation

Date (UTC): 2026-11-29T10:59:30.135Z; local timezone: Asia/Kolkata.
Source commit: 46605f44463014a00764c5a8019db39e07223940; evaluation code and any worktree changes are additional to that commit.

Actual inference API POST handler via local Node HTTP adapter; excludes Next.js middleware, authentication and TLS. Real PostgreSQL and two FastAPI runtimes. Release operations call production library functions.

## Configuration and inputs

Config: `{"seed":42,"requests":1000,"concurrency":8,"canaryPercent":10,"faultTrialsPerMode":5,"faultObservationMs":32000,"faultConcurrency":4,"faultSleepMs":500,"blueGreenTrials":5,"blueGreenConcurrency":4,"blueGreenBeforeAfterRequests":20,"monitorIntervalMs":30000,"sloP95Ms":80,"sloSuccessPercent":99,"alertMinRequests":20,"rollbackPollMs":1000,"rollbackWindowMs":300000,"rollbackMinimumCandidateAttempts":20}`.
Model: constrained sklearn Iris logistic regression, checked-in iris-v1.json / iris-v2.json. Per-version artifact hashes: models.json. Fault versions use v2 coefficients with evaluation-only prediction wrappers.
Dataset: eval-iris-three-inputs-v1; SHA-256 6a13ee1f50314f75b18535db2bb98abddb0edcd506bb3840cb0c55ec1a164f39; three fixed feature vectors, cycled deterministically. Input fixtures, not a labeled accuracy benchmark.
Request IDs use seed 42 and fixed scenario/index identifiers; canary assignment is production SHA-256 routing. Timings and concurrent completion order are not deterministic.

Latency is client-observed HTTP round-trip including body parsing. p50/p95 use nearest rank, across all requests (including failures); per-version percentiles use successful responses. Split denominator is all submitted load requests.

## Load

```json
{
  "n": 1000,
  "failed": 0,
  "versions": {
    "v1": {
      "count": 904,
      "percentOfAll": 90.4,
      "p50Ms": 16.061083999999937,
      "p95Ms": 22.083417000000054
    },
    "v2": {
      "count": 96,
      "percentOfAll": 9.6,
      "p50Ms": 13.430625000000418,
      "p95Ms": 20.19770799999992
    }
  },
  "p50Ms": 15.858749999999873,
  "p95Ms": 21.98629200000005
}
```

## Fault tests

First bad response uses the real runtime response log timestamp: HTTP error for error trials, successful prediction taking at least the configured fault sleep for latency trials. Rollback completion requires both rolled_back deployment status and persisted stable-only route (100 ms polling resolution).
The production monitoring worker evaluates automatic rollback every 1000 ms on the active canary deployment/version/slot only. It uses a five-minute window, at least 20 candidate attempts, error rate >1% or successful candidate p95 gateway latency >80 ms. Error attempts include failures masked by stable fallback. Dashboard snapshots remain at 30-second intervals and are independent of rollback evaluation. Each decision rechecks the route revision under the family lock and persists the automatic trigger, observed metrics and policy with the rollback event.
Fault modes run separately, five trials each. Observation stops after committed rollback is verified, or at the timeout if it never completes. A separate 20-request post-rollback batch verifies stable-only serving. Already-routed in-flight requests are drained and recorded separately from the rollback window. Manual cleanup is excluded. Regression fixtures are stored in separate families and excluded from measured request rows and candidate-scoped decisions; their checks are in rollback-regression.txt.

### error

Completed trials: 5. Automatic rollback duration median/range: {"median":1133.622314453125,"min":864.8515625,"max":1814.2626953125,"n":5}. Failed user requests in a completed rollback window: {"median":0,"min":0,"max":0,"n":5}.

| Trial | Requests through drain | Failed user responses in window | Failed candidate attempts in window | Bad runtime responses through drain | Rollback (ms) |
|---|---:|---:|---:|---:|---:|
| 1 | 216 | 0 | 34 | 34 | 1133.622314453125 |
| 2 | 168 | 0 | 26 | 26 | 907.157958984375 |
| 3 | 328 | 0 | 37 | 37 | 1814.2626953125 |
| 4 | 165 | 0 | 23 | 23 | 864.8515625 |
| 5 | 338 | 0 | 45 | 45 | 1772.148681640625 |

Failed user requests in observed window, median/range: {"median":0,"min":0,"max":0,"n":5}. Failed candidate attempts in that window, median/range: {"median":34,"min":23,"max":45,"n":5}. Candidate failures through full in-flight drain, median/range: {"median":34,"min":23,"max":45,"n":5}. A completed rollback window runs from the first bad runtime response to verified persisted stable-only routing. Any timed-out trial is censored, with no invented completion time.

### latency

Completed trials: 5. Automatic rollback duration median/range: {"median":3899.866455078125,"min":3235.959716796875,"max":4317.64990234375,"n":5}. Failed user requests in a completed rollback window: {"median":0,"min":0,"max":0,"n":5}.

| Trial | Requests through drain | Failed user responses in window | Failed candidate attempts in window | Bad runtime responses through drain | Rollback (ms) |
|---|---:|---:|---:|---:|---:|
| 1 | 244 | 0 | 0 | 27 | 4317.64990234375 |
| 2 | 133 | 0 | 0 | 24 | 3334.57568359375 |
| 3 | 185 | 0 | 0 | 23 | 3235.959716796875 |
| 4 | 216 | 0 | 0 | 27 | 3964.182373046875 |
| 5 | 227 | 0 | 0 | 25 | 3899.866455078125 |

Failed user requests in observed window, median/range: {"median":0,"min":0,"max":0,"n":5}. Failed candidate attempts in that window, median/range: {"median":0,"min":0,"max":0,"n":5}. Candidate failures through full in-flight drain, median/range: {"median":0,"min":0,"max":0,"n":5}. A completed rollback window runs from the first bad runtime response to verified persisted stable-only routing. Any timed-out trial is censored, with no invented completion time.

## Artifact integrity

```json
{
  "registeredSha256": "d21b0541f494b613c1b47764579d1fb5231d78ec2f28d4df185f5d66e7ae5943",
  "tamperedSha256": "85ae3042905a90bf69618a9ac8532dd97c30912e03f228bf922996a16a56bcc1",
  "refused": {
    "code": "artifact_corrupt",
    "status": 409,
    "message": "Stored artifact checksum does not match registry metadata."
  },
  "readinessStatus": 503,
  "passed": true,
  "restoredLoadSucceeded": true
}
```

Tampering appends whitespace to one isolated artifact file while preserving registered SHA-256 metadata. A fresh production load must refuse it; runtime readiness verifies it was not loaded. Original bytes are restored and loading is retried.

## Blue-green

Control-plane switch time, promotion call start through committed route and returned deployment: {"median":16.60574999999517,"min":15.656457999997656,"max":37.983875000005355,"n":5} ms. First successful v2 probe after promotion: {"median":29.136042000005546,"min":26.79804200000217,"max":54.61195900000166,"n":5} ms. Failed requests: 0/264 across before/during/after switch traffic.

Four closed-loop clients stay active during each promotion. Prepared candidate deployment time is excluded. Zero observed failures applies only to the recorded traffic, not a universal guarantee.

## Failures and skipped items

None. All requested measurements completed.

Raw evidence: requests.jsonl (every request), route-polls.jsonl, per-trial telemetry/runtime responses, deployment-events.json, alerts.json, monitor.txt, containers-stream.txt.gz (full container logs), metadata.json and summary.json in this report directory. Raw reconciliation is recorded in verification.json on success.

Validation: TypeScript typecheck and targeted ESLint passed. Rollback regression tests passed (see rollback-regression.txt); raw-request, runtime-response, audit-trigger and telemetry reconciliation passed (verification.json). The complete evaluation command exited successfully. Earlier runs remain in their timestamped directories.

Raw evidence for this report: [runs/2026-11-29T10-59-25-992Z/](runs/2026-11-29T10-59-25-992Z/).
