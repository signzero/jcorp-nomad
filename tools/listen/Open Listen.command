#!/bin/bash
# Double-click to open the podcast and audiobook page. Starts it first if it isn't running.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! curl -s -m 2 -o /dev/null http://localhost:8766/; then
  nohup python3 listen.py >> listen.log 2>&1 < /dev/null &
  sleep 1
fi
open http://localhost:8766
