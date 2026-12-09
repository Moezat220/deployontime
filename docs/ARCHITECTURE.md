# Architecture of the machine queue

When several coding agents run their checks on one computer, they fail each other's test suites, and an agent then
spends rounds fixing code that was never broken. The machine queue lets several agents share one computer without
overloading it, and records every run, giving each failed run a reason class.

## One job, end to end

```mermaid
flowchart TD
    agents["Coding agents"] --> cli["dotime-queue (queue/cli.mjs)"]
    clients["MCP clients"] --> mcp["dotime-mcp (mcp/server.mjs)"]
    mcp -->|"queue_run, queue_security, queue_review, queue_release"| runner["mcp/runner.mjs, detached"]
    runner --> cli
    cli --> plan["Plan: limit, refusal, pass stamp (run-plan.mjs)"]
    plan --> line["Waiting line: ~/.dotime/line/"]
    line --> slots["Slots: ~/.dotime/slots/ (capacity.mjs, gate.mjs)"]
    slots --> gate["Health gate: load, memory, disk, battery (health.mjs)"]
    gate --> job["Job runner: own process group, time limit, job-wrapper.mjs"]
    job --> journal[("~/.dotime/journal.jsonl")]
    slots -.->|"holder gone"| lost["lost/ claim, one lost line (lost.mjs)"]
    lost --> journal
    journal --> history["history"]
    journal --> reasons["reasons (reasons.mjs)"]
    journal --> flaky["flaky (flaky.mjs)"]
    journal --> stamps["Pass stamps: a later run skips"]
    journal --> learned["Run limits and the repeated-failure stop"]
    mcp -.->|"read tools"| journal
```

1. `cli.mjs` reads the words; `planJob` in `run-plan.mjs` sets the limit (`limits.mjs`) or refuses (`failstop.mjs`), and
   `skipFor` looks for a pass stamp (`journal.mjs`).
2. `waitForSlot` in `run-wait.mjs` joins `line/` and takes a file in `slots/` (`slots.mjs`) once `gate.mjs`,
   `capacity.mjs` and `health.mjs` let it; `wake.mjs` ends the wait early when those folders change.
3. `runJob` in `run-job.mjs` starts `job-wrapper.mjs` detached, in a process group of its own, and stops the group at
   the limit.
4. After a failure the wrapper sends a reason class from `failreason.mjs`, never the output.
5. `journal.mjs` adds one line to `journal.jsonl`; `history`, `reasons`, `flaky`, the run limits and later pass
   stamps read it back through `journal-window.mjs`.

## Design decisions

### 1. One queue per user and per computer, in plain files

- **Decision.** All state lives in one folder, `~/.dotime`, or the folder `DOTIME_HOME` names. Slots and the line
  are small JSON files; a slot is claimed with a hard link, and every file is written under a temporary name and then
  moved into place. No queue process keeps running for scheduled jobs: a system entry starts the tick. The folder
  is made private (mode 700), and a folder of another user is not used.
- **Why.** Unrelated processes can share the files without a server.
- **What it costs.** The queue tells a live job by its process id, so only processes that see one process list may
  share a folder. A container, a virtual machine or a second computer gets a queue of its own. Scheduled jobs need
  one system entry that starts the tick every minute. A cut-off run is found only when a queue command next looks.
- **Where.** `settings.mjs` (`paths`), `slots.mjs`, `statedir.mjs`. Manual: the "State folder" paragraph at the top,
  and "Files in the state folder".

### 2. No dependencies

- **Decision.** The package has no dependencies: plain JavaScript ESM on Node's own modules, with no build step. The
  MCP server speaks JSON-RPC 2.0 written by hand, with no SDK.
- **Why.** The repository's rules require it (`AGENTS.md`). The docs give no further reason.
- **What it costs.** The MCP protocol is code of this repository: the server serves two styles of it side by side,
  revision 2026-07-28, which has no handshake, and 2025-11-25 and earlier, which open with `initialize`.
- **Where.** `package.json`, `mcp/server.mjs`. Manual: "Install".

### 3. How many jobs run at once

- **Decision.** There are 2 base slots by default (`slots`). While `slots` is not set and the CPU budget is under 2
  CPUs, the base is 1. With neither `slots` nor `maxSlots` set, the most is half the cores, at least 2; a computer
  with 2 to 5 cores therefore has no extra slots. An extra slot is given only while the live CPU reading is below
  `extraSlotCpuPct` (60) percent and no job started in the last `extraSlotSettleSec` (5) seconds. A `maxSlots` set
  by hand sets the most; a `slots` set by hand without `maxSlots` is used as is and gets no extra slots.
- **Why.** On one many-core computer, a fixed higher count made heavy work 2 to 3 times slower, and a fixed 2 left
  cores idle with light work (`bench/slots.mjs`).
