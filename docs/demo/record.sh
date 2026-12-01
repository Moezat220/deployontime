#!/bin/bash
# Records a real session of dotime-queue, for the demo in the README.
# It needs dotime-queue on the path. It works in a new temporary folder: a fresh state folder (DOTIME_HOME) and a
# small example project, so nothing of this computer's own queue shows. The folder is removed at the end.
# Not in the recording: making the example project (below, up to its first commit), and the waits, which print
# nothing: for a started job to show in status, and for the three jobs to end. From there on, every line after a
# "$" prompt is a command this script ran as shown, and every other line is what that command printed.
# Run it as: bash record.sh > demo.txt 2>&1
set -u
WORK=$(mktemp -d) || exit 1
trap 'rm -rf "$WORK"' EXIT
export DOTIME_HOME="$WORK/state"; P="$WORK/shop-app"
# Two slots, set in the settings, so the session reads the same on a small and on a large computer.
mkdir -p "$DOTIME_HOME"; printf '{ "slots": 2 }\n' > "$DOTIME_HOME/config.json"
mkdir -p "$P/test"; cd "$P" || exit 1
export GIT_AUTHOR_NAME=example GIT_AUTHOR_EMAIL=example@example.com
export GIT_COMMITTER_NAME=example GIT_COMMITTER_EMAIL=example@example.com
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
printf '*.log\n*.bak\n' > .gitignore
git init -q; git add -A; git commit -q -m "Start the shop app"
# show <command>: prints the command after a prompt, then runs exactly that text.
show() { printf '\n$ %s\n' "$1"; eval "$1"; }
# seen <label>: waits, without printing, until status lists the job, so the three start in the order shown.
seen() { for _ in $(seq 1 100); do dotime-queue status 2>/dev/null | grep -q "\"$1\"" && return 0; sleep 0.1; done; }

# Three agents start a heavy job one right after another. Two slots: the third waits in line.
show 'dotime-queue run --label "shop-app: tests" -- npm test > agent-1.log 2>&1 &'
seen "shop-app: tests"
show 'dotime-queue run --label "shop-app: build" -- npm run build > agent-2.log 2>&1 &'
seen "shop-app: build"
show 'dotime-queue run --label "shop-app: lint" -- npm run lint > agent-3.log 2>&1 &'
seen "shop-app: lint"
show 'dotime-queue status'
wait
show 'cat agent-3.log'

# The same check on the same commit: it already passed, so it is not run again.
show 'dotime-queue run --label "shop-app: tests" -- npm test; echo "exit code: $?"'

# A change breaks the test: the run fails with the test's own exit code, and the failure is counted by reason.
show "sed -i.bak 's/2 + 3, 5/2 + 3, 6/' test/cart.test.mjs"
show 'git commit -q -a -m "Change the cart sum"'
show 'dotime-queue run --label "shop-app: tests" -- npm test > agent-1.log 2>&1; echo "exit code: $?"'
show 'grep -E "^not ok|^# (pass|fail) " agent-1.log'
show 'dotime-queue reasons'
