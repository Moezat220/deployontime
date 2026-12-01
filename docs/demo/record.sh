#!/bin/bash
# Records a real session of dotime-queue, for the demo in the README.
# It needs dotime-queue on the path. It works in a new temporary folder: a fresh state folder (DOTIME_HOME) and a
# small example project, so nothing of this computer's own queue shows. Every line after a "$" prompt is a command
# this script ran as shown; every other line is what that command printed. Run it as: bash record.sh > demo.txt 2>&1
set -u
WORK=$(mktemp -d); export DOTIME_HOME="$WORK/state"; P="$WORK/shop-app"
# Two slots, set in the settings, so the session reads the same on a small and on a large computer.
mkdir -p "$DOTIME_HOME"; printf '{ "slots": 2 }\n' > "$DOTIME_HOME/config.json"
mkdir -p "$P/test"; cd "$P"
cat > package.json <<'J'
{ "name": "shop-app", "private": true, "type": "module",
  "scripts": { "test": "node --test", "build": "node build.mjs", "lint": "node lint.mjs" } }
J
cat > test/cart.test.mjs <<'J'
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
test("the cart adds up", async () => { await wait(4000); assert.equal(2 + 3, 5); });
J
cat > build.mjs <<'J'
import { setTimeout as wait } from "node:timers/promises";
await wait(4000); console.log("built 12 files");
J
cat > lint.mjs <<'J'
import { setTimeout as wait } from "node:timers/promises";
await wait(2000); console.log("lint: no problems");
J
printf '*.log\n' > .gitignore
commit() { git -c user.name=example -c user.email=example@example.com commit -q "$@"; }
git init -q; git add -A; commit -m "Start the shop app"
# show <command>: prints the command after a prompt, then runs exactly that text.
show() { printf '\n$ %s\n' "$1"; eval "$1"; }

# Three agents start a heavy job at the same moment. Two slots: the third waits in line.
show 'dotime-queue run --label "shop-app: tests" -- npm test > agent-1.log 2>&1 &'
sleep 0.4
show 'dotime-queue run --label "shop-app: build" -- npm run build > agent-2.log 2>&1 &'
sleep 0.4
show 'dotime-queue run --label "shop-app: lint" -- npm run lint > agent-3.log 2>&1 &'
sleep 1.2
show 'dotime-queue status'
wait
show 'cat agent-3.log'

# The same check on the same commit: it already passed, so it is not run again.
show 'dotime-queue run --label "shop-app: tests" -- npm test; echo "exit code: $?"'

# A change breaks the test: the run fails with the test's own exit code, and the failure is counted by reason.
sed 's/2 + 3, 5/2 + 3, 6/' test/cart.test.mjs > cart.tmp && mv cart.tmp test/cart.test.mjs
commit -am "Change the cart sum"
show 'dotime-queue run --label "shop-app: tests" -- npm test > agent-1.log 2>&1; echo "exit code: $?"'
show 'grep -E "^not ok|^# (pass|fail) " agent-1.log'
show 'dotime-queue reasons'
