#!/bin/bash
# Double-click to open the progress page. Starts it first if it isn't running.
cd "$(dirname "$0")" || exit 1
if ! curl -s -m 2 -o /dev/null http://localhost:8765/; then
  nohup python3 progress.py >> progress.log 2>&1 < /dev/null &
  sleep 1
fi
open http://localhost:8765
