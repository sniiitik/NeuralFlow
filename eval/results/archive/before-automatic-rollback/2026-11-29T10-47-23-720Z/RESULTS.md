# NeuralFlow measured evaluation

Date (UTC): 2026-11-29T10:47:26.535Z; local timezone: Asia/Kolkata.
Source commit: 46605f44463014a00764c5a8019db39e07223940; evaluation code and any worktree changes are additional to that commit.

Actual inference API POST handler via local Node HTTP adapter; excludes Next.js middleware, authentication and TLS. Real PostgreSQL and two FastAPI runtimes. Release operations call production library functions.

## Configuration and inputs

Config: `{"seed":42,"requests":1000,"concurrency":8,"canaryPercent":10,"faultTrialsPerMode":5,"faultObservationMs":32000,"faultConcurrency":4,"faultSleepMs":500,"blueGreenTrials":5,"blueGreenConcurrency":4,"blueGreenBeforeAfterRequests":20,"monitorIntervalMs":30000,"sloP95Ms":80,"sloSuccessPercent":99,"alertMinRequests":20}`.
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
      "p50Ms": 15.88025000000016,
      "p95Ms": 25.784000000000106
    },
    "v2": {
      "count": 96,
      "percentOfAll": 9.6,
      "p50Ms": 13.685959000000366,
      "p95Ms": 23.502665999999863
    }
  },
  "p50Ms": 15.719290999999885,
  "p95Ms": 25.394832999999835
}
```

## Fault tests

First bad response uses the real runtime response log timestamp: HTTP error for error trials, successful prediction taking at least the configured fault sleep for latency trials. Rollback completion requires both rolled_back deployment status and persisted stable-only route (100 ms polling resolution).
Existing monitoring worker runs unchanged. No evaluation rollback controller is installed. The code currently records SLO alerts but does not call automatic rollback. Candidate errors may be hidden from users by real stable fallback. Each trial observes at least the configured duration after the first client-observed bad-canary response. Manual cleanup is after the observation and excluded from rollback measurements.

### error

Completed trials: 5. Automatic rollback duration median/range: NOT MEASURABLE: rollback did not complete in any observed trial. Failed user requests in a completed rollback window: NOT MEASURABLE: no completed rollback window.

| Trial | Observed after first bad response (ms) | Requests | Failed user requests observed | Failed candidate attempts | Rollback (ms) |
|---|---:|---:|---:|---:|---:|
| 1 | 32124.790283203125 | 5862 | 0 | 592 | not completed |
| 2 | 32020.977294921875 | 5936 | 0 | 616 | not completed |
| 3 | 32027.733154296875 | 5889 | 0 | 563 | not completed |
| 4 | 32111.495849609375 | 5806 | 0 | 584 | not completed |
| 5 | 32054.306640625 | 5832 | 0 | 592 | not completed |

Observed-window failed user requests median/range: {"median":0,"min":0,"max":0,"n":5}. Failed candidate attempts median/range: {"median":592,"min":563,"max":616,"n":5}. These are bounded observation counts, not counts through an unobserved rollback completion.

### latency

Completed trials: 5. Automatic rollback duration median/range: NOT MEASURABLE: rollback did not complete in any observed trial. Failed user requests in a completed rollback window: NOT MEASURABLE: no completed rollback window.

| Trial | Observed after first bad response (ms) | Requests | Failed user requests observed | Failed candidate attempts | Rollback (ms) |
|---|---:|---:|---:|---:|---:|
| 1 | 32330.086669921875 | 1783 | 0 | 0 | not completed |
| 2 | 32600.780029296875 | 1689 | 0 | 0 | not completed |
| 3 | 32422.414794921875 | 1739 | 0 | 0 | not completed |
| 4 | 32371.9111328125 | 1711 | 0 | 0 | not completed |
| 5 | 32357.144287109375 | 1756 | 0 | 0 | not completed |

Observed-window failed user requests median/range: {"median":0,"min":0,"max":0,"n":5}. Failed candidate attempts median/range: {"median":0,"min":0,"max":0,"n":5}. These are bounded observation counts, not counts through an unobserved rollback completion.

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

Control-plane switch time, promotion call start through committed route and returned deployment: {"median":15.233791999984533,"min":13.125541000044905,"max":17.39741699997103,"n":5} ms. First successful v2 probe after promotion: {"median":24.352250000054482,"min":23.503708000003826,"max":34.75062500004424,"n":5} ms. Failed requests: 0/259 across before/during/after switch traffic.

Four closed-loop clients stay active during each promotion. Prepared candidate deployment time is excluded. Zero observed failures applies only to the recorded traffic, not a universal guarantee.

## Failures and skipped items

- error: automatic rollback did not complete during observation
- latency: automatic rollback did not complete during observation

Raw evidence: requests.jsonl (every request), route-polls.jsonl, per-trial telemetry/runtime responses, deployment-events.json, alerts.json, monitor.txt, containers-stream.txt.gz, metadata.json and summary.json in this report directory.

## Measurement limitations and verification

The monitor uses its existing global rolling five-minute window, which includes traffic from earlier trials in this isolated evaluation database. Fault modes were deployed sequentially and never simultaneously. No automatic rollback implementation exists in the current monitor; rollback endpoints call the manual finishDeployment action. Code references are saved in rollback-code-references.txt.

The full container output is in containers-stream.txt.gz. containers.txt.gz is a bounded secondary capture and may be truncated; the streamed log is authoritative. Compression was verified against SHA-256 of each original log. All raw request and telemetry files remain uncompressed.

Raw evidence reconciliation passed: see verification.json. Host details and source hashes are in environment.json and source-manifest.json. Two earlier harness setup attempts failed before inference load; their reports and partial evidence are retained in the sibling run directories and excluded from these measurements. The command exits nonzero because both automatic rollback requirements failed. No other measurement items were skipped in the completed run.

Slow canary responses actually observed in the latency trials:

| Trial | Slow runtime responses |
|---|---:|
| 1 | 175 |
| 2 | 178 |
| 3 | 173 |
| 4 | 179 |
| 5 | 177 |
