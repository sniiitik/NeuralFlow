"""Evaluation-only fault models; all loading, checksums and routing remain real.

No production file is patched. Faults affect prediction only, so preparation can
load/readiness-check a deliberately broken canary just like a latent defect.
"""
import json
import logging
import time
from app import main

original_get_model = main.get_model
events = []


class ResponseCapture(logging.Handler):
    def emit(self, record):
        item = json.loads(record.getMessage())
        if item.get("path") == "/v1/predict":
            events.append({**item, "completed_unix_ms": time.time_ns() / 1_000_000})


main.telemetry_logger.addHandler(ResponseCapture())


@main.app.get("/eval/events")
def fault_events():
    return events


class FaultModel:
    def __init__(self, model, mode):
        self.model, self.mode = model, mode

    def predict(self, features):
        print(json.dumps({"event": "fault_prediction", "mode": self.mode,
                          "started_unix_ms": time.time_ns() / 1_000_000}), flush=True)
        if self.mode == "error":
            raise RuntimeError("Deliberate evaluation canary prediction failure")
        time.sleep(0.5)
        return self.model.predict(features)


def fault_get_model(body):
    model = original_get_model(body)
    if body.version == "eval-error":
        return FaultModel(model, "error")
    if body.version == "eval-latency":
        return FaultModel(model, "latency")
    return model


main.get_model = fault_get_model
app = main.app
