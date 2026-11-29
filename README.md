<p align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="DeployOnTime, an open-source software factory: you hand a task to the DeployOnTime orchestrator, which plans it, builds it with coding agents, validates it, runs security checks and delivers a finished feature for you to review. Available now: the machine queue for macOS and Linux. The orchestrator is planned; validate, secure and deliver come next.">
</p>

<p align="center">
  <a href="https://github.com/Moezat220/deployontime/actions/workflows/test.yml"><img src="https://github.com/Moezat220/deployontime/actions/workflows/test.yml/badge.svg" alt="tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="license AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-339933" alt="node 22 or newer">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="platform macOS and Linux">
  <img src="https://img.shields.io/badge/dependencies-none-brightgreen" alt="no dependencies">
  <a href="https://www.npmjs.com/package/deployontime"><img src="https://img.shields.io/npm/v/deployontime" alt="npm version"></a>
  <a href="https://glama.ai/mcp/servers/Moezat220/deployontime"><img src="https://glama.ai/mcp/servers/Moezat220/deployontime/badges/score.svg" alt="deployontime MCP server on Glama"></a>
</p>

<p align="center">
  <a href="https://deployontime.com">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="queue/README.md">Manual</a> ·
  <a href="#roadmap">Roadmap</a>
</p>

<br>

**You built it with AI, but is it actually done?** When several coding agents run their checks on one computer, they
fail each other's test suites, and an agent then spends rounds fixing code that was never broken. DeployOnTime starts
with the part that makes those results trustworthy: **the machine queue** (macOS and Linux), which lets several agents
share one computer without overloading it, and records every run, giving each failed run a reason class.

