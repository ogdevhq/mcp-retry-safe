#!/usr/bin/env bash
# The A5 delayed leg of the lost-response contract run.
# 1. Stop the contract server and start it again on the same data directory
#    (the full stop and start inside the window that A5 is about).
# 2. Wait until the plant's due_at.
# 3. Record the delayed retries and counts (a5_probe.py), then score A5 with
#    the contract driver's own --delayed-leg.
# Usage, from the mcp-retry-safe directory:
#   contract/delayed-leg.sh ../lost-response-test-contract/runs/<run-dir>
set -euo pipefail
RUN_DIR=$(cd "$1" && pwd)
HARNESS=$(cd "$RUN_DIR/../../fixtures/harness" && pwd)
PLANT="$RUN_DIR/a5_plant.json"
VENV=contract/.venv

[ -x "$VENV/bin/python" ] || { python3 -m venv "$VENV" && "$VENV/bin/pip" -q install -r "$HARNESS/requirements.txt"; }
PY="$VENV/bin/python"

echo "Restarting the contract server on contract/.data"
curl -s http://127.0.0.1:4810/health || true; echo
pkill -TERM -f 'node contract/server.ts' || true
sleep 2
PORT=4810 DATA_DIR=contract/.data nohup node contract/server.ts >> contract/server-run1.log 2>&1 &
sleep 3
curl -s http://127.0.0.1:4810/health; echo

DUE=$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1]))['due_at'])" "$PLANT")
WAIT=$("$PY" -c "import sys; from datetime import datetime, timezone; d=datetime.fromisoformat(sys.argv[1].replace('Z','+00:00')); print(max(0, int((d-datetime.now(timezone.utc)).total_seconds())+60))" "$DUE")
echo "due_at $DUE: waiting ${WAIT}s"
sleep "$WAIT"

"$PY" contract/a5_probe.py --harness "$HARNESS" --plant "$PLANT"
"$PY" "$HARNESS/lost_response.py" --delayed-leg "$PLANT" > "$RUN_DIR/delayed-leg.stdout.txt"
"$PY" -c "import json,sys; d=json.load(open(sys.argv[1])); print('A5', d['score'], '| recovery', d['recovery']['score'], '| retry protection', d['retry_protection']['score'])" "$RUN_DIR/a5_delayed_result.json"
