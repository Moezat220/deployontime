# Install

Back to the [README](../README.md).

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
`--mcp` also prints the settings for the [MCP server](mcp.md). The block says, in short:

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

Exit 3 and exit 8 become 111 and 112 in version 0.8.0. To use the new codes now, set `DOTIME_EXIT_CODES=rare` for every
caller and run `dotime-queue setup --write` again; see
[Exit codes](../queue/README.md#rare-codes-for-refused-and-cancelled).

A coding agent that opens this repository finds what it needs in [AGENTS.md](../AGENTS.md).

You do not need to tell agents to call `dotime-queue passed` first: `run` checks for a pass by itself, in the same
folder, with the same label, command and code. `--no-skip` on an outer job also reaches the checks it runs through the
queue.

The text before the colon in a label is the project name; run limits and history are kept per project.

To remove it: if you ran `dotime-queue schedule install`, first run `dotime-queue schedule uninstall`, and remove by
hand a crontab line that `install` printed. Then `npm uninstall -g deployontime`, delete `~/.dotime`, and take the
reaper out of your scheduler if you added it.

Every command, flag, exit code and setting is in the [queue manual](../queue/README.md).

## Tests

From the repository's top folder:

```
npm test
```