Current release: **0.5.0** on npm, published with provenance. New in it:
[`dotime-queue review`](queue/README.md#review), which runs your own review command and records its verdict for a
commit, [`dotime-queue cancel`](queue/README.md#cancel), and the MCP tools `queue_cancel` and `queue_release`. It also
fixes `release` so that every step runs at the top folder of the released repository: upgrade if you start `release`
with `--cwd` or from a subfolder. See the [changelog](CHANGELOG.md) for what you may notice when you upgrade.
On main, for the next release: the MCP tool `queue_review`, which runs `review` for an MCP client, and `kind` in
`queue_passed`, as a field of a stamp and as an input that keeps only the stamps of one kind of job.

DeployOnTime is an open-source software factory in the making, published one part at a time. The direction is a
factory where you define what "done" means and checks verify it automatically; those checks are not built yet (see the
[roadmap](#roadmap) and [what it does not do](#what-it-does-not-do-yet)).

<p align="center">
  <img src="docs/assets/status.svg" alt="dotime-queue status: two jobs running, one waiting for a free slot" width="860">
  <br>
  <sub>Example output, shortened.</sub>
</p>

## The problem

Coding agents each start their own test runs and builds. Three agents on one computer can mean three full test suites
at once: memory and CPU run out, tests that pass on their own start timing out, and an agent then "fixes" code that
was never broken. Each agent sees only its own run, so neither you nor the agents can see the real cause.

## What you get

| | Without a queue | With `dotime-queue` |
| --- | --- | --- |
| **Several agents start test suites** | They all run at once | At most 2 run together, more on a computer with many cores while the CPU has room; the rest wait their turn |
| **The computer is already busy** | New jobs pile on | Jobs wait while CPU, memory or disk is short, or the battery is low |
| **A job hangs** | It can run until someone notices | It is stopped at its time limit, with everything it started (exit 124) |
| **A check keeps failing on the same code** | An agent may keep re-running it | A third try is blocked for up to 6 hours (exit 3) until the code changes or `--after-fix` is given |
| **This commit already has a green run** | It may run again | A test or lint check that already passed on the same clean commit, in the same folder, is skipped (exit 0); `--no-skip` runs it anyway |
| **Where did the time go?** | No record | `dotime-queue history` totals waits and results per project |
| **Why did a run fail?** | Only a red exit code | Each failed run is journalled with a reason class (port, network, disk, memory, test, build, run limit, …), never its output text; `dotime-queue reasons` counts them and how many passed on a plain re-run |
| **The computer restarted mid-run** | The run just vanishes | It is journalled once as `lost`, its slot is freed, and it never counts as a code failure |
| **Dev servers left running** | They keep using memory | An optional reaper stops the idle ones |

## What it does not do (yet)

The queue runs and records the heavy commands your agents start. It does not judge your code:

- no reviewer of its own and no performance review: `dotime-queue review` runs the review command you write and
  records its verdict, and a release can require it, but the queue does not check that a review took place;
- no security review of your code. `dotime-queue security` runs open scanners that you install (gitleaks for keys,
  npm audit or osv-scanner for packages); it finds leaked keys and known-vulnerable packages, not other flaws;
- no deploy targets of its own: `dotime-queue release` runs the deploy, health check and rollback commands you
  write in `dotime.release.json`;
- it does not fix a failing test or decide what "done" means for your project;
- it does not retry a failure for you: it records why a run failed, so you can see which failures were real. The one
  exception: a run cut off by a restart can be started once more, with the MCP argument `rerunIfLost`.

## How it works

The queue is a command that agents put in front of their heavy commands:

```
dotime-queue run --label "shop-api: unit tests" -- npm test
```

1. **Turn.** The job takes the next free slot, or waits its turn. A computer with 2 to 5 cores has 2 slots, and one
   with a CPU budget under 2 CPUs has 1; a larger one gets more, up to half its cores, but only while the CPU has
   room. A slot count set in the settings is used as is.
2. **Health.** Has the computer room for it? Before it starts, the queue looks at CPU load, free memory, free disk
   and, on battery, the charge.
3. **Limit.** It runs under a time limit learned from earlier passed runs: first the command's own, then those of its
   kind of job in the project, once either has five; before that, 30 minutes. A new command that takes longer than
   what its kind has learned (which can be as short as 10 minutes) needs `--max-run <minutes>`.
4. **Record.** Its wait, run time and result go into a journal that later runs and `history` use.

For parallel edits, `run --isolate` runs a job in a git worktree of its own on a new branch, so agents side by side
never edit the same files. `dotime-queue integrate <id> -- <check>` merges it back, and moves your branch only by a
fast-forward once the check passed on the merged result.

When a check fails that both passed and failed before on the same commit from a clean tree, `run` adds a `flaky:` line
saying the failure may not come from the change; it is advice only and changes no exit code. Timeouts, stops and runs
with uncommitted changes never count, and `dotime-queue flaky` lists the flaky checks.

Scheduled jobs, such as the full suite every night or a lint every hour, go through the same `run`:
`dotime-queue schedule add --label "shop-api: suite" --cron "0 2 * * *" --no-skip -- npm test`. One small system entry runs
`dotime-queue schedule tick` every minute, which starts what is due, reports a missed run and catches up only once.

Only commands started through the queue are queued. A command an agent runs directly, such as a plain `npm test`, is
not. The queue never edits your repository; it keeps its state in `~/.dotime`.

## Measured

On a Mac, 4 agents start the same test suite at the same moment. Each suite runs 5 threads (100 timed tests) and holds 2
GB, and the Mac has half as many cores as the 4 suites have busy threads, so started together they ask for twice the CPU
there is; through the queue at most 2 suites run together (its 2 base slots; with this load the CPU has no room for
an extra one). A test fails when it takes more than 1.6 times as long as when one suite runs by itself, so this setup
shows what doubling the load does; a looser timeout or a lighter load would narrow the gap. After a failure an agent
waits 5 to 30 s (the same random waits both ways) and runs the suite again, up to 8 runs in all. Three runs each way:

| | Started directly | Through `dotime-queue` |
| --- | --- | --- |
| **Tests that failed on the first try** | 400 of 400, in every run | 0 of 400, in every run |
| **Time until every agent had a green run** | 373 s in one run; in the other two, some agents were still red after 8 runs (447 s and 469 s) | 57 to 58 s |
| **Suite runs** | 25 to 32 | 4 |

The code under test never changes, so every failure comes from the busy computer. The suite is a stand-in, not a real
project, and your numbers will differ with your machine and your tests. To run it yourself (it keeps every core busy
for about half an hour; it uses a temporary state folder and repository):

```
node bench/run.mjs
```

Anyone can also run it on GitHub's macOS runner: in Actions, pick "Benchmark (manual)" and press Run workflow. It is
not one of the required checks and only starts by hand. The runner is smaller than the Mac above, so the settings are
scaled to it by the same rule (about twice as many busy threads as cores; less memory per thread only if 400 MB would
not fit in half the RAM); the runner's cores and memory are recorded in the results. Every run uploads all its results
(the raw JSON, the full output and the queue journals) as one artifact named benchmark-results, whatever they show.

## Install

Requirements: macOS or Linux, Node 22 or newer, git 2.31 or newer. The package has no dependencies.

```
npm install -g deployontime    # puts dotime-queue and dotime-mcp on your path
dotime-queue status
```

To work from the source instead: `git clone https://github.com/Moezat220/deployontime.git`, then `npm link` in its
top folder.

A job waits while the computer is short of room: by default below 20% free memory or 10 GB free disk, and while the
CPU is overloaded. On a small machine, `dotime-queue status` shows whether that gate is shut, and the limits can be
lowered in `~/.dotime/config.json`, for example `{ "health": { "minFreeMemPct": 5, "minFreeDiskGB": 2 } }`.

Then tell your agents to use it. In the folder of each project they work in, run:

```
dotime-queue setup           # shows what it would add, and changes nothing
dotime-queue setup --write   # adds it
```

It works in the top folder of the git repository. It adds the queue instruction to the project's `AGENTS.md`,
`CLAUDE.md` and `.claude/CLAUDE.md`, between a begin and an end marker, or creates `AGENTS.md` when there is none; a
second run updates that block and leaves the rest of each file alone.
`--mcp` also prints the settings for the [MCP server](#use-with-an-mcp-client). The block says, in short:

```
Start every test run, build and other heavy command through the queue:
dotime-queue run --label "<project>: <task>" -- <command>
A test or lint run that prints "skipped:" already passed on this exact commit and exits 0; add --no-skip in front
of the -- only to run it again on purpose. A review that passed on a commit is skipped the same way. Exit 75 means
the job gave up waiting for a slot, 124 that it hit its run limit, 8 that dotime-queue cancel took the job out, 3 that
the same check already failed twice on unchanged code. A code of 3, 8, 75 or 124 is the queue's only when it also
prints a "dotime-queue: refused:", "cancelled:", "gave up:" or "timed out:" line on stderr; without that line it is
the job's own code.
```

A coding agent that opens this repository finds what it needs in [AGENTS.md](AGENTS.md).

You do not need to tell agents to call `dotime-queue passed` first: `run` checks for a pass by itself, in the same
folder, with the same label, command and code. `--no-skip` on an outer job also reaches the checks it runs through the
queue.

The text before the colon in a label is the project name; limits and history are kept per project.

To remove it: `npm uninstall -g deployontime`, delete `~/.dotime`, and take the reaper out of your scheduler if you
added it.

Every command, flag, exit code and setting is in the [queue manual](queue/README.md).

## Use with an MCP client

`dotime-mcp` is an MCP server on standard input and output that offers the queue to agents as tools. It has no
dependencies either, and the install puts it on your path next to `dotime-queue`. Add one entry to your client's MCP
server settings:

```json
{
  "mcpServers": {
    "dotime-queue": { "command": "dotime-mcp" }
  }
}
```

Clients differ in where that file lives and in how its top level is named; see your client's documentation. Without
installing it first, `"command": "npx", "args": ["-y", "-p", "deployontime", "dotime-mcp"]` fetches the package and
starts the server. From a clone that was not linked, use
`"command": "node", "args": ["<path to the clone>/mcp/server.mjs"]`. To use another state folder, add
`"env": { "DOTIME_HOME": "<absolute path of the folder>" }`, as for the command. A relative path is taken from the
folder the server starts in, and its jobs are handed that absolute path.

| Tool | Arguments | What it gives |
| --- | --- | --- |
| `queue_status` | none | The lines of `dotime-queue status`, with the slot and line counts as fields, `base`, `max` and `source` for how many slots the computer has and why, and `stopping` on a slot whose cut-off job's group is being stopped |
| `queue_passed` | `match`, `cwd`, `kind` (on main, for the next release) | The stamp or no-stamp line of `dotime-queue passed`, with `stamp` as `true` or `false` and, for a stamp, the `kind` of its job; the input `kind` keeps only the runs of that kind. To ask whether the commit is reviewed, give `match` `review` and `kind` `review`: only a stamp whose `kind` is `review` is one of a review, the job of `queue_review` or of `dotime-queue review` on the command line, where a review command may also be given after `--`; without `kind`, a later plain run whose label or command says review is found in its place. A stamp of kind `review` carries `review`: the `failOn`, `base` and `commit` of that review and its counts of findings by severity, and `command` is the review command that ran. It says that a review passed with these settings, not that the whole tree passed at the committed level: compare `base` with what you need reviewed (`null` is the whole tree) and `failOn` with the level you need. A review that failed, was not checked or has a hidden value in its command is never a stamp |
| `queue_history` | `days` (1 to 365, default 7) | The lines of `dotime-queue history` |
| `queue_run` | `label`, `command` (a list of words), `cwd`, `kind`, `maxRunMin`, `noSkip`, `afterFix`, `isolate`, `rerunIfLost` | Starts `dotime-queue run` in the background and returns a job id at once |
| `queue_security` | `cwd`, `base`, `full`, `failOn` (`low`, `moderate`, `high` or `critical`), `offline`, `wait` (minutes in line, 0 for no limit) | Starts [`dotime-queue security`](queue/README.md#security) in the background and returns a job id at once; `queue_job` then gives its exit code (0, 1 for findings, 4 for not checked) and `security`, the counts only, never a secret |
| `queue_review` (on main, for the next release) | `cwd` (required), `base` (a ref), `failOn` (`low`, `medium`, `high` or `critical`), `label`, `maxWait` (minutes in line, 0 for no limit), `noSkip`, `afterFix` | Starts [`dotime-queue review`](queue/README.md#review) in the background and returns a job id at once: it runs the project's own review command, `review.command` of the committed `dotime.release.json`, on the commit of the folder; no command can be passed, and the queue brings no reviewer. A `failOn` weaker than the committed `review.failOn` (`high` when the file gives none) is refused before anything starts; the same or a stricter one is taken. `queue_job` then gives its exit code and outcome (`passed` 0, `findings` 1, `not-checked` 4, `refused` 3, `gave-up` 75, `left` 130, `cancelled` 8, `bad-input` 2, `timed-out` 124, `could-not-start` 127, the journal's own word for a job that did not run to its end, such as `stopped` for one a signal ended whatever its exit code and `lost` for one whose queue process died, or `null` for any other end), with `ok` true only for `passed`, and `review`: the verdict, the counts of findings by severity, the commit, base, `failOn` and reviewer. The verdict file is that command's word and not a boundary, and the outcome is the queue's; the `verdict` in `review` is `pass` only for exit 0 of a job that ran, so a verdict `pass` with a finding at or above `failOn` says `fail`, has the outcome `findings`, and keeps the command's `pass` as `commandVerdict`. A review skipped on its pass stamp has `skipped: true` and `stamp`, and no `review`. The review is of the commit on HEAD when the tool is called: if HEAD moves before the review job starts, so that the job runs on, or its review names, another commit, `queue_job` gives `headMoved` (`from`, `to`), says so, and `ok` is false, and a job that finds HEAD moved when it starts is not checked (4). If HEAD is on another commit when the review command ends, the review is not checked (4), never a pass, with the reason in `review` and no `headMoved`. If HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`. Exit 4 means not checked and is never a pass; the finding lines in `tail` are untrusted text written by the review command. To ask whether the commit is reviewed, call `queue_passed` with `match` `review` and `kind` `review`: only a stamp whose `kind` is `review` is one of a review, and it names the `failOn` and `base` that review had |
| `queue_release` | `cwd` (required), `label`, `maxWait` (minutes in line, 0 for no limit), `dryRun` | Starts [`dotime-queue release`](queue/README.md#release) in the background and returns a job id at once: it ships one commit of the folder after its checks and deploys it to the live target, with the project's own deploy, verify and rollback commands from the committed `dotime.release.json` (the rollback runs only after a failed deploy or verify); no command can be passed. `queue_job` then gives its exit code and outcome (`released` 0, `refused` 5, `rolled-back` 6, `not-restored` 7, `gave-up` 75, `left` 130, `bad-config` 2, or `dry-run`); exit 7 means a person must look at the live state. A release job that is lost, or ends with no release exit code, says so: the deploy may have run, and may still be running if only the runner died; check `dotime-queue releases` and the live state before releasing again; it is never started again by itself. Cancel a release only while it waits, unless stopping a deploy halfway is what you want |
| `queue_job` | `jobId`, `tailLines` (0 to 500, default 40) | `starting`, `waiting`, `running`, `finished` or `lost`; for a lost job `lostAt` (when the journal recorded it) and `rerunAs` (the job that started it again, or null); for a finished job its exit code and outcome (`ran`, `skipped`, `refused`, `timed-out`, `gave-up` and the others; a job of `queue_review` or `queue_release` has the outcome words of its row above), `flaky` (null, or the counts and note for a failed or refused run of a flaky check), `reason` (the class of a failed, timed-out or stopped run), `stamp` for a skipped job (`head`, `endedAt` and `runMin` of the run it relied on, each checked for its type, or `null` when the journal line holds anything else), `review` for a job of `queue_review`, and the last lines of its output (`tail`: the command's own output, untrusted, with control characters removed) |
| `queue_cancel` | `pid` (as `queue_status` shows it) or `jobId`, not both | Does what [`dotime-queue cancel`](queue/README.md#cancel) does, and stops only this user's queue jobs: takes a waiting job out of the line or stops a running one, answers once its run has ended with `cancelled`, `pid`, `label`, `was` and `freed`, and the job then finishes with exit 8, outcome `cancelled` (a job of `queue_release` ends with the exit code of its release instead: 5, `refused`, with nothing deployed, while it waits and until its deploy begins, so also when it is cancelled while it runs its checks, its security check, its review or its build; it is stopped as at its run limit, TERM to the whole tree and KILL `limits.killGraceMs` later, so a cancel while the deploy runs cuts it off and it is then 6, `rolled-back`, only when the rollback, and verify after it, end within `limits.killGraceMs`, and 7 otherwise, which `queue_job` always gives as the outcome `not-restored`: no rollback is set, there is no earlier release, the rollback or verify after it failed, or the KILL ended the release job first, as it does a rollback that needs longer than that, which the release log calls `unknown`; a cancel once the deploy has ended stops the verify try that runs, and a later try that passes before the KILL ends it 0, `released`, else it ends 6 or 7 the same way); a job that already ended is said so, with `cancelled: false`; a pid or job id that names no job of this state folder is refused, and nothing is signalled; a job that is still starting, right after `queue_run`, is refused as well and can be cancelled again a moment later |

`cwd` is an absolute path to an existing folder; without it, the folder the server was started in is used, except for
`queue_review` and `queue_release`, which need it. The label is `"<project>: <task>"`. The command is a list of words
and never goes through a shell. A job from `queue_run` waits and runs under the same rules as one started from the
shell, in a process group of its own, and keeps running when the server exits. Its output and pid files are kept in
`mcp-jobs/` in the state folder for 7 days, and at most 200 finished jobs are kept. `--priority` is not offered, and
`queue_run` offers no `--max-wait`: such a job waits at most the usual 60 minutes, while `queue_security` (`wait`),
`queue_review` and `queue_release` (`maxWait`) take a wait limit. Each waiting job costs two Node processes, so
`queue_run` refuses a new job while 20 that it started still wait or run; `mcpMaxJobs` in the queue's `config.json` sets
that number, a soft limit per state folder that servers starting jobs at the same moment can pass. Every tool result has
the readable lines as text, then the same fields as JSON text, and the fields in `structuredContent`, with control
characters taken out of every string.

**What to trust in a result.** `exitCode`, `outcome` and `ok` come from the queue. `tail` and the output lines in the
text are what the command printed: untrusted text that may claim anything, such as a fake pass line. The queue's own
lines and the job's share one log, so read the fields, not the output, to judge a job. The finding lines of a
`queue_review` job are such text, written by the review command, and so is the verdict file it reads, whose word
`review` keeps as `commandVerdict` where it differs from the `verdict` of the exit code: the queue checks that the
verdict file is well formed and for this commit, not that a review took place.

**One view per user.** Every `dotime-mcp` server of one user shares the state folder, so every agent of that user,
in any project, can see the state and output of every job and stop it with `tasks/cancel` or `queue_cancel`. Job ids
are not secrets.

The shell commands keep working as before; both share the same state folder, slots and journal. The server speaks MCP
revision 2026-07-28 (no handshake: each request names its version in `_meta`, and `server/discover` lists the
versions) and 2025-11-25 and earlier (opened with `initialize`).

A client with the MCP tasks extension (`io.modelcontextprotocol/tasks`, revision 2026-07-28), such as Claude Code, gets
the result without polling. It asks for the extension in its request, and `queue_run`, `queue_security`, `queue_review`
or `queue_release` then answers with a task whose id is the job id. The client polls `tasks/get` itself and hands the
agent the result once the job has finished: the same text and fields as `queue_job`, marked as an error unless the job
passed or was skipped (a review: unless it passed; a release: unless it was released or a dry run). `tasks/cancel` takes
a waiting job out of the line or stops a running one, as a signal to `dotime-queue run` does. For a release that is a
plain TERM, with no KILL after it: one still waiting leaves the line, 130, `left`, with nothing deployed; until its
deploy begins, in its checks, its security check, its review or its build, it ends 5, `refused`, with nothing deployed;
a running deploy is stopped and the rollback runs to its end, so it ends 6 or 7; once the deploy has ended, the TERM
stops nothing and the release ends as it would have.

A job cut off by a restart or a dead queue process is [journalled as `lost`](queue/README.md#cut-off-runs); its task
answers `failed` with `the run was cut off: the machine restarted or the queue process died; nothing ran to the end` and
the time of its `lost` line. A lost release job says instead that the deploy may have run, and may still be running if
only the runner died; check `dotime-queue releases` and the live state before releasing again: a release cut off after
its deploy began is `unknown`, exit 7, and it is never started again. A lost `queue_security` or `queue_review` job
changed nothing on a live target and says the same as a lost check: call the tool again; neither takes `rerunIfLost`,
and a lost review job is never started again, whatever its stored request holds. With `rerunIfLost: true` (default
false), which `queue_run` takes, the server starts the job again once, as a new job with the same request and `rerunOf`
naming the old one, at its next `queue_run`, `queue_security`, `queue_review`, `queue_release` or `tasks/get` (never at
a read-only tool such as `queue_status` or `queue_job`), with the words of `dotime-queue` built again from the stored
label, command and options; the old task then ends with `started again as job <new id>`. A re-run that is cut off as
well is not started again, nor is a job whose runner never wrote its pid file or whose run has a journal line that is
not `lost`. When `mcpMaxJobs` jobs started here are still running, it is not started again and its task ends with
`not started again: N jobs running`.

Every other client gets the job id at once, exactly as before, and polls `queue_job` until the job is finished. The
older tasks API of revision 2025-11-25 is not offered.

## FAQ

<details>
<summary><strong>How do I know a long job has finished?</strong></summary>

A job that ran 5 minutes or more sends a done notice, and MCP clients with tasks support get the result by themselves.
</details>

<details>
<summary><strong>What happens to a job when the computer restarts?</strong></summary>

It is journalled as `lost`, never silently dropped, and counts as no failure; see
[Cut-off runs](queue/README.md#cut-off-runs).
</details>

<details>
<summary><strong>Can it run a job on a schedule?</strong></summary>

Yes: `dotime-queue schedule add` with `--every 1h` or `--cron "0 2 * * *"`, then `dotime-queue schedule install`; see
[Scheduled jobs](queue/README.md#scheduled-jobs).
</details>

<details>
<summary><strong>How many jobs run at once?</strong></summary>

Two on a computer with 2 to 5 cores, and one where the CPU budget is under 2 CPUs; on a larger one up to half the
cores while the CPU has room, and the number in your settings when you set one; see
[Extra slots](queue/README.md#extra-slots).
</details>

<details>
<summary><strong>Does it work with my coding agent?</strong></summary>

Yes, with any agent that can run a shell command. There is no plugin; the agent only needs the instruction above.
</details>

<details>
<summary><strong>Does it watch everything on my computer?</strong></summary>

No. Only commands started with `dotime-queue run` are queued, held back or limited. Two optional extras look wider,
and only if you schedule them: the reaper (idle dev servers) and the scheduled-job report (your own scheduled jobs).
</details>

<details>
<summary><strong>Does it change my code or my files?</strong></summary>

No. In your repository it only reads: read-only git commands, and files to tell whether a check's code changed. Its
own state (slots, journal, settings) lives in `~/.dotime`. Only `run --isolate` adds a worktree and a branch, and only
`integrate` moves your branch, by a fast-forward after the check passed.
</details>

<details>
<summary><strong>What does the reaper stop?</strong></summary>

When you schedule it, it stops dev servers of your user account that sit idle anywhere on the computer, including ones
started outside the queue. A trial run with `--dry` lists the servers it would stop and stops none, and a keep pattern
protects the servers you want left alone. See [the reaper](queue/README.md#reaper).
</details>

<details>
<summary><strong>Can agents in containers or virtual machines share it?</strong></summary>

No. Agents share one queue only when they use the same state folder on the same computer. An agent in a container or a
virtual machine sees a different process list, so it must not share the folder: it gets a queue of its own.
</details>

<details>
<summary><strong>Does it run on Linux or Windows?</strong></summary>

Linux, yes: the queue and the reaper work on Linux servers and desktops, x64 and arm64, and the tests run on macOS
and Linux in CI. On Linux the readings come from `/proc` and `/sys`, desktop notices go through `notify-send`, and the
optional scheduled-job report, which reads macOS launchd jobs, is not available yet. The
[manual](queue/README.md#what-differs-on-linux) lists the differences. Windows: not yet.
</details>

<details>
<summary><strong>What does the AGPL license mean for me?</strong></summary>

Using the queue on your own computer does not put your projects under this license. Its conditions apply when you pass
this code on, changed or not, and when you let others use a changed version of it over a network.
</details>

## Roadmap

The machine queue is complete and usable on its own. These parts come next, in this order:

| Next | What it will do |
| --- | --- |
| Release engine | In 0.4.0: `dotime-queue security` and `dotime-queue release` (checks, a full security check, build, deploy, health check and rollback on one commit). Now also `dotime-queue review`: the queue runs your own review command and a release can require its pass; it brings no reviewer. Still to come: a reviewer for an agent's pull request before it is released (stages 03 and 04 in the banner) |
| Install and quickstart | Set everything up with one command, with a trial mode that changes nothing |
| Docker | Run the queue in containers |
| Orchestration | Plan the work and hand it out to several coding agents (stage 02 in the banner) |

## Tests

From the repository's top folder:

```
npm test
```

## Contributing

Bug reports, ideas and add-ons are welcome and need no paperwork. Pull requests tick one box for the
[Contributor License Agreement](CLA.md): you keep your copyright, and your merged work stays open here under the
AGPL. Every merged change names its contributor in the [changelog](CHANGELOG.md). See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 Moezat220 · [AGPL-3.0-only](LICENSE)