- **What it costs.** A job keeps its extra slot until it ends, also when the CPU gets busy later. With no CPU reading
  there is no extra slot. The control group's CPU limit is read only at the top of `/sys/fs/cgroup`; elsewhere, or in
  a container limited some other way, set `slots` by hand.
- **Where.** `capacity.mjs`, `gate.mjs`, `settings.mjs`. Manual: "Extra slots".

### 4. The health gate

- **Decision.** A job starts only while the computer has room. It is held while the 1-minute load is above
  `health.loadPerCore` (1.0) per core and the CPU is at least `health.busyCpuPct` (90) percent busy, while free memory
  is below `health.minFreeMemPct` (20), while free disk is below `health.minFreeDiskGB` (10 GB), or while it runs on a
  battery at or below `health.minBatteryPct` (15). The gate holds every job that takes a slot, base or extra, with
  `--priority` too. A nested run is the one exception: its outer job was already let through. Without a CPU
  reading, a load above its limit holds the job on its own.
- **Why.** On a busy computer, tests that pass on their own start timing out. The load lags behind, so a high load
  holds a job only while the CPU is also busy now.
- **What it costs.** The gate is checked only before a job starts; a running job is never stopped because the
  computer got busy. A reading that cannot be taken is left out and protects nothing until it can be read again. A
  held job gives up after `maxWaitMin` (60) minutes with exit 75.
- **Where.** `health.mjs`, `gate.mjs`, `run-wait.mjs` (`waitForSlot`, `waitForPlace`). Manual: "Health gate".

### 5. Time limits learned from earlier passed runs

- **Decision.** A job runs under a limit taken from passed runs of its project in the last `limits.windowDays` (14)
  days, unless `--max-run` gives one or it is a `debug` job, which gets `limits.debugMin` (15) minutes.
  With `limits.minSamples` (5) passed runs of the same command, the limit is `limits.p90Factor` (1.5) times their
  90th percentile; else the same over the job's kind; else `limits.defaultMin` (30) minutes. A measured limit
  is at least `limits.floorMin` (10) minutes. At the limit the whole process group gets TERM, and KILL
  `limits.killGraceMs` (10 seconds) later; `run` exits 124.
- **Why.** A job that hangs would otherwise run until someone notices.
- **What it costs.** A command that needs more than 30 minutes is stopped every time until it has history, and a
  stopped run never builds that history: give it `--max-run`. Many quick partial runs of one command can pull the
  limit of its full run down.
- **Where.** `limits.mjs`, `run.mjs`, `job-wrapper.mjs`. Manual: "Run limits".

### 6. The block of a third try on unchanged code

- **Decision.** When the same check failed twice in a row within `limits.failWindowHours` (6) hours, on the same
  commit, code fingerprint and command, a third run is refused with exit 3 (111 with `DOTIME_EXIT_CODES=rare`).
  `--after-fix "<note>"` lets it through. Stopped runs and runs found not checked do not count.
- **Why.** Without it, an agent may keep re-running a check that keeps failing on the same code.
- **What it costs.** The fingerprint leaves out untracked files in output folders and untracked media, archive and
  log files. A fix that changes only such files counts as no change and needs `--after-fix`.
- **Where.** `failstop.mjs`, `fingerprint.mjs`. Manual: "Repeated failures".

### 7. Skipping a check that already passed (pass stamps)

- **Decision.** A `test`, `lint` or `review` job is skipped, with exit 0, when the same label and command passed in
  the same folder on this commit, from a clean tree, with the same fingerprint, the tree is still clean, and no run
  of it failed on that commit since. `--no-skip` runs it anyway. Never skipped: builds, deploys and every other
  kind; a guessed `test` or `lint` kind whose label or command also names a build or deploy; `security` and
  `release`, which never stamp; isolated runs; a command with a hidden secret value.
- **Why.** A check that already has a green run on this commit would otherwise run again.
- **What it costs.** Things outside git are not part of the check: files the command reads without naming them,
  installed packages in an ignored folder, tools, the environment and a live target. A test against a deployed site
  is skipped on the same commit even after a redeploy, unless it gets `--no-skip` or `--kind other`.
- **Where.** `journal.mjs` (`skipStamp`, `SKIPPABLE_KINDS`), `run-plan.mjs` (`skipFor`, `canSkip`). Manual: "Checks that
  already passed" under `run`.

### 8. Failure reason classes, never the output

- **Decision.** A failed, timed-out or stopped run gets one class in its journal line, such as `memory`, `port`,
  `test`, `build` or `run-limit`. After a non-zero exit, the job wrapper reads back at most the last 64 KB that the
  run added to its stdout or stderr file. It sends on only the class and a fixed sign word. The class changes no exit
  code, skip or stop.
