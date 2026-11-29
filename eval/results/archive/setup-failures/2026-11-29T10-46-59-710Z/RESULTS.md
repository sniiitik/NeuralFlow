# NeuralFlow evaluation

Date: 2026-11-29T10:47:03.819Z

BLOCKED: Evaluation suite exited before producing a report; see suite.txt. All measurement items skipped.

The suite reached model registration and the artifact integrity check, whose partial evidence is in integrity.json. It then failed before load traffic because the harness omitted the observability migration (`InferenceRequest.gatewayMs` was absent). Evidence collection also failed because `AlertEvent` was absent. No load, fault-trial or blue-green measurements ran. Those items were skipped in this attempt. See suite.txt. The harness migration list was corrected before the subsequent run; this partial attempt is excluded from the final measurements.
