#!/usr/bin/env bash
# Relance le pont de l'assistant (sans toucher à Vigie).
cd "$(dirname "$0")" && node --check pont.mjs || exit 1
for p in $(pgrep -f "^node pont.mjs"); do kill "$p"; done; sleep 1
nohup node pont.mjs > pont.log 2>&1 &
sleep 2; cat pont.log; pgrep -af "^node pont.mjs"
