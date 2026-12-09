# AGENTS.md

This file is for coding agents that open this repository.

## What this is

DeployOnTime is an open-source software factory for building with coding agents, published one part at a time. The
part that works today is the machine queue, `dotime-queue`: one waiting line that lets several agents share one
computer without running too many heavy jobs at once. An MCP server, `dotime-mcp`, offers the same queue as tools.
`dotime-queue schedule` runs jobs on a schedule through the same queue, from a tick the system starts every minute.

## Install

macOS or Linux, Node 22 or newer, git 2.31 or newer. The package has no dependencies.

```
npm install -g deployontime       # puts dotime-queue and dotime-mcp on the path
cd <a project folder>
dotime-queue setup --write        # adds the queue instruction to its agent files, at the git top folder
```

Without `--write`, `setup` only shows what it would change. From a clone that was not linked, use
`node <clone>/queue/cli.mjs`.

## The one instruction for a project's agent file

`dotime-queue setup --write` adds it between marker comments. Written by hand, it is:

```
Start every test run, build and other heavy command through the queue:
dotime-queue run --label "<project>: <task>" -- <command>
```

Exit 75 means the job gave up waiting for a slot, 124 that it hit its run limit, 8 that `dotime-queue cancel` took the
job out, 3 that the same check already failed twice on unchanged code; none of them is a test failure of the code.
That holds only when the queue also printed its `dotime-queue: refused:`, `cancelled:`, `gave up:` or `timed out:`
line on stderr; without that line the code is the job's own. With `DOTIME_EXIT_CODES=rare` set, 3 and 8 are 111 and 112
instead, and they become the default in version 0.8.0. A test or lint run, or a review, that prints `skipped:`
already passed on this commit and exits 0. A `flaky:` line means the same check both
passed and failed on this commit before: look at the test before you change the code. For parallel edits use
`run --isolate`, then `integrate <id> -- <check>`. `dotime-queue reasons` counts the failures of the last 7 days by why
they failed. `dotime-queue review -- <command>` runs your own review command, which writes the verdict file it is
given: exit 1 is a failing review, 4 means not checked and is never a pass. A `lost` row means the machine or the
queue died, not the code: run the job again. A release is the exception: the deploy may have run, and may still be
running if only the runner died; check `dotime-queue releases` and the live state before releasing again. The queue is
cooperative: every process of your user can change its files, so it keeps agents from crowding the computer by mistake
and is no security wall between them.

## MCP instead of shell commands

`dotime-queue setup --mcp` prints the client settings. The generic entry is
`{ "mcpServers": { "dotime-queue": { "command": "dotime-mcp" } } }`; without installing first,
`"command": "npx", "args": ["-y", "-p", "deployontime", "dotime-mcp"]`. The tools are `queue_status`, `queue_passed`,
`queue_history`, `queue_run`, `queue_security`, `queue_review`, `queue_release`, `queue_job` and `queue_cancel`; see
"Use with an MCP client" in README.md. `queue_review` runs the project's own committed review command; its exit 4
means not checked and is never a pass. MCP clients with tasks support get the result without polling; otherwise poll
`queue_job`.

## Working on this repository

- Run one test file directly: `node --test queue/setup.test.mjs`.
- Run the whole suite through the queue: `node queue/cli.mjs run --label "deployontime: tests" -- npm test`.
- Zero dependencies: use Node's own modules only, plain JavaScript ESM, no build step.
- Every change comes with tests (`node:test` and `node:assert/strict`, helpers in `queue/testkit.mjs`); a change
  of behaviour gets a test that fails before it and passes after. Do not weaken an existing assertion.
- Bad input (an unknown flag, a value that is not a number) is refused with a clear message and exit 2.
- Comments and docs are plain English, with neutral example values, and no dates or names of people.
- Update `queue/README.md` when documented behaviour changes. Its code layout table has one row per module.
- Keep prose lines in the READMEs at 120 characters or less; tables and code blocks may be longer.
- Keep every file of code or tests at 300 lines or less, one topic per file: split by topic before a file passes
  it. `queue/layout-size.test.mjs` fails on a longer file; the older long files listed there may only shrink.

The full manual, with every command, flag, exit code and setting, is `queue/README.md`.
