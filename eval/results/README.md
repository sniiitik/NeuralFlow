# Evaluation results

All evaluation reports, raw measurements, logs and model artifacts are kept in this folder.

- [Latest measured report](RESULTS.md)
- [Latest run and raw evidence](runs/2026-11-29T10-59-25-992Z/)
- [All current evaluation runs](runs/)
- [Baseline before automatic rollback](archive/before-automatic-rollback/)
- [Earlier failed setup attempts](archive/setup-failures/)

Each run stays together, including its own RESULTS.md, metadata/configuration, per-request results, fault-trial measurements, telemetry, logs, verification output and artifact files. Historical evidence is preserved unchanged; archived runs are excluded from the latest report.

Future executions of `node eval/run.mjs` write a new timestamped folder under `runs/`, then update this index and RESULTS.md.