- **Why.** The journal holds no output, so it holds no secret from it. `reasons` counts how many failures of each
  class passed on a re-run, so the value of a retry is measured before any retry is built.
- **What it costs.** Output that goes to a terminal or a pipe is never read; such a failure is class `unknown`.
- **Where.** `failreason.mjs`, `outputfile.mjs`, `job-wrapper.mjs`, `reasons.mjs`. Manual: "Failure reasons".

### 9. Lost jobs

- **Decision.** Once a job starts its command, `run` keeps the fields of its journal line in its slot file. When the
  machine or the queue process dies, the next queue command that finds the slot of a holder that is gone journals
  the run once, with outcome `lost`: `status`, a waiting `run`, the reaper, the schedule tick or the MCP server. A hard
  link into `lost/` decides which finder writes the line. Processes the job left in its group are stopped first.
- **Why.** A process cannot carry on from the middle, so the run is recorded instead and never vanishes.
- **What it costs.** The queue does not start a cut-off run again; only the MCP argument `rerunIfLost` does, once. A
  cut-off `release` may have deployed. A run cut off before its command started gets no line. A `lost` line counts in
  no failure rule.
- **Where.** `lost.mjs`, `slots.mjs`. Manual: "Cut-off runs".

### 10. Parallel edits: a worktree per job, integrated by fast-forward only

- **Decision.** `run --isolate` gives a job a git worktree in `~/.dotime/worktrees/` on a new branch
  `dotime/<label>-<id>`, from a clean tree. `integrate <id> -- <check>` merges that branch in a temporary worktree,
  runs the check there through the queue, and moves your branch only with `git merge --ff-only`.
- **Why.** Agents that work side by side in one checkout edit the same files.
- **What it costs.** A fresh worktree holds only what git tracks: no installed packages, no `.env`, no build output.
  Removing the job's worktree removes the untracked files in it. Of two `integrate` runs at the same time, the second
  must run again. A worktree is a separate folder, not a sandbox.
- **Where.** `worktree.mjs`, `integrate.mjs`. Manual: "Isolated runs".

### 11. How a waiting job learns that something changed

- **Decision.** A waiting job watches `slots/` and `line/`; a waiting nested run watches `places/`, `nested/` and
  `slots/`. A change wakes it for a look after 25 ms of quiet. Events that name a temporary file wake no one. The poll
  every `pollMs` (3000 ms) stays as the fallback.
- **Why.** The job looks again at once, not only when its poll time has passed.
- **What it costs.** A new health reading wakes no one, so a job held only by the health gate looks again at its next
  poll. A change the system does not report is also found only at the next poll.
- **Where.** `wake.mjs`, `run-wait.mjs`, `timer.mjs`. Manual: `run`, the paragraph on a waiting job.

### 12. What the queue deliberately does not do

- **Decision.** The queue runs and records heavy commands; it does not judge your code. It has no reviewer and no
  security review of its own, and no deploy targets. It does not fix a failing test, decide what "done" means, or
  retry a failure. It is cooperative: every process of your user can change its files.
- **Why.** It records why a run failed, so you can see which failures were real. The limits keep well-behaved agents
  from crowding the computer by mistake.
- **What it costs.** A cooperative queue is no wall between agents of one user: one that sets out to get around the
  limits is not held back. A command run without the queue, such as a plain `npm test`, is not queued.
- **Where.** `README.md`, "What it does not do (yet)"; `AGENTS.md`; the manual, "Settings"; `SECURITY.md`, "Trust
  boundary".

## Known limits and what comes next

Limits the docs state today:

- macOS and Linux only; Windows is not supported yet.
- Agents in a container or a virtual machine cannot share the host's queue.
- The scheduled-job report reads macOS launchd jobs only.
- The journal and the logs are never trimmed; delete or move them when they grow too large. A computer that starts
  fresh for every job, such as many CI runners, never has a history.
- At most 32 MB of the journal are read for one window; beyond that, no run is skipped on a pass stamp.

Next, in this order, from the Roadmap of [`README.md`](../README.md#roadmap):

| Next | What it will do |
| --- | --- |
| Release engine | Still to come: a reviewer for an agent's pull request before it is released |
| Install and quickstart | Set everything up with one command, with a trial mode that changes nothing |
| Docker | Run the queue in containers |
| Orchestration | Plan the work and hand it out to several coding agents |

## Where to read more

- [`README.md`](../README.md): what the queue is, install, and the MCP tools.
- [`queue/README.md`](../queue/README.md): the manual, with every command, flag, exit code and setting.
- [`AGENTS.md`](../AGENTS.md): the instructions for coding agents that open this repository.
- [`CHANGELOG.md`](../CHANGELOG.md): what changed in each release.
- [`bench/`](../bench/): the benchmarks behind the measured numbers.
