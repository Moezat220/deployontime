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
  <a href="https://deployontime.com">Website</a> · <a href="#demo">Demo</a> · <a href="#install">Install</a> ·
  <a href="docs/how-it-works.md">How it works</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/HOW-THIS-WAS-BUILT.md">How this was built</a> · <a href="docs/faq.md">FAQ</a> · <a href="queue/README.md">Manual</a> · <a href="#roadmap">Roadmap</a>
</p>
<br>

**You built it with AI, but is it actually done?** When several coding agents run their checks on one computer, they
fail each other's test suites, and an agent then spends rounds fixing code that was never broken. DeployOnTime starts
with the part that makes those results trustworthy: **the machine queue** (macOS and Linux), which lets several agents
share one computer without overloading it, and records every run, giving each failed run a reason class.

Current release: **0.7.1** on npm, with provenance; its manual says when the queue writes in your repository. 0.7.0
starts waiting jobs as soon as a slot frees and fixes `release`, `cancel` and `queue_review`: [changelog](CHANGELOG.md).

DeployOnTime is an open-source software factory in the making, published one part at a time. The direction is a
factory where you define what "done" means and checks verify it automatically; those checks are not built yet (see the
[roadmap](#roadmap) and [what it does not do](#what-it-does-not-do-yet)).

<p align="center">
  <img src="docs/assets/status.svg" alt="dotime-queue status: two jobs running, one waiting for a free slot" width="860">
  <br><sub>Example output, shortened.</sub><br><br>
  <img src="docs/assets/dashboard-preview.png" width="860" alt="Preview of the coming live dashboard with example data">
  <br><sub>Coming next: the live dashboard, shown here with example data. It is not in the npm package yet; see the
  <a href="#roadmap">roadmap</a>.</sub>
</p>

## The problem

Coding agents each start their own test runs and builds. Three agents on one computer can mean three full test suites
at once: memory and CPU run out, tests that pass on their own start timing out, and an agent then "fixes" code that
was never broken. Each agent sees only its own run, so neither you nor the agents can see the real cause.

## Demo

Three agents start a heavy job one right after another in one project: tests, a build and a lint. The queue has two
slots, so the third job waits in line. The same check on the same commit is not run twice: it is skipped and exits 0.

```
$ dotime-queue run --label "shop-app: tests" -- npm test > agent-1.log 2>&1 &
$ dotime-queue run --label "shop-app: build" -- npm run build > agent-2.log 2>&1 &
$ dotime-queue run --label "shop-app: lint" -- npm run lint > agent-3.log 2>&1 &
$ dotime-queue status
slots: 2 of 2 taken, 1 waiting; 2, set in settings
running "shop-app: tests": pid 20822, kind test, 0 min so far, limit 30 min, 30 min left
running "shop-app: build": pid 21635, kind build, 0 min so far, limit 30 min, 30 min left
waiting 1 "shop-app: lint": pid 22585, 0 min so far
gate: shut; no free slot: 2 of 2 taken, by "shop-app: tests" and "shop-app: build"
...
$ dotime-queue run --label "shop-app: tests" -- npm test; echo "exit code: $?"
dotime-queue: skipped: "shop-app: tests" already passed on commit d308affd (0 min ago); --no-skip runs it anyway
exit code: 0
```

Recorded from a real session in a fresh state folder and a small example project. [record.sh](docs/demo/record.sh)
first makes that project; from there on every command it runs, apart from waits that print nothing, is in
[demo.txt](docs/demo/demo.txt), with the change that breaks the test, the failing run and its reason class.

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

On GitHub's macOS runner: [the benchmark on GitHub's runner](docs/how-it-works.md#the-benchmark-on-githubs-runner).

## Install

Requirements: macOS or Linux, Node 22 or newer, git 2.31 or newer. The package has no dependencies.

```
npm install -g deployontime    # puts dotime-queue and dotime-mcp on your path
dotime-queue status
```

Then tell your agents to use it. In the folder of each project they work in, run:

```
dotime-queue setup           # shows what it would add, and changes nothing
dotime-queue setup --write   # adds it
```

It adds this instruction to the project's agent files, between a begin and an end marker:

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

Working from a clone, the health limits, labels and how to remove it: [install notes](docs/install.md). Every
command, flag, exit code and setting is in the [queue manual](queue/README.md).

## What you get

| | Without a queue | With `dotime-queue` |
| --- | --- | --- |
| **Several agents start test suites** | They all run at once | At most 2 run together, more on a computer with many cores while the CPU has room; the rest wait their turn |
| **The computer is already busy** | New jobs pile on | Jobs wait while CPU, memory or disk is short, or the battery is low |
| **A job hangs** | It can run until someone notices | It is stopped at its time limit, with everything it started (exit 124) |
| **A check keeps failing on the same code** | An agent may keep re-running it | A third try is blocked for up to 6 hours (exit 3; 111 with `DOTIME_EXIT_CODES=rare`, the default from 0.8.0, see [exit codes](queue/README.md#rare-codes-for-refused-and-cancelled)) until the code changes or `--after-fix` is given |
| **This commit already has a green run** | It may run again | A test or lint check that already passed on the same clean commit, in the same folder, is skipped (exit 0); `--no-skip` runs it anyway |
| **Where did the time go?** | No record | `dotime-queue history` totals waits and results per project |
| **Why did a run fail?** | Only a red exit code | Each failed run is journalled with a reason class (port, network, disk, memory, test, build, run limit, …), never its output text; `dotime-queue reasons` counts them and how many passed on a plain re-run |
| **The computer restarted mid-run** | The run just vanishes | It is journalled once as `lost`, its slot is freed, and it never counts as a code failure |
| **Dev servers left running** | They keep using memory | An optional reaper stops the idle ones |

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

It offers nine tools: `queue_status`, `queue_passed`, `queue_history`, `queue_run`, `queue_security`, `queue_review`,
`queue_release`, `queue_job` and `queue_cancel`.

Client settings, each tool and its arguments (`rerunIfLost` too), tasks, protocol revisions: [MCP page](docs/mcp.md).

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

## Roadmap

The machine queue is complete and usable on its own. These parts come next, in this order:

| Next | What it will do |
| --- | --- |
| Release engine | In 0.4.0: `dotime-queue security` and `dotime-queue release` (checks, a full security check, build, deploy, health check and rollback on one commit). Now also `dotime-queue review`: the queue runs your own review command and a release can require its pass; it brings no reviewer. Still to come: a reviewer for an agent's pull request before it is released (stages 03 and 04 in the banner) |
| Live dashboard | A page that shows the queue, the health of each machine and the controls to pause, resume and turn on safe mode |
| Install and quickstart | Set everything up with one command, with a trial mode that changes nothing |
| Docker | Run the queue in containers |
| Orchestration | Plan the work and hand it out to several coding agents (stage 02 in the banner) |

## Contributing

Bug reports, ideas and add-ons are welcome and need no paperwork. Pull requests tick one box for the
[Contributor License Agreement](CLA.md): you keep your copyright, and your merged work stays open here under the
AGPL. Every merged change names its contributor in the [changelog](CHANGELOG.md). See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 Moezat220 · [AGPL-3.0-only](LICENSE)
