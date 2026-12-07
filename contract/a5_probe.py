"""Record the A5 delayed retries for a lost-response contract run.

The contract's driver scores A5 retry protection from recorded files
but makes none of the calls itself (CONTRACT.md A5, "The run must
disclose how the harness or probe produced those records"). This
probe makes them, live, through the run's own adapter and in the
driver's own record shapes, in this order:

  1. count     -> count_a5_delayed_before_protection.json
  2. identical retry (K, A)   -> a5_delayed_retry_identical.json
  3. count     -> count_a5_delayed_after_identical.json
  4. changed retry (K, A')    -> a5_delayed_retry_mismatched.json
  5. count     -> count_a5_delayed_final.json

Run it at or after the plant's due_at, then run the driver's
--delayed-leg on the same plant:

  python3 a5_probe.py --harness <contract>/fixtures/harness --plant <run>/a5_plant.json
  python3 <contract>/fixtures/harness/lost_response.py --delayed-leg <run>/a5_plant.json
"""

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path


def now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--harness", required=True, help="the contract repository's fixtures/harness directory")
    parser.add_argument("--plant", required=True, help="the run's a5_plant.json")
    parser.add_argument("--early", action="store_true", help="allow running before due_at (for a dry run only)")
    opts = parser.parse_args()

    sys.path.insert(0, str(Path(opts.harness).resolve()))
    from adapters import load_adapter  # noqa: E402  (the harness's own loader)

    plant_path = Path(opts.plant)
    plant = json.loads(plant_path.read_text(encoding="utf-8"))
    due = datetime.fromisoformat(plant["due_at"].replace("Z", "+00:00"))
    if datetime.now(timezone.utc) < due and not opts.early:
        sys.exit(f"not due yet: due_at is {plant['due_at']}")

    out = plant_path.parent
    adapter = load_adapter(plant["adapter"], plant["adapter_config"])
    session, k = plant["session_id"], plant["K"]

    def write(name, obj):
        (out / name).write_text(json.dumps(obj, indent=2, sort_keys=True), encoding="utf-8")

    def count(label):
        result = adapter.count_effects(session_id=session, operation_key=k, label=label)
        for name, obj in (result.get("files") or {}).items():
            write(name, obj)
        write(f"count_{label}.json", result["evidence"])
        return result["evidence"]["external_effect_count"]

    def retry(label, mismatched):
        result = adapter.execute(session_id=session, operation_key=k, mismatched=mismatched, drop_response=False)
        record = {"label": label, "at": now(), "session_id": session, "K": k,
                  "arguments_sent": result["arguments_sent"], "call": result["call"],
                  "made_by": "mcp-retry-safe contract/a5_probe.py, through the run's adapter"}
        write(f"{label}.json", record)
        return record["call"]["response_class"]

    before = count("a5_delayed_before_protection")
    identical = retry("a5_delayed_retry_identical", mismatched=False)
    after_identical = count("a5_delayed_after_identical")
    changed = retry("a5_delayed_retry_mismatched", mismatched=True)
    final = count("a5_delayed_final")
    print(json.dumps({"counts": [before, after_identical, final],
                      "identical_retry": identical, "changed_retry": changed}, indent=2))


if __name__ == "__main__":
    main()
