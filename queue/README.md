# Machine queue

Machine queue is one waiting line for the heavy jobs on a computer that several coding agents use at the same time:
full test suites, builds, end-to-end runs. Its command is `dotime-queue`. The messages of `run` and its
warnings start with `dotime-queue:`, and the titles of its notices start with `dotime:`.

**Nothing is queued unless you ask.** Only a command started as `dotime-queue run ... -- <command>` (or
`node queue/cli.mjs run ... -- <command>`) waits in the line, is held by the gate and runs under a time limit. A
`npm test` that an agent runs directly is not held, not limited and not recorded. A single test file, a lint or a
typecheck of a few files finishes quickly and does not need the queue.

What the queue does for every job started through it:

1. **Line.** Jobs queue up first come, first served. Only a set number hold a slot at the same time: 2 by
   default, 1 on a computer with a CPU budget under 2 CPUs, and on a computer with more than 5 cores up to half the
   cores while the CPU has room; a slot count you set yourself is used as is. See [Extra slots](#extra-slots).
2. **Gate.** The first in line starts only when a slot is free and the computer has room: load, free memory, free
   disk, and the battery when the computer runs on it. See [Health gate](#health-gate).
3. **Limit.** The job runs under a time limit. At the limit, the job and everything it started are stopped.
4. **Journal.** Each run leaves a record of its wait, its run time and its result. Later runs use that record.

**State folder.** The queue keeps its state in one folder: `~/.dotime` by default, or the folder that the
`DOTIME_HOME` variable names. Callers share one queue only when they use the same folder. A state folder may only
be used by processes on one computer that see the same process list: the queue decides whether a job is still alive
by its process id. A container, a virtual machine or a second computer must therefore not point at the same folder;
it would take the host's jobs for finished, delete their slots and let too many jobs run. Each user account has its
own `~/.dotime`, and two computers must not share one.

**Your repository.** The queue does not change your code. In your repository it runs read-only git commands and reads
files to tell whether the code changed between runs. It writes there only when you ask: `setup --write` adds the
queue instruction to the project's agent files, such as `AGENTS.md` or `CLAUDE.md`, or creates `AGENTS.md` when there
is none (without `--write` it only shows the change), and the [isolated run](#isolated-runs), which you ask for with
`--isolate`, adds a worktree and a branch and commits the job's changes on that branch. Only `integrate` moves your
branch, by a fast-forward to a merge commit after the check passed; `integrate` and `discard` remove the worktree and
the branch. The commands you run through it do what they always do. The queue opens no network connection of its own,
with one exception you start yourself: the dependency part of [`security`](#security) (and so `release`, which runs
it) sends the package list of your lockfile to the npm registry (npm audit) or to OSV (osv-scanner), unless you give
`--offline`. Only a `DOTIME_NOTIFY_CMD` that you set can send notices elsewhere.

## Install

Requirements: macOS or Linux (servers and desktops, x64 and arm64). Node 22 or newer. git 2.31 or newer. On Linux
the `ps` of procps, which almost every distribution installs, and a readable `/proc`.

```
npm install -g deployontime
dotime-queue status
```

This puts `dotime-queue` and `dotime-mcp` on your path. The package has no dependencies. The first line of
`dotime-queue status` should read `slots: 0 of 2 taken, 0 waiting`. The Node and git versions are not checked at the
start: an older one fails later with its own error.

The queue starts git, ps and the other system tools from an absolute `PATH` entry only; `.` and empty entries are
skipped, so a program of that name in a repository is never run in their place. The job's own command is run as you
wrote it.

**Trust boundary.** The queue is a tool of one user: it shares a computer between your own agents, and is no wall
between them (see [Settings](#settings)). It runs a repository's git hooks and filters as your own git does, so use
it only in repositories you would run git in; a worktree of an [isolated run](#isolated-runs) is a separate folder,
not a sandbox. Do not run it as root. [SECURITY.md](../SECURITY.md#trust-boundary) says the same in full.

On Linux the steps are the same. When the install stops with a permission error, your Node was installed for all
users; run it with a Node from a version manager, or after `npm config set prefix ~/.local` with `~/.local/bin` on
your path.

To work from the source instead, clone `https://github.com/Moezat220/deployontime.git` and run `npm link` in its top
folder.

To tell the agents of a project to use the queue, run [`dotime-queue setup`](#setup) in that project's folder:
without `--write` it shows what it would add to `AGENTS.md` and `CLAUDE.md`, with `--write` it adds it.

From a clone that was not linked, call `node <path to the clone>/queue/cli.mjs` from any folder. The `queue/` folder
needs nothing outside itself. The examples below use `dotime-queue`.

To uninstall:

If you ran `schedule install`, first run `dotime-queue schedule uninstall`. It stops and removes the system entry that
starts the tick every minute, and it needs `dotime-queue`, so it comes before `npm uninstall`. A crontab line that
`install` printed for you to add, you remove by hand with `crontab -e`; see `uninstall` in
[Scheduled jobs](#scheduled-jobs). Then:

```
npm uninstall -g deployontime
rm -rf ~/.dotime        # or the folder DOTIME_HOME names
```

If you scheduled the [reaper](#reaper), also remove it from your scheduler (for cron or a systemd timer, see
[the end of that section](#scheduling-the-reaper-with-cron)).

Agents that use MCP can reach the queue as tools instead of shell commands: `dotime-mcp`, set up as described in
[Use with an MCP client](../README.md#use-with-an-mcp-client). It runs the same `dotime-queue run` underneath, so
everything in this manual applies to its jobs too.

### What differs on Linux

The queue, `run`, `status`, `passed`, `history`, `flaky` and the reaper work the same on Linux. The readings come from
other places: free memory and swap from `/proc/meminfo`, the battery from `/sys/class/power_supply`, and desktop
notices go through `notify-send` (see [Health gate](#health-gate) and [Notices](#notices)). A server or desktop
without a battery has no battery limit. The [scheduled-job report](#scheduled-job-report) reads launchd jobs and
works on macOS only for now. [Scheduled jobs](#scheduled-jobs) work on both: `schedule install` makes a systemd user
timer on Linux, or prints the crontab line to add where `systemctl --user` does not work.

## Quick start

```
dotime-queue run --label "shop-api: unit tests" -- npm test
dotime-queue status
```

Worth knowing before the first run:

- The text before the colon in the label is the project. Run limits and history are kept per project.
- A new command gets the limit its kind has learned in that project, which can be as short as 10 minutes, or 30
  minutes until the kind has five passed runs. For a longer one, pass `--max-run <min>`. See [Run limits](#run-limits).
- A question mark in the task part of the label makes a debug job, stopped after 15 minutes:
  `"shop-api: does login work?"` is one.
- A job waits in line at most 60 minutes, then exits 75. That is not a test failure. The line itself has no length
  limit: every `run` that is started joins it.
- A test or lint check, or a [`review`](#review), that already passed on the same clean commit, in the same folder, is
  skipped and exits 0 at once. `--no-skip` runs it anyway.
- Times are printed in UTC unless `DOTIME_TZ` names another zone.

## Commands

`dotime-queue help` and `dotime-queue --help` print a short usage text and exit 0.

### `run`

```
dotime-queue run --label "<project>: <task>" [options] -- <command> [args]
```

Waits for a slot, runs the command, and exits with the command's exit code. Input and output pass through as usual.
Stopping a job stops every process it started that is still in its group or below it by parent, because `run` starts the
job in a new session with a process group of its own; a process that detaches by forking twice and also starts a session
of its own with `setsid` is not found. The job therefore has no controlling terminal: a program that opens `/dev/tty`,
for example to ask for a password, cannot do so. When the wrapper that leads that group ends by a signal, for example
because `kill -9`, the OOM killer or memory pressure ended it, anything still left in the group is stopped before the
slot is freed: TERM to the group, then KILL `limits.killGraceMs` (10 seconds) later, so the command never runs on
outside the slots and the run limit. The wrapper ends by the job's own signal when the job ended by one, so this also
stops the leftovers of a job that died of a signal itself, such as a crash with SIGSEGV or a Ctrl-C passed on to it. A
job that exits by itself may leave a process running on purpose, such as a dev server; that one is left alone. `run`
prints `left behind: processes of "<label>" were still in its group after it ended; stopped with TERM` (or
`with KILL, 10 s after TERM`, or `stop failed, KILL refused for group N (EPERM)`), and the journal line gets
`leftInGroup` with `stoppedBy`. A job whose wrapper was killed is journalled as stopped, as before. When `run` dies with
the wrapper, as after `pkill -9 node`, the next queue command that finds its slot does the same before it frees it (see
[Cut-off runs](#cut-off-runs)).

A waiting job looks at the line again as soon as an entry in `slots/` or `line/` of the state folder changes, for
example when a job ends and gives its slot back, and a nested run that waits for a place as soon as one in `places/`,
`nested/` or `slots/` changes; otherwise it looks every `pollMs` (3 seconds). Changes that come close together give
one look, and an event that names a temporary file being written gives none. Nor does an entry the job wrote or
removed itself in its last look, such as an extra slot it took and gave back, or the entry of an ended job it cleared
away. A look woken this way is the same look as one after a poll: the same health gate, and the same health reading,
shared between waiting jobs for up to `pollMs`. A change the system does not report is found at the next poll, and
where a folder cannot be watched, or its watcher fails, the job looks every `pollMs`.

| Option | Effect |
| --- | --- |
| `--label "<project>: <task>"` | Names the job. The text before the colon is its project. At most 200 characters, with no control characters or direction marks (exit 2). Default: `unnamed`. |
| `--max-wait <min>` | Leave the line after this many minutes, exit 75. `0`: no limit. Default: `maxWaitMin`. |
| `--max-run <min>` | Run limit for this job. Needed for a new command that runs longer than its kind's learned limit. |
| `--kind <name>` | Job kind, in place of the guessed one: `test`, `lint`, `build`, `deploy`, `security`, `release`, `debug` or `other`, in any case (stored lower case); any other exits 2. See [Projects and kinds](#projects-and-kinds). |
| `--after-fix "<note>"` | Runs a check that would be refused with exit 3. The note is stored in the journal. |
| `--priority` | Joins the line at the front. Slots and the gate still apply. For a person's urgent run. |
| `--no-skip` | Runs a `test` or `lint` job that already passed on this commit. See **Checks that already passed** below. |
| `--isolate` | Runs the job in a git worktree of its own, on a new branch. Never skipped. See [Isolated runs](#isolated-runs). |

Options go in front of the `--`. Everything behind it is the job's command. Keep `--priority` out of agent
instructions: an agent that uses it every time puts itself in front of everyone else.

An option that is not in this table, an option without its value or with an empty value, an option given twice,
or any other word in front of the `--` is refused with exit 2, for example `dotime-queue: unknown option --max-runn`.
A word that starts with `--` is not taken as the value of the option in front of it: `--label --priority` is refused
because `--label` has no value. Give `--label` a value, or, when the value itself starts with `--`, join it to the
option with `=`: `--label=--priority`. The refusal message says both, with the value in single quotes when a shell
would split or change it. The job does not run. The same holds for `status`, `passed`, `history`, `flaky`,
`integrate`, `discard` and `worktrees`: each accepts only the options shown for it.

`run` started in a folder that was removed checks its options first, as above. When they are fine, it says
`dotime-queue: the current folder was removed; start the job from a folder that exists` and exits 2; nothing is
journalled.

While it waits, `run` prints its position and what holds it, at each change of position and again after each
minute of waiting.

**Ctrl-C.** While the job waits, Ctrl-C or TERM takes it out of the line and `run` exits 130 (a TERM from
[`cancel`](#cancel): exit 8). While the job runs,
INT, TERM and HUP are passed on to the whole job, and the run is journalled as `stopped`: neither a pass nor a
failure.

Details:

- A stop signal that the queue did not send (HUP, INT, KILL or TERM) also makes the run `stopped`, for example when
  the system ends a job because memory ran out. So does exit status 128 plus a stop signal's number, because that
  is how a shell script reports a child it lost to that signal. Stopped runs never count towards
  [Repeated failures](#repeated-failures).
- Any other signal that ends a job counts as a failure.
- A job ended by a signal makes `run` exit 1, not 128 plus the signal's number as a shell would. The exceptions are
  SIGUSR1 and signals Node does not die by, such as SIGPIPE: those give 128 plus the number. A script that looks
  for 130 or 143 should look for the `stopped:` line that `run` prints instead.
- If the `run` process itself dies, the job notices within about 2 seconds (`limits.orphanCheckMs`) and stops.
- A command that cannot be started at all, for example a misspelled program name, makes `run` print a
  `start failed:` line and exit 127. It is journalled as `could-not-start`, which counts neither as a failure nor
  towards [Repeated failures](#repeated-failures). A command that starts and then exits 127 by itself, such as a
  shell script that calls a missing program, is an ordinary failed run.
- A job's command starts only once its slot file, or for a nested run its note in `nested/`, names the job's process
  group, so a `run` inside the job always finds the job it is nested in. When `run` cannot write that, because the
  slot file or nested note is gone, is held by another process or cannot be written, as on a full disk, the job
  ends at once with a `start failed:` line, exit 127 and `could-not-start`, and its slot is freed; before, such a job
  ran. The same end comes when the process group is still not in the slot file or nested note 30 seconds after
  `run` started the job.
- A check or the build of a [release](#release) whose top folder is gone when the step is to start, as when the
  checkout was removed while the release ran, ends the same way, with the line
  `start failed: exit 127, the folder <dir> is gone`; it is never started in another folder.
- `run` ends when the job's main process ends. A process the job started in the background and left running does
  not keep `run` waiting.

**Checks that already passed.** A `test` or `lint` job, or the `review` job of [`review`](#review), that already
passed on the same commit, in the same folder, with the same files named in its command, is not run again. `run`
prints one line, exits 0, takes no slot and starts nothing:

```
dotime-queue: skipped: "shop-api: unit tests" already passed on commit 0a1b2c3d (12 min ago); --no-skip runs it anyway
```

It skips a job only when all of these hold:

- The job's kind is `test` or `lint`, as guessed from the label and command or given with `--kind` (see
  [Projects and kinds](#projects-and-kinds)), or `review`, which only [`review`](#review) gives its own job, and
  which is skipped only on a pass of such a job. A `build`, `deploy`, `debug` or `other` job always runs, because its
  output may be needed. The guess takes the first kind that matches, and `test` comes before `build`, so a job whose
  label or command names both, such as `"shop-api: build and test"` or `sh -c "npm run build && vitest"`, is a `test`
  job. Such a job is still never skipped: when the label's task part or the command also names a build or a deploy,
  `run` runs it. For this, `build`, `bundle`, `compile`, `deploy`, `release` and `publish` count also inside other
  words (`prebuild`, `esbuild`, `deploy_prod.sh`, `deployProd`), and so do `webpack`, `rollup`, `parcel`, `tsc`
  without `--noEmit`, and `vercel` or `netlify` with `--prod`. This errs towards running: a test file named
  `build.test.js` is run each time. Only `--kind test` or `--kind lint`, given on the command line, lets such a job
  be skipped.
- The folder is a git checkout at a commit, with no uncommitted or untracked changes now.
- The journal holds a pass stamp for this check, found by the rules of [`passed`](#passed) but only among runs that
  ended in the [window `run` reads](#the-journal-window) and were started in the same folder, with the same label and
  the same command, told by its keyed hash `cmdKey` (see [Files in the state folder](#files-in-the-state-folder)): on
  this commit, begun with a clean tree, and the newest of them exited 0. `release --dry-run` judges its checks the
  same way. Stopped and timed-out runs are left out, as `passed` leaves them out. A pass in another folder of the same
  repository, such as another package, never counts.
- That passing run has the same code fingerprint as the job now (see [Repeated failures](#repeated-failures)). With a
  clean tree, the fingerprint covers the files the command names, so a script outside git that has changed since,
  such as `node ../tools/check.js`, makes the job run. Only a file given as a word of its own counts: not a path
  inside a `sh -c "..."` string or in `--config=../tools/check.ts`, not what is in a folder the command names, and
  not a named file of 4 MB or more.
- No run of the same check in this folder on this commit failed, hit its run limit or could not start after that
  pass, not even one that began with uncommitted changes.

The stamp has no age limit. Other things outside git are not part of the check: files the command reads without
naming them, installed packages in an ignored folder, tools and the environment. That includes a live target:
end-to-end or smoke tests against a deployed site are skipped on the same commit even after a redeploy, so give such
a job `--no-skip` or `--kind other`. After changing any of those, or to run a flaky test again, give `--no-skip`:
the job then runs, and its result counts like that of any run. A check that is refused because it failed twice is
refused before this is looked at.

A nested run follows the same rules. `--no-skip` on a job also reaches every run nested in it, at any depth: `run`
hands the job the variable `DOTIME_NO_SKIP=1`, and a nested run that finds it runs as with `--no-skip` and hands it on
in turn. A job that could not be skipped itself, such as a `build`, `deploy` or `other` job or a `test` job that
also names a build, gets the variable too, so no step inside it is skipped: a `tsc` or other check that such a job
runs through the queue may make output the job needs. Only a nested run heeds the variable, and a job gets it only
from its own `--no-skip`, from its own kind, or from the job it is nested in, never from the shell that started the
queue.

`run` prints nothing when it does not skip. To see why, look at the check's own lines in the journal: `cwd`, `cmd`,
`head`, `clean`, `fp` and `outcome` show which of the conditions above did not hold.

A skipped job is journalled with outcome `skipped`, exit 0, its commit, and the stamp it relied on in `stamp`
(`head`, `endedAt` and `runMin` of the passing run). A skipped line is never a stamp itself, never a sample for the
[run limits](#run-limits), and never a pass or an attempt for [Repeated failures](#repeated-failures). `history`
counts the skipped jobs and the run time they saved, and leaves them out of its wait median and p90.

**Nested runs.** A job may run the queue itself, for example an `npm test` script that calls `dotime-queue run`, or
an agent at work inside a queued job. Such an inner run would wait for a slot that its own outer job holds, and with
one slot it would never get one. So `run` hands every job it starts the variable `DOTIME_JOB`, which names the slot
of the outermost job, and the variable `DOTIME_PARENT`, which names the job's direct parent (see below). A `run`
that finds either is a nested run: it takes no slot, joins no line and does not wait for the
health gate, because the outer job was already let through. Everything else stays the same: the option checks, the
refusal of a check that failed twice, a run limit of its own, the handling of INT, TERM and HUP, and a journal line,
marked `nested: true`, so pass stamps and `history` see it as usual. A nested run says so on a `nested:` line when
it starts.

One job may run at most `nestedPerJob` nested runs at once (default 2). Each running nested run holds one of the
places of the job it was started in, its parent. A further nested run of the same parent waits for one of those
places, and only for them: never for a slot and never for the health gate, so it cannot wait for its own outer job.
Nested runs waiting under the same parent take the places in the order they started. While it waits, a nested run
prints an `in line for a nested place:` line that names its parent, gives up with exit 75 at the `--max-wait` limit,
leaves with exit 130 on INT or TERM, and books its waiting time in the journal under `nested`, as a run in line does.
A waiting nested run checks on every poll that its parent still runs. If the parent has ended, the run is no longer
inside a job: it prints a `parent gone:` line and joins the line as a normal run, waits for a slot and the health
gate, and is journalled without `nested`. Its `--max-wait` limit still counts from when it began to wait.

This limit is new: nested runs used to start at once, with no limit per job. Now no more than 2 run at once under one
job unless `nestedPerJob` says otherwise. A job that fans out to many long shards, each a nested run, now runs them 2 at
a time; the rest wait, and a shard whose wait passes its `--max-wait` limit (`maxWaitMin`, 60 min by default) gives up
with exit 75. The outer job's own run limit keeps counting while its shards wait, and that limit was learned from runs
made before this cap, when all shards ran at once. So a job that used to run 3 or more shards side by side now takes
longer: with 2 at a time, N equal shards take about N/2 times as long (6 shards about 3 times). It can then be stopped
at its limit (exit 124, its shards with it; twice the limit with `--priority`), which in a short job comes before any
shard reaches `--max-wait`. Give such a job `--max-run` on the outer run, or raise `nestedPerJob`.

Nested runs of one parent that only work when they run at the same time wait the same way: a pipeline such as
`dotime-queue run … | dotime-queue run …`, or a server and the tests that call it, both started through the queue.
With more of them than `nestedPerJob`, the ones beyond it wait for a place that none of the others give up, until
`--max-wait` ends them with 75. For such jobs, raise `nestedPerJob` in `config.json` to the number that must run at
once, for example `{ "nestedPerJob": 4 }`, or start only one side through the queue.

A nested run inside a nested run counts against its own parent, not against the outermost job: each nested run hands
its job a `DOTIME_PARENT` that names the nested run itself, while `DOTIME_JOB` keeps naming the outer slot at every
level. So with `nestedPerJob` at 1 several levels of nesting still run, each level in the one place of the level
above. A run looks at `DOTIME_PARENT` first, and at `DOTIME_JOB` when the first is missing or fails the check below;
`DOTIME_JOB` is only taken when it names a slot. An older copy of the queue that shares the state folder and reads
only `DOTIME_JOB` therefore still finds the outer slot at any depth, and runs nested as it did before.

Each of the two variables is trusted only while the slot or nested run it names belongs to a job that has started,
whose file names its start time and process group, and the process holding that slot or running that nested run is
an ancestor of the new run. A nested run that still waits for a place is not trusted as a parent yet. A copy of the
variables in another shell, or one left in a program that outlived its job, fails that check, and that run queues as
usual. The variables therefore cannot be used to skip the line from outside a job. They are a guard against
mistakes, not a wall between agents: a process of the same user can also edit the state folder itself (see
[Settings](#settings)).

### `schedule`

```
dotime-queue schedule add --label "<project>: <task>" (--every <step> | --cron "<expr>") [--isolate] [--no-skip] [--cwd <dir>] -- <command>
dotime-queue schedule list
dotime-queue schedule remove <id>
dotime-queue schedule enable <id>
dotime-queue schedule disable <id>
dotime-queue schedule tick
dotime-queue schedule install [--dry]
dotime-queue schedule uninstall [--dry]
```

Runs jobs on a schedule through `run`. See [Scheduled jobs](#scheduled-jobs).

### `status`

```
dotime-queue status
```

Prints the taken slots, each running job with its limit and time left, the waiting jobs in start order, and the
gate. `gate: open` means a job may start now; `gate: shut;` is followed by what holds new jobs back. `dotime-queue`
with nothing after it prints the same as `status`. A [nested run](#run) is shown indented under the job it runs in,
and a nested run inside a nested run one step further in; it holds no slot and is not counted as one. A nested run
that waits for a place under its parent says `waiting for a nested place` and names the parent. Its `min so far`
counts from when it began to wait, and once it runs, from when it started to run. The one thing `status` changes is
a [cut-off run](#cut-off-runs): it journals it as `lost` and frees its slot.

The first line ends with how many slots this computer has and why: `2, this computer has 4 cores` on a computer with 2
to 5 cores, `up to 8 while the CPU has room (half of 16 cores)` on a larger one, and `3, set in settings` or
`up to 6 while the CPU has room (maxSlots set in settings)` when the settings file sets the number; see
[Extra slots](#extra-slots). For example `slots: 1 of 2 taken, 0 waiting; 2, this computer has 4 cores`. On a
computer with a CPU budget under 2 CPUs and no `slots` set, the default is 1 and the line says why and how to change
it: `slots: 0 of 1 taken, 0 waiting; 1, the CPU budget is 1.5 CPUs, under 2; set slots in config.json for more`.

While jobs hold [extra slots](#extra-slots), the first line counts the base and extra slots apart, for example
`slots: 3 taken (2 of 2 base, 1 extra), 1 waiting; up to 8 while the CPU has room (half of 16 cores)`, or
`2 taken (1 of 2 base, 1 extra)` when a base slot is free again, and each job in an extra slot says `extra slot`.
Once the base slots are taken and a job waits in line, the gate line also says why an extra slot is or is not given,
for example `gate: open; extra slot free while the CPU has room: CPU 31% busy now, below 60%` or
`gate: shut; no free slot: 2 of 2 taken, by "shop-api: lint" and "docs-site: build"; no extra slot: a job started 4 s
ago, extra slots wait 5 s after a start`. While nobody waits, no extra slot is in question, so `status` takes no live
CPU reading for one and the gate line ends with `an extra slot is judged on the live CPU reading once a job waits`.

The gate is judged by the same rules as `run`, so a high load with an idle CPU shows as open. `run` judges on the
reading it shares with the other waiting jobs; `status` takes a reading of its own each time. When the load is above
its limit, or a job waits while the base slots are all taken and an extra slot is left, memory, disk and battery do
not already hold a
job, and `health.json` holds no usable CPU times up to 5 seconds old, that reading takes about a second longer, while
the CPU is measured. With a base slot free and the load inside its limit, `status` does not measure the CPU. CPU times
younger than half a second make it wait only for the rest of the half second.

`status` only reads the state folder and never changes it. The file of a job that has ended is still left out of
what it prints, but the file itself stays until a waiting `run` or the reaper removes it.

A slot whose job was [cut off](#cut-off-runs) while its command left processes in the job's group is shown as
`stopping what "shop-api: e2e" left in group 4120: TERM at 14:02 UTC, KILL due 14:02 UTC` (or `KILL at <time>` once
KILL was sent), with the times in the configured time zone, and not as a running job. Each look takes one step of
that stop, so it is finished by the next queue command that looks at the slots: a waiting `run`, `status`, an MCP
tool, the schedule tick or the reaper. `queue_status` gives the same as `stopping: { group, termAt, killDue }` (or
`killAt`) on the job's entry in `running`.

### `cancel`

```
dotime-queue cancel <pid>
```

Takes one job out of the queue at once, so its slot or place in line is free for the next job. The pid is the one
`status` shows on the job's `running`, `waiting` or `nested` line: the pid of its `run` process, for as long as the
job is in the queue. `cancel` writes a request for that process into `cancel/` and sends it TERM, then waits
until the process has ended and prints one line on stdout, for example
`cancelled: "shop-api: e2e", pid 4120, was running; its slot is free`.

- A **waiting** job leaves the line, or the wait for a nested place. Its `run` exits 8 and prints
  `dotime-queue: cancelled: exit 8, "shop-api: lint" left the line after 3 min waited, as dotime-queue cancel asked;
  journalled as cancelled and not as failed`.
- A **running** job is stopped the way the [run limit](#run-limits) stops it: TERM to its whole process group, KILL
  `limits.killGraceMs` later, and the same backstop. Its `run` exits 8 with `dotime-queue: cancelled: exit 8, stopped
  after 12 min run, ...`; when the last KILL is refused, the line says `stop failed after ...` and the journal line gets
  `stopFailed`, as for the run limit. The [nested runs](#run) inside it are stopped with it, as at the run limit. A
  running one may be journalled as `stopped`, or have no line of its own when the KILL comes before it writes one; one
  that still waits for a nested place leaves with `left`, exit 130. A cancelled [isolated run](#isolated-runs) leaves
  its worktree as a run stopped at its limit leaves it.
- A **nested** run can be cancelled by its own pid as well. Its parent's command then sees exit 8 from it, and the
  parent goes on or ends as that command decides.

The journal line has the outcome `cancelled`, exit 8 and `cancelledAt`. It is no failure of the code: it never counts
toward the [repeated-failure stop](#repeated-failures), a [flaky check](#flaky-checks) or a
[failure reason](#failure-reasons), gives no pass stamp and no run-limit sample, and `history` counts it as
`cancelled N`.

Only a job of this user's state folder can be cancelled: the pid must name a running or waiting job there. Any
other pid, such as a process the queue did not start or a job of another `DOTIME_HOME`, is refused with
`dotime-queue: refused: cancel: pid 4120 is no running or waiting job in the state folder <dir>; ...` and exit 2, and
nothing is signalled. A missing pid, more than one word, a word that is not a whole number above 1, and any option
exit 2 as well. A job that has already ended, with a journal line of its `run` process from the last day or a slot
whose leftover processes are being stopped, is said so, for example `cancel: "docs-site: build", pid 4120, already
ended: ran, exit 4, at 14:02 UTC; nothing to cancel`, and exits 0, so a cancel that loses the race with the job's own
end is no error. A process that ends between the look-up and the TERM, so that the TERM finds no such process, has
ended by itself and is said so the same way. `cancel` exits 1 when the process list could not be read before the TERM,
when the process could not be signalled, or when it still runs `limits.killGraceMs` plus 10 seconds later. It then
removes its request, so a `run` that has not taken a TERM as this cancel takes a later TERM from anywhere else as a
plain stop. A running job whose `run` did take the TERM as a cancel goes on stopping as cancelled, and its journal line
still says `cancelled`.

Right before the TERM, and while it waits, `cancel` checks that the pid still belongs to the process that wrote the
entry, strictly: its start in clock ticks on Linux, else its start time within a few seconds. A live process group of
the job does not make up for a start that does not match, as it does for the readers of the slots. A reading of the
process list that fails or comes back empty counts as not known yet, never as gone or as another process, and `cancel`
looks again: before the TERM for up to 2 seconds, after which it exits 1 with nothing signalled. While it waits, only
a look that finds the pid gone, or finds another start under it, ends the wait. When a `run` was
killed and its pid now belongs to another process, nothing is signalled: `cancel` prints `cancel: "<label>", pid 4120,
already ended: its run process is gone and pid 4120 belongs to another process now; nothing was signalled, ...` and
exits 0, and the entry is freed once what the job left in its process group has ended. An entry that keeps no start
time is refused with exit 2.

A `cancel` that signals a run also removes the requests in `cancel/` that are named for a pid no process has any
more, without reading them, and a temporary file that a killed `cancel` left there between its write and its rename,
once that file is a minute old; a younger one is a write still in progress and stays. A request named for a live pid
stays: a `run` removes its own request when it ends.

- A `run` of an older release of the queue that shares the state folder does not read the request: it takes the TERM
  as a plain stop, so the journal says `left` or `stopped`, and `cancel` may exit 1 after `limits.killGraceMs` plus
  10 s.
- Cancelling the pid of a [`release`](#release), or of a step nested in it, stops the whole release: a cancelled check
  counts as a check that did not pass, and the release job is stopped as at its run limit, TERM to its whole process
  tree, which reaches the step that runs then, and KILL `limits.killGraceMs` later. `release` then exits with the code
  of its release, not 8: 5, `refused`, with nothing deployed, while it waits and until its deploy begins, so a release
  cancelled while it runs its checks, its security check, its review or its build ends 5 as well. A cancel while the
  deploy runs cuts it off; it is then 6, `rolled-back`, only when the rollback, and verify after it, end within
  `limits.killGraceMs`, and 7 otherwise: `not-restored` when no rollback is set, there is no earlier release, or the
  rollback or verify after it failed, and `unknown` when the KILL ends the release job first, as it does a rollback that
  needs longer than that. A cancel once the deploy has ended stops the verify try that runs: a later try that passes
  before the KILL ends it 0, `released`, and otherwise it ends 6 or 7 the same way.

The MCP tool `queue_cancel` (see "Use with an MCP client" in the README) cancels through this same code, by `pid` or by
the `jobId` of a job that `queue_run`, `queue_security`, `queue_review` or `queue_release` started, and stops only this
user's queue jobs. Its result has the line `cancel` prints, with `cancelled`, `pid`, `label`, `was` and `freed` as
fields, once the run has ended. A refusal is a tool error that starts `queue_cancel refused:`, and a run that could not
be stopped one that starts `queue_cancel failed:`. A job id of a finished or lost job is said to have ended from the
job's own files, and the pid it once had is never signalled, nor is a later process that holds that pid now with another
start. One whose run has not started yet is refused, and can be cancelled again a moment later. A refusal of
`queue_cancel` points to `queue_status` for the list of jobs. `queue_job` then gives the cancelled job exit 8 and
outcome `cancelled`; a job of `queue_release` ends with the exit code of its release instead, as above: 5, `refused`,
with nothing deployed, while it waits and until its deploy begins, so also while it runs its checks, its security check,
its review or its build. A cancel while the deploy runs cuts it off; it is then 6, `rolled-back`, only when the
rollback, and verify after it, end within `limits.killGraceMs`, and 7 otherwise: `not-restored` when no rollback is set,
there is no earlier release, or the rollback or verify after it failed, and `unknown` when the KILL ends the release job
first, as it does a rollback that needs longer than that; `queue_job` gives every exit 7 the outcome `not-restored`, and
`unknown` is the word of the release log only. A cancel once the deploy has ended stops the verify try that runs: a
later try that passes before the KILL ends it 0, `released`, and otherwise it ends 6 or 7 the same way. `tasks/cancel`
is a plain TERM instead, with no KILL after it: one still waiting leaves the line, 130, `left`, with nothing deployed;
until its deploy begins, in its checks, its security check, its review or its build, it ends 5, `refused`, with nothing
deployed; a running deploy is stopped and the rollback runs to its end, so it ends 6 or 7; once the deploy has ended,
the TERM stops nothing and the release ends as it would have. Cancel a release only while it waits, unless stopping a
deploy halfway is what you want.

### `passed`

```
dotime-queue passed [--match <text>] [--cwd <dir>]
```

Answers "did this check already pass on exactly this code?". `run` asks the same for every `test` or `lint` job
and skips one that already passed (see **Checks that already passed** under [`run`](#run)), so an agent does not need
to call `passed` first. It still may, for example for a build. `passed` asks a broader question than `run`: it looks
at every run in the repository, not only at those of one folder, label, command and fingerprint, so it can show a
stamp for a check that `run` rightly runs again.

It works only on a clean, committed tree: the folder must have no uncommitted or untracked changes now, and the run
it finds must have started with none. With local changes it always prints `no stamp:` and exits 1. It looks in the
[window `run` reads](#the-journal-window), and when that window could not be read whole it prints the `journal:`
warning and `no stamp:`, as `run` then skips nothing.

It looks at runs started in a repository of the same name, on the commit the folder is at now, that began with a clean
tree. Runs that were stopped or timed out are left out, since they say nothing about the code, and so are jobs that
`run` skipped. If the newest of what is left exited 0, it prints a `stamp:` line and exits 0. In every other case it
prints a `no stamp:` line that says why and exits 1. `--match` keeps only runs whose label or command contains the text,
in any letter case; without it, the newest run of any check counts. A stamp vouches only for the command its line
prints: a pass of another command under the same label, such as `true`, says nothing about yours. `--cwd` asks about
another folder. A folder outside git gives `no stamp: this folder is not a git checkout`, and a repository whose current
branch has no commits yet (a new repository) gives `no stamp: the current branch has no commits yet`; both exit 1.
Without `--cwd`, in a folder that was removed, `passed` says so, points to `--cwd <dir>` and exits 2.

Note: an untracked entry named `node_modules` that is not a folder (in practice a link) does not count as a change.
Git's usual `node_modules/` ignore rule matches folders only, so git lists such a link.

What clean means, here and for every other command that asks: `git status --porcelain` shows nothing, run as
`git -c status.showUntrackedFiles=normal status --porcelain --untracked-files=normal --ignore-submodules=none`, so a
repository's own `status.showUntrackedFiles=no` or submodule ignore setting cannot hide a change; and no tracked file
is marked skip-worktree or assume-unchanged (`git update-index --skip-worktree` or `--assume-unchanged`, tag `S` or a
lower-case tag in `git ls-files -v`), since git status and git diff never show an edit of such a file. One such mark
makes the tree not clean even before the file is edited: no pass stamp, no skip, and `release` refuses. A sparse
checkout marks the files it leaves out skip-worktree, so it never counts as clean. The code fingerprint covers the
marked files' names and what is in them now.

### `history`

```
dotime-queue history [--days <n> | --day <YYYY-MM-DD>]
```

Sums up the journal: one row for all projects and one per project, with outcome counts, waiting time and the gates
that caused the waiting. `lost N` counts the [cut-off runs](#cut-off-runs). Once a row has jobs taken out with
[`cancel`](#cancel), `cancelled N` follows; they count as jobs, in the waiting and run time, but as neither failed
nor stopped. Once a row has skipped jobs, its outcome
counts end with `skipped N (saved M min)`, where M is the run time of the passing runs those jobs relied on. Then
come `flaky N`, the [flaky checks](#flaky-checks) of that row whose runs ended in the range, and `scheduled N`, the
jobs of the row that the [schedule tick](#scheduled-jobs) started. Once there are any, `missed N` and `busy N`
follow: the tick's lines for a gap in which it did not run, and for a due time it did not start because the last run
still went. Those lines are not jobs and count in nothing else. The waiting columns answer three questions. `sum`:
how much waiting all jobs did together. `clock`: how long the line was not empty. `clock with no job running`: how
much of that time jobs were waiting while none of this row's jobs ran, for example because the health gate was shut.
`--days` covers the last n calendar days including today (default 7); `--day` covers one day. Days are counted in
the `DOTIME_TZ` zone, UTC by default. `--days` takes a whole number of 1 or more and `--day` a date as `YYYY-MM-DD`;
anything else exits 2. The median and p90 are nearest-rank percentiles, the same ones the run limits use.

### `flaky`

```
dotime-queue flaky [--days <n>]
```

Lists the [flaky checks](#flaky-checks) of the last n days (default `flakyWindowDays`, 14), one line per check, the
newest mixed run first, and exits 0. Each line names the check, how many commits it both passed and failed on, the
passes and failures on those commits, how long ago the newest of those runs ended, and the command. With no flaky
check it prints one line, `flaky: none in 14 days`. `--days` takes a whole number of 1 or more; anything else exits 2.

```
shop-api: unit tests; mixed on 3 commits, 5 passes and 3 failures, last 2 h ago; command npm test
```

### `reasons`

```
dotime-queue reasons [--days <n>] [--json]
```

Counts the failures of the last n days (default 7, by the time they ended) by their [failure
reason](#failure-reasons), one line per class, most failures first, and exits 0. Each line gives the failures, how
many began with a clean tree on a commit, how many of those passed on a plain re-run of the same commit (and what
share of the clean ones that is), the run minutes of the failures and the signs seen. A failure counts as passed on a
re-run when the next run of the same check, on the same commit, in the same folder and also from a clean tree, passed;
checks are told apart as for the [repeated-failure stop](#repeated-failures). A run from a tree with uncommitted
changes never counts either way. A total line follows, then one line that names, per environment class (`memory`,
`disk`, `files`, `port`, `network`), the re-runs that passed and their run minutes: what a retry of that class would
have saved. Failures journalled before reasons were recorded are named in the total line and left out of the classes,
and so is the failure of a job that failed because a run nested in it failed (`total.nested` in `--json`): that
failure is counted once, on the nested run. [Cut-off runs](#cut-off-runs) are no failure and are in no class: once there
are any, they get a line of their own, `lost: N runs cut off by a restart or a dead queue process`, before the total.
With no failure it prints one line, `reasons: no failures in 7 days`, and the lost line when there is one. `--json`
prints the same report as one JSON object with `days`, `from`, `to`, `classes`, `total`, `retry` and `lost`. `--days`
takes a whole number of 1 or more; anything else exits 2. Nothing in the report changes how a run ends: it only
measures.

```
network: 12 failures, 10 on a clean tree, 8 passed on a plain re-run of the same commit (80%), 31 run-min; signs ECONNRESET 8, ETIMEDOUT 4
test: 9 failures, 6 on a clean tree, 1 passed on a plain re-run of the same commit (17%), 40.5 run-min; signs # fail 9; also saw network 2
total in 7 days: 21 failures, 16 on a clean tree, 9 passed on a plain re-run of the same commit (56%), 71.5 run-min
a retry of the environment classes would have saved: network 8 re-runs that passed (20.2 run-min)
```

### `security`

```
dotime-queue security [--base <ref>] [--full] [--fail-on low|moderate|high|critical] [--offline]
                      [--label "<project>: <task>"] [--max-wait <min>]
```

Answers "did this change leak a key or pull in a known-vulnerable package?" and records the answer like a test run.
It runs the scanners you already have, as one queue job of kind `security` with the default label
`<project>: security`: the same slot, health gate, run limit, journal line and `history` as [`run`](#run). It brings
no detection rules of its own. It works in a git checkout only; outside one it exits 2.

It has three modes:

- **The full check**, without `--base`: the whole history, the staged and unstaged changes and the new files for
  secrets, and every lockfile there is for dependencies. Use it for releases.
- **Day to day**, with `--base <ref>`: secrets in the commits `<ref>..HEAD` and in the staged and unstaged changes and
  the new files. The dependencies are checked only when a lockfile or a manifest (`package.json`, `pyproject.toml`,
  `requirements*.txt`, `go.mod`, `Cargo.toml`, `Gemfile`, `Pipfile`), anywhere in the tree, changed
  in the commits since `<ref>` or in the working tree. Otherwise one line says so, never nothing:
  `dependencies: skipped, no lockfile or manifest change since <ref>; run without --base for the full check`, and the
  result line ends in `; skipped: dependencies`. The skip does not change the exit code and the journal keeps
  `"skipped": ["dependencies"]`, apart from `notChecked`. A change set git cannot give runs the check rather than
  skip it, and so does a lockfile at the top folder that git does not track (ignored or not added yet), since no
  change list shows its changes.
- **`--full` with `--base`**: the full check all the same, as a release always uses.

- **Secrets**, in every repository: `gitleaks` from `PATH`, at the top folder: on the commits (the whole history, or
  with `--base <ref>` only `<ref>..HEAD`), on the staged changes (`gitleaks git --staged`), and on the unstaged ones
  and the new files together (`gitleaks git --pre-commit`). The commits are read with `--diff-merges=first-parent`,
  so a key added while resolving a merge is seen; without it git shows no change for a merge commit. The whole
  history is `--full-history --all`, every branch, as gitleaks reads it by default. The new files are the ones git
  does not track yet and does not ignore (`git ls-files --others --exclude-standard`). They are marked as about to be
  added (`git add --intent-to-add`) in a private copy of the git index, which `GIT_INDEX_FILE` names for that `git
  add` and for the scan, so `git diff` shows them whole; the real index is only read and never changes. In the same
  copy, the skip-worktree and assume-unchanged marks of tracked files are cleared (`git update-index
  --no-skip-worktree` and `--no-assume-unchanged`), so the unstaged scan reads what those files hold now, and they
  count as changed files. The new files' names are handed on after `--` with literal pathspecs and no shell, in groups
  of at most 500, so a long list is never too long for the system; their findings say `new file`. An ignored file is
  never scanned. It always gets `--redact`
  and `--ignore-gitleaks-allow`, so a `gitleaks:allow` comment never hides a key. The JSON reports go to files only you
  can read, in a private temp folder that is removed when the job ends. A `.gitleaks.toml` or `.gitleaksignore` at
  the top folder, or a `GITLEAKS_CONFIG` or `GITLEAKS_CONFIG_TOML` variable, is still used by gitleaks; one line then
  says that rules came from the repository.

  The repository's attributes never hide a file from the scan. A `.gitattributes` line such as `*.cfg -diff` or
  `*.cfg binary` makes `git diff` print `Binary files differ` in place of the lines, and `diff=` or `filter=` hands a
  file to a textconv or filter driver; a file with a NUL byte near its start is shown as binary too. So every scan and
  the `git add` of the new files run with `GIT_ATTR_SOURCE` set to a tree whose only file is a `.gitattributes` of
  `* diff`, which makes git diff every file as text, so no `.gitattributes` file of the repository is read and no
  driver of it runs, and with `core.attributesFile` set to `/dev/null` through `GIT_CONFIG_COUNT`. That tree is
  written to a private object folder in the scan's temp folder (`GIT_OBJECT_DIRECTORY`, with the repository's objects
  as `GIT_ALTERNATE_OBJECT_DIRECTORIES`), so the repository's own objects are never written. Git reads
  `GIT_ATTR_SOURCE` from version 2.42; an older git gets the same `* diff` as its `core.attributesFile`.

  The scan gives git and the scanners its own environment: `GIT_CONFIG_PARAMETERS` (set by `git -c`, as an alias or a
  hook does, and stronger than `GIT_CONFIG_COUNT`), `GIT_CONFIG_COUNT` with its `GIT_CONFIG_KEY_*` and
  `GIT_CONFIG_VALUE_*`, `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS` and `GIT_ATTR_SOURCE` are never passed on. Then git is
  asked which `core.attributesFile` the scan reads, and any other than the one the scan set is not checked, exit 4.

  The settings that change what `git log` and `git diff` show gitleaks are pinned through `GIT_CONFIG_COUNT`, which
  wins over the system, global and repository config files: `color.ui` and `color.diff` false (gitleaks gives git no
  `--no-color`, and with colour on it reads no line), `log.showRoot` true (false shows no diff for the first commit),
  `diff.noprefix`, `diff.mnemonicPrefix` and `diff.relative` false, `core.quotePath` true, `log.showSignature` false,
  `format.pretty` medium, `log.date` default, `log.abbrevCommit` false, `log.decorate` no, and `core.autocrlf` and
  `core.safecrlf` false (with `core.autocrlf` git warns about a new file's line endings). The history scan gives git
  `--no-notes`: a `notes.displayRef` that names no notes makes git warn, and no setting turns that list off.

  When git writes anything to its stderr, gitleaks 8 logs an error, stops reading and still exits 0 with a part of
  the report. gitleaks runs with `--log-level=error`, so any line on its stderr is an error: that scan is not checked,
  exit 4, with `gitleaks logged an error and stopped early on the <history|staged|unstaged> scan`. What its report
  holds still counts as findings. gitleaks' stderr is never printed, since it can hold a file name or a scanned line.

  These cases are not checked, exit 4, with one line that names the file: a `$GIT_DIR/info/attributes` that sets
  `-diff`, `!diff`, `diff=`, `binary`, `-text` or `filter=`, since git reads it whatever the attribute source says;
  and, on a git older than 2.42, any `.gitattributes` file in the tree (tracked, new or ignored) that sets one of them.

  A key that a merged branch added shows up twice in a first-parent history: in the branch's commit and in the
  merge. Findings with the same rule, file and line whose lines in the commit's file are the same are counted once;
  the lines are compared by a sha256 kept in memory only, never printed or saved.

  git does not look inside a nested repository it does not track (a folder with a `.git` of its own that is not a
  submodule), so its files are not scanned. Each one gets a line `secrets: not scanned: nested repository <path>`, up
  to 10, then `secrets: not scanned: and N more nested repositories`; the journal keeps the count as `nestedRepos`.
  The exit code does not change; scan such a repository on its own.
- **Dependencies**, only when a lockfile is at the top folder: `package-lock.json` or `npm-shrinkwrap.json` goes to
  `npm audit --json --package-lock-only --ignore-scripts --offline=false --include=dev --include=optional
  --include=peer`, which installs nothing and runs no script. `--offline=false` stops an `offline` setting (an
  `.npmrc` or `npm_config_offline`) from giving an empty report, and the `--include` flags audit every dependency
  whatever `omit` or `NODE_ENV=production` say. `pnpm-lock.yaml`, `yarn.lock`, `requirements*.txt`, `poetry.lock`,
  `Pipfile.lock`, `go.sum` (read through the `go.mod` beside it), `Cargo.lock` and `Gemfile.lock` go to
  `osv-scanner scan source --format=json` when it is on `PATH`; its exit 128, no packages found in the lockfiles it
  was given, is not checked, and so is an exit code that does not fit its report (0 with advisories, 1 without). An
  npm report is read only when npm ended with 0 or 1 and its `metadata.vulnerabilities.total` counts as many packages
  as it lists; any other is not checked. An advisory counts when its severity is at or above `--fail-on` (default
  `high`); one with no severity counts as `high`. The ones below are named in a count only. With no lockfile it
  prints `nothing to check`. So the ecosystems checked are JavaScript (npm, pnpm, yarn), Python, Go, Rust and Ruby;
  PHP projects are not checked yet, and their lockfile counts as no lockfile. An `.npmrc` at the top folder that sets
  a registry, and an `osv-scanner.toml`, are named on a line `security: dependencies: rules from the repository are
  used: ...`; the registry address itself is never printed.
  When npm cannot reach the registry, the line names only an error code from a fixed list (`ECONNREFUSED`,
  `ENOTFOUND`, `ETIMEDOUT`, `ECONNRESET`, `EAI_AGAIN`, `E401`, `E403`, `E404`, `E500`, `E502`, `E503`), or says `no
  audit report`, since npm's own message can hold the registry address with a password in it.

What goes over the network: npm audit sends the package names and versions of the lockfile to the registry npm is set
up with, and osv-scanner sends them to the OSV service (osv.dev, and deps.dev for some lockfiles). gitleaks sends
nothing. `--offline` checks no dependencies at all, so nothing is sent; a lockfile that is there then counts as not
checked.

Of each finding only the check, the tool and its version, the rule or advisory id, the file, the line, the short
commit, the package and the severity are kept. The secret, the match and the line text are dropped as the report is
read, before anything is printed, journalled or returned over MCP. Control characters are taken out of every printed
value, and at most 20 findings are printed, then `and N more`.

```
security: secrets: gitleaks 8.30.1, the whole history, staged and unstaged changes and new files; 1 secret found
security: dependencies: nothing to check, no lockfile at the top folder
secret: rule github-pat, file config/settings.txt, line 3, commit 0a1b2c3d
security: result: exit 1; 1 secret, 0 advisories at or above high
```

A `review:` line names the changed files whose path has a sign-in, payment, upload or secrets word, so a person or
an agent looks at them closely. It is information only and never changes the exit code. The changed files are the
same set as above: the staged, unstaged and new files, and with `--base` the commits since `<ref>` too. The path is
split at `/`, `.`, `_` and `-` and where a capital letter starts a word (`authService.js`, `PaymentForm.tsx`), and
each part, or two parts joined, is compared without case to `auth`, `login`,
`signin`, `session`, `password`, `passwd`, `token`, `oauth`, `jwt`, `crypto`, `secret`, `credential`, `permission`,
`role`, `admin`, `payment`, `billing`, `checkout`, `stripe`, `invoice`, `upload` and `webhook`, with or without a
plural `s`. At most 10 names are given; the journal keeps the count as `review`.

```
review: 3 changed files touch sign-in, payment, upload or secrets code: api/upload_handler.py, src/auth/guard.js, web/sign-in.tsx
```

It exits 0 when every check that applies ran and found nothing at or above the limit, 1 for findings, and 4 when it
found nothing but a check that applies could not run: a tool that is missing, a registry it could not reach, a tool
that failed or gave no readable report, a scanner that stopped on an error of its own or was killed by a signal (the
journal line then says `stopped`). Not checked is never a pass. Findings and a check that could not run give 1,
and both are printed. A bad `--fail-on`, a `--base` that names no commit, and the other usage errors exit 2 before
anything is queued; 3 is never given, since a scan is never refused for failing before. 75, 124, 127 and 130 keep the
meaning they have for `run`.

A job of kind `security`, this one or a `run --kind security`, is never skipped and never gives a pass stamp: a commit
that was clean today can be found vulnerable tomorrow. `passed` ignores it, and it never counts as
[flaky](#flaky-checks). The [repeated-failure stop](#repeated-failures) never refuses this command's own scan; any other
command run with `--kind security` keeps that stop, so the kind cannot be used to switch it off. Its journal line gets
`security`: `{ "secrets": 0, "dependencies": { "critical": 0, "high": 0, "moderate": 0, "low": 0 }, "notChecked": [],
"tools": { "gitleaks": "8.30.1" }, "repoRules": false, "failOn": "high" }`, counts and names only, with `unknown` among
the dependencies when an advisory had no severity. Exit 1 has the [failure reason](#failure-reasons) class `security`,
exit 4 the class `not-checked`. When git does not answer within 10 s while the command looks for the top folder (a busy
computer), it says so and exits 4 before anything is scanned; only a folder git reports as outside a repository is the
argument error, exit 2. The MCP tool `queue_security` starts this same command.

### `review`

```
dotime-queue review [--json] [--base <ref>] [--fail-on low|medium|high|critical] [--label "<project>: <task>"]
                    [--max-wait <min>] [--no-skip] [--after-fix "<note>"] [-- <command> [args]]
```

Runs your project's own review command and records its verdict like a test run. The queue brings no reviewer, no
prompt and no rules: the command does the review, writes a verdict file, and the queue reads it. It runs as one queue
job of kind `review` with the default label `<project>: review`: the same slot, health gate, run limit, journal line
and `history` as [`run`](#run). It works in a git checkout with a commit on HEAD only; outside one it exits 2.

The review command is the words after `--`. Without them it is `review.command` of `dotime.release.json` as the commit
on HEAD holds it, read from git and never from the working copy, with `review.failOn` as the default of `--fail-on`;
with neither, `review` exits 2. The command always starts at the git top folder of the reviewed repository, also when
`review` is started in a subfolder or by `release --cwd` from another folder, so a relative command such as
`node scripts/review.mjs` is found there. It is started without a shell, with stdin closed, and with three variables
that the queue always sets, whatever the environment held before:

- `DOTIME_REVIEW_COMMIT`: the full commit to review: the one on HEAD when `review` was started.
- `DOTIME_REVIEW_BASE`: the full commit that `--base <ref>` names, or empty for a review of the whole tree. A ref that
  starts with `-` or a ref that names no commit (a blob, a missing branch) is refused with exit 2.
- `DOTIME_REVIEW_VERDICT`: the absolute path of the file the command must write.

HEAD must be that commit when the command starts and still when it has ended. When it is another commit by the time
the job starts, the command is not started; when it moved while the command ran, the verdict is not read. Both are
not checked, exit 4, so a review never counts for a commit it did not see.

The verdict file goes in a fresh folder with mode 700 under the state folder, `review/verdict-<pid>-<random>`, never
in your repository. It is read once the command has ended, and the folder is removed then, also after the run limit,
a cancel or a signal. When the command left something there that cannot be removed, the result stands and one
`review: notice:` line names the folder. A folder that a `review` process left behind when it was killed is removed
by the next review, once that process is gone. The file is one JSON object, and an unknown field anywhere, or a field
that is given twice in one object, makes it not checked:

```json
{ "commit": "<the full DOTIME_REVIEW_COMMIT>",
  "verdict": "fail",
  "reviewer": "example-reviewer",
  "findings": [{ "severity": "high", "title": "input is not checked", "file": "src/form.js", "line": 12 }] }
```

`commit` and `verdict` (`pass` or `fail`) are required. `reviewer` is optional. `findings` may be left out, which is
the same as an empty list; when given it is a list of at most 200, never `null`, each with `severity` (`low`,
`medium`, `high` or `critical`) and `title`, and `file` and a whole `line` above 0 if wanted. A minimal review command
in plain Node, which passes every change, saved as `scripts/review.mjs` and run with
`dotime-queue review -- node scripts/review.mjs`, is:

```js
import { writeFileSync } from "node:fs";

writeFileSync(process.env.DOTIME_REVIEW_VERDICT, JSON.stringify({
    commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", reviewer: "example-reviewer", findings: [],
}));
```

The file is read only when it is a regular file of your user, at most 256 KB: a link (never followed), a FIFO (opened
without waiting), a device or a folder is not checked and never blocks the queue. Every text that is printed is
turned into one printable line and cut: the reviewer to 100 characters, a title to 200, a file to 300. Control
characters, direction marks, zero-width characters and the Unicode tag characters, which can hide or reorder what is
read, are taken out first. At most 20 findings are printed, most severe first, then `finding: … N more`, and then one
result line:

```
finding: high, input is not checked, src/form.js:12
review: fail; findings: critical 0, high 1, medium 0, low 0; fail-on high; commit 0a1b2c3d; base 9f8e7d6c; reviewer example-reviewer
```

The exit codes have the meanings they have for [`security`](#security); 3, 8, 75, 124 and 130 keep the meaning they
have for `run`, and so does 127 when the review job itself cannot start. The `meaning` column is the word the JSON
line of `--json` gives each code:

| Exit | `meaning` | What it says |
|------|-----------|--------------|
| 0 | `passed` | The command exited 0, the verdict is `pass`, and no finding is at or above `--fail-on` (default `high`). |
| 1 | `findings` | A real result against the change: verdict `fail`, or a finding at or above `--fail-on`, however the command ended. |
| 4 | `not-checked` | Not checked: no verdict file, one that cannot be read or is not valid, one for another commit, a command that exited with another code than 0 (or was ended by a signal) with verdict `pass`, a command that could not be started (a missing program is 4 here, not 127), HEAD at another commit before or after the command, git not answering within 10 s while `review` looks for the top folder, or a review job that did not finish or left no result of its own. The result line says why, as `review: not checked: <reason>`. Not checked is never a pass. |
| 2 | none | Bad words, a bad `--fail-on` or `--base`, no command, or a folder outside git, before anything is queued. No JSON line is printed. |
| 3 | `refused` | Refused: the same check failed twice on unchanged code. Change the code or pass `--after-fix "<note>"`. |
| 8 | `cancelled` | The job was taken out with [`cancel`](#cancel), waiting or running. |
| 75 | `gave-up` | Gave up waiting after `--max-wait`. |
| 124 | `timed-out` | Stopped at the run limit. |
| 127 | `could-not-start` | The review job itself could not be started. |
| 130 | `left` | Left the line because of a signal. |

**`--json`.** With `--json`, in front of the `--` when there is one, `review` prints one JSON line with the result on
stdout at the end, and nothing else on stdout. Every other line goes to stderr: the `finding:` lines, the `review:`
result line, what the review command itself prints, and the queue's own `dotime-queue:` lines, such as `skipped:` or
`gave up:`. The exit code is the same as without the switch, and without it the output is what it always was. A usage
error, exit 2, prints its `dotime-queue:` line on stderr and no JSON line; `--json` given twice is such an error. After
the `--` a `--json` belongs to the review command. The switch is not part of the job's words, so a review with it is
skipped on the pass stamp of one without it, and the reverse. The line has these fields, in this order:

```json
{"verdict":"fail","exit":1,"meaning":"findings","findings":{"critical":0,"high":1,"medium":0,"low":0},"commit":"<full>","base":null,"label":"shop: review"}
```

| Field | Meaning |
|-------|---------|
| `verdict` | `pass` for exit 0, `fail` for exit 1, `not-checked` for any other exit, the word the journal line has for it. |
| `exit` | The exit code of `review`. |
| `meaning` | The word of the table above for that code, or `null` for any other code. |
| `findings` | The counts by severity: `critical`, `high`, `medium` and `low`, always all four; zeros when no verdict was read. |
| `commit` | The full commit the review was started for, or `null` when git did not answer within 10 s. |
| `base` | The `--base` ref as it was given, or `null`. |
| `label` | The label of the job: the `--label` value, or the default `<project>: review`; `null` without `--label` when git did not answer within 10 s. |

The line names no verdict file: the private folder it was written in is removed before the line is printed, and the
counts above are what was read from it. Control and direction characters in `label` or `base` are written as `\u`
escapes, so the line is safe to show and parses back to the exact text.

A review that exits 0 on a clean commit gives the normal [pass stamp](#passed), and `passed --match review` shows it.
A later identical review is skipped by the strict rule of `run`: the same label, command, folder and code, and so also
the same base and the same fail-on, since both are part of the job's words. Only a pass of `dotime-queue review`
counts: a `run` of the same words under the same label is no stamp for a review. Another base, fail-on level or
command never skips, `--no-skip` runs it all the same, and a review that began with uncommitted changes runs and never
stamps. A review whose command has a hidden value (see **Secrets** under [`release`](#release)), such as
`-- node scripts/review.mjs --token <value>`, is never skipped and never stamps, alone and in a release: the journal
does not keep the value a stamp would be compared on. A value after `-t` or `-p` counts as hidden too, so a reviewer
that is given its prompt as `-p "<text>"` is never skipped: put such a value in a script file or in the environment.
Only the pass of such a review is left out of the stamps: a failure of it still shows in `passed`. Exit 1 and 4 never
stamp. A pass is skipped on only while it is the newest result of that same review on that commit: a later exit 1 or
exit 4 of it, such as one run with `--no-skip`, voids the pass, so the next review runs again, and a new pass brings the
skip back.

Exit 1 twice on unchanged code refuses the third run with exit 3, as for any check. The way out is to change the
code, or to pass `--after-fix "<note>"` to `review`, in front of the `--` when there is one; the note is stored in the
journal. Exit 4 never counts toward that [repeated-failure stop](#repeated-failures), and never counts as
[flaky](#flaky-checks).

The journal line gets `review`: `{ "verdict": "fail", "critical": 0, "high": 1, "medium": 0, "low": 0, "commit":
"<full>", "base": "<full or null>", "failOn": "high", "reviewer": "example-reviewer" }`, with `reason` for exit 4 and
the verdict `not-checked` then. Its `verdict` is `pass` only on exit 0 of a job that ran: on any other line a `pass`
is written as `fail` when the job ran and ended with exit 1, and as `not-checked` for any other end, and the `pass` is
kept as `commandVerdict`. So a verdict `pass` with a finding at or above `--fail-on`, which is exit 1, says `fail`
with the command's own word as `commandVerdict`. This rule turns only a `pass`: it leaves a `fail` or `not-checked`
as it finds it, so a job that was stopped after its review said `fail` keeps `fail` on a line that is not exit 1. It
keeps counts only, never the text of a finding. On a pass and on a fail its
`commit` is the `head` of the line; a line where the two differ is always `not-checked`. Exit 1 has the
[failure reason](#failure-reasons) class `review`, exit 4 the class `not-checked`.
A result counts only as the review job's own: a job that ends with 0, 1 or 4 without a summary of its own that says
the same, for that commit, is journalled as exit 4, `not-checked`, and `review` exits 4, so a job that crashed is
neither a pass nor a failure of the code. The job makes the folder of that summary only once the command has ended,
under a name the command is never given. The kind `review` is set by this command only; `run --kind review` is
refused with exit 2.

**What it is and is not.** The verdict is the review command's word. The queue checks that the file is there, well
formed and for this commit, and that a failing verdict stops a release; it does not check that a review took place.
It is no boundary against an agent that can change the review command, write the verdict file itself, or edit
`dotime.release.json`.

The MCP tool `queue_review` (see "Use with an MCP client" in the README) starts this
same command in a folder, with `base`, `failOn`, `label`, `maxWait`, `noSkip` and `afterFix`, and with no command of
its own: it never passes words after `--`, so the review command is always `review.command` of the committed
`dotime.release.json`. That file is also its level: a `failOn` weaker than the committed `review.failOn`, `high` when
the file gives none, is refused before anything starts, and the same or a stricter one is taken. The command line
keeps `--fail-on` as it is. `queue_job` reports the job: the exit code, the outcome word `passed` (0), `findings` (1),
`not-checked` (4), `refused` (3, and its text names `afterFix`), `gave-up` (75), `left` (130), `cancelled` (8),
`bad-input` (2), `timed-out` (124) or `could-not-start` (127); the journal's own word for a job that did not run to
its end, such as `stopped` for one a signal ended, whatever exit code `review` gave for it, and `lost` for one whose
queue process died; and `null` for any other end; `ok`, which is true only
for `passed`; and the `review` of the journal line as fields. The verdict in it is `pass` only for exit 0 of a job
that ran: the rule the journal line is written by is applied again when the line is read, so a line an earlier version
wrote never shows a `pass` it did not have. A verdict `pass` with a finding at or above `failOn` says `fail`, has the
outcome `findings`, and keeps the command's `pass` as `commandVerdict`. A review
skipped on its pass stamp has `skipped: true` and `stamp`, and no `review`. A pass or findings counts there only with
the journal line of the job's own queue process. The tool keeps the commit on HEAD when it is called, which `failOn` is
checked against: a job whose journal line ran on, or whose review names, another commit, because HEAD moved before
the review job started, gets `headMoved` (`from`, `to`), a text that says HEAD moved, and `ok` false. A job that
waited in line while HEAD moved is not checked anyway (exit 4): the review job compares HEAD with the commit `review`
read. If HEAD is on another commit when the review command ends, the review is not checked (exit 4), never a pass,
with the reason in `review`, and there is no `headMoved`: the job started on the commit the tool was called on, and
its review names that commit. When HEAD moves after the job has ended, the result of `queue_job` stays that of the
commit in `review`; `queue_passed` answers for the commit on HEAD now. The finding
lines in its output are untrusted text written by the review command. A lost review job says what a lost check says
and is never started again, whatever its stored request holds: it changed nothing live, so call the tool again.

`queue_passed` answers whether the commit is reviewed, by the rules of [`passed`](#passed) above, when it is given
`match` `review` and `kind` `review`. Its input `kind` keeps only the runs of that kind, and only a stamp whose `kind`
is `review` is one of a review: the job of this command, from `queue_review` or from the command line, where the review
command may also be given after `--`. Without `kind`, a later plain run whose label or command says review is found in
its place. A stamp of kind `review` carries `review`, the `failOn`, `base` and `commit` of that review and its counts,
and `command`, the review command that ran. It says that a review passed with these settings, not that the whole tree
passed at the committed level: compare `base` with what you need reviewed, where `null` is the whole tree, and `failOn`
with the level you need.

### `release`

```
dotime-queue release [--dry-run] [--cwd <dir>] [--label "<project>: <task>"] [--max-wait <min>]
```

Ships one commit, and only after its checks pass. The whole release is one queue job of kind `release`, with the
default label `<project>: release`, that holds one slot; every step runs inside it, in this order:

1. **Before anything is queued.** The folder (`--cwd`, else the current one) must be in a git repository, with a
   commit on HEAD and a clean tree, by the same rule as [`passed`](#passed), `dotime.release.json` tracked by git and
   byte for byte the one in the commit, which is the file the release and its job read (else exit 5), and no other
   release of the same repository may be running. A repository is its common git folder: the main worktree and every
   linked worktree of it are one repository, with one claim and one release history, while a separate clone is another
   repository. A `--cwd` in no git repository, or one that does not exist, is refused with exit 5 like the rest,
   whatever repository the current folder is in, and writes no line to the release log; with `--dry-run` it is
   exit 2. The claim is a file in `release-locks/`, taken with a hard link that
   only one process can make. The release job adds itself and the step it runs to it, so the claim stays held while
   the `release` process, the release job or that step lives: a deploy left running by a `release` process that died
   still holds it, and so does one left running by a release job that died while its `release` process lived: that
   process then marks only itself as left and keeps the file, and the next release frees it once the deploy has ended.
   Each is known by its pid and its start marks, the step by the process that leads its process group: a pid or group
   number the system has given to another process since then, such as a shell job or a dev server, holds nothing.
   A claim whose holders are all gone is freed through the same claim as the slot of a [cut-off run](#cut-off-runs),
   so two releases that find it at once cannot both take it. The refusal names the
   holders that live, such as `the release process pid 120, its deploy step pid 140 (node)`, and the claim's file
   (see **A stuck claim** below). The job then
   waits in line as any job does, and checks again, once it holds its slot, that HEAD has not moved and the tree is
   clean.
2. **Checks.** Each entry of `checks` is a [nested run](#run) with the label `<project>: <label>` and its command: it
   takes no slot, and it is skipped only by the strict rule of `run` itself (same folder, label, command line and code
   fingerprint, on a clean commit). A pass of another command under the same label never skips it. A check whose
   command has a hidden value (see **Secrets** below) is never skipped, since the journal does not keep the value a
   stamp would be compared on. A check that is refused because it failed twice on unchanged code exits 3 like any
   run. Any exit but 0 refuses the release.
3. **Security.** [`security`](#security), the full check, fresh on this commit and never skipped, with `--fail-on` from
   `security.failOn` (default `high`). Exit 1 (findings) and exit 4 (a check could not run) both refuse the release:
   not checked is never a pass. Without gitleaks on `PATH` every release is refused.
4. **Review**, when `review` is set: [`review`](#review) as a nested run of kind `review`, with the label
   `<project>: review`, `review.command`, `--fail-on` from `review.failOn` (default `high`), and as the base the
   commit of the previous release when there is one, else none. It is skipped only by the pass stamp rule of `review`
   itself, and a review command with a hidden value is never skipped. It reviews the commit of the release at the top
   folder of the released repository, wherever `release` was started; a review of any other commit, or one that left
   no result that could be read, refuses the release. Any exit but 0 refuses the release with the reason: exit 1
   (verdict `fail` or a finding at or above the limit) and exit 4 (not checked) alike, so nothing is built or
   deployed. A review that is refused because it failed twice on unchanged code (exit 3) refuses the release too, as
   a check does, and the reason names the way out: change the code, or run `dotime-queue review --after-fix "<note>"`
   and release again. When the commit of the previous release is not in the repository (a shallow clone, or a history
   that was rewritten), the review has no base: the release is refused with that reason before the review starts, and
   `--dry-run` shows the review step as `would be refused`. Fetch that commit; when it is gone for good, one release
   without `review` set gives the next review a base again.
5. **Build**, when set: a nested run of kind `build`, so it is never skipped. Any exit but 0 refuses the release.
6. **Clean tree again.** A step that changed a tracked file, or left a file git does not ignore, refuses the release.
   Up to here nothing was deployed.
7. A `started` line goes to the release log: the repository, the commit, the previous release, the check labels and
   their redacted commands, the security counts, the review verdict and counts when a review is set (`{ "verdict":
   "pass", "skipped": true }` only for a review skipped on its stamp), the other redacted commands and the time. It is
   written before the deploy starts; when it cannot be written the release is refused, since a release that died
   during its deploy could then not be told from one that never began. The release is refused as well when less of
   its job's run limit is left than the deploy, the rollback and verify after both may take at their limits, and
   when a stop signal has come by now.
8. **Deploy**, run directly inside the job: not through the line, the [repeated-failure stop](#repeated-failures), the
   wait limit or the skip rule. It gets `DOTIME_RELEASE_COMMIT` (the full commit) and `DOTIME_PREVIOUS_RELEASE` (the
   commit of the previous release, empty when there is none) in its environment, runs at the top folder with stdin
   closed, and has the run limit `run` would give a `deploy` job of the project. At the limit it gets TERM, and KILL
   after `limits.killGraceMs`. INT, TERM or HUP sent to the release while the deploy runs is passed on to it the same
   way, but only while the `release` process lives (see below).
9. **Verify**, when set: up to `tries` (1 to 20, default 3) runs of its command, `everySec` (1 to 300, default 10)
   seconds apart, each stopped after `timeoutSec` (1 to 600, default 60) seconds. The first exit 0 means verified.
   Verify gets the deploy's two variables and two of its own: `DOTIME_VERIFY_COMMIT`, the commit that should be live
   now, and `DOTIME_VERIFY_AFTER`, `deploy` or `rollback`. After the deploy `DOTIME_VERIFY_COMMIT` is the release
   commit. A verify command that checks which commit the target serves should check `DOTIME_VERIFY_COMMIT`, not
   `DOTIME_RELEASE_COMMIT`, or it can never pass after a rollback. No other step gets these two: the release job
   takes them out of the environment it was started with, so the checks, the deploy and the rollback never see them.
10. **Rollback**, only when the deploy failed, was cut off by its run limit or a signal, or verify never passed, and
   only when `rollback` is set and there is a previous release: the rollback command runs directly, with the same
   environment and run limit as the deploy, and then verify again when set, with `DOTIME_VERIFY_COMMIT` set to the
   previous release's commit and `DOTIME_VERIFY_AFTER` to `rollback`. The rollback never waits in line and is
   never refused for failing before. The deploy is never tried again. The rollback command must not wrap itself in
   `dotime-queue run`: inside the release that would make it a nested run again, under the skip rule and the
   repeated-failure stop it is kept out of.
11. An `end` line goes to the release log with the outcome.

| Exit | Outcome | Meaning |
| --- | --- | --- |
| 0 | `released` | Deployed, and verified when verify is set. It is the previous release of the next one. |
| 5 | `refused` | Stopped before the deploy: nothing was deployed. The reason is printed and logged. |
| 6 | `rolled-back` | The deploy or verify failed, the rollback ran, and verify passed after it: the previous release is live again. |
| 7 | `not-restored` | The deploy or verify failed and nothing could put the previous release back: no rollback is set, there is no previous release (a first release), the rollback failed, or verify failed after it. The live state may be broken. |
| 7 | `unknown` | A `started` line with no `end` line, or a release job that exited 0, 6 or 7 with no `end` line of its own: the release job died, or could not write the log, after its deploy began. |

The previous release is always the newest `released` one of the same repository whose `end` line says that verify
ran and passed, or that no verify was set; `unknown`, `rolled-back` and `not-restored` never are, so a release after a
failed one still rolls back to the last one that worked. For 7, the
release prints a `release: NOT RESTORED:` line and sends a [notice](#notices) as well, so a person looks at the live
state. A release that gives up waiting for a slot exits 75 and one that leaves the line on a signal 130, as `run`
does; both are logged as `refused`. One taken out with [`cancel`](#cancel) exits with the code of its release, as
said there. Bad words, a missing or invalid `dotime.release.json` and a bad field in it exit 2 before anything is
queued, with a message that names the field.

When the `release` process dies while its job runs, the queue stops the job, and the job sees that the `release`
process is gone: after its deploy began it writes an `unknown` end line and sends the notice before it ends, and
before that it writes a `refused` one. To the job and to its step relay, a `release` process that has died and that
its parent has not reaped yet (a zombie) counts as gone. The stop is not passed on to a deploy that runs then: a deploy
stopped halfway is the worst state to leave the live target in, so it is left to finish on its own, and so are a
rollback and a verify try. The claim stays held while that step lives, so no other release of the repository starts over
it. A stop sent while the `release` process lives, such as Ctrl-C, still stops the deploy. Such a step writes through a
small relay that leads its process group, so it never meets a broken pipe: once the `release` process is gone, or a
write to the job's output fails, its stdout and stderr go on to the file they already went to when that is a regular
file, and to `/dev/null` otherwise; a pipe is then let go of, with `/dev/null` put in its place, so a shell or an agent
that reads the release command's output to its end is not kept waiting for a step left to finish. The relay ends with
the step's own exit code or signal; a step ended by SIGPIPE ends it with 141 and one ended by SIGUSR1 with 128 plus its
number, as `run` gives them. A step's output is a pipe,
not a terminal, so a tool that colours only a terminal prints plain text there.

**A stuck claim.** A claim frees itself once the `release` process, its job and the step it ran have all ended. If a
release is refused because another one is running and none is, the refusal names the file, in `release-locks/` under
the state folder, with one file per repository. Look at the pids it names first: while one of them is a deploy or
rollback that still runs, wait for it. Only when no deploy, rollback or release of that repository is running, remove
that one file; leave the other files there alone.

The release job's own run limit is the limits of all its steps added up, with the deploy and the rollback at the
deploy limit and every verify try counted twice, plus 5 minutes, so the queue never stops a release before its own
steps do. Its failures never trip the repeated-failure stop, and it never gives a pass stamp. `run --kind release`
of any other command is refused with exit 2.

`--dry-run` reads and checks `dotime.release.json`, then prints the commit and whether the tree is clean, the previous
release, and each step in order with its redacted command, and for each check and the review whether `run` would skip
it now. It runs
nothing, writes nothing and queues nothing, and exits 0, or 2 for a bad config file.

```
release: dry run, nothing is run; repository /home/you/shop, commit 0a1b2c3d, tree clean
release: previous release 9f8e7d6c, the one a rollback goes back to
release: 1. check "shop: tests": would be skipped, passed on commit 0a1b2c3d; command npm test
release: 2. security: runs fresh on this commit, the full check, fail-on high; never skipped
release: 3. review: would run; base 9f8e7d6c, fail-on high; command node scripts/review.mjs
release: 4. build: would run, never skipped; command npm run build
release: 5. clean tree again: a step that changed the tree refuses the release before the deploy
release: 6. deploy: run limit 30 min; command npm run deploy -- --token "***"
release: 7. verify: up to 5 tries, 10 s apart, each stopped after 60 s; command node scripts/health.mjs
release: 8. rollback, only after a failed deploy or verify and with a previous release: command npm run deploy:previous
```

**The config file.** `dotime.release.json` lives at the git top folder and must be tracked, so a change to it shows in
review like any code: a file git does not track, such as one it ignores, refuses the release with exit 5. Each command
is a list of words, never a shell string: it is started without a shell. Every step, the checks, the security check
and the build as well as the deploy, verify and the rollback, starts at the top folder of the released repository,
whichever folder `release` was started in, so a relative path in a command is read from there. The variables that
name a repository to git, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY` and
`GIT_ALTERNATE_OBJECT_DIRECTORIES`, as a git hook sets them, are taken out of the environment of every step, so a
step's own git commands read the released repository too; a plain `run` leaves its job's environment as it is. Only
`deploy` is required; `checks` is a list of `{ "label", "command" }` with labels unique and without a colon; `review`,
when given, needs `command`, and takes `failOn` (`low`, `medium`, `high` or `critical`); an unknown field anywhere is
refused, so a misspelled `rollback` is never dropped without a word.

```json
{ "checks": [{ "label": "tests", "command": ["npm", "test"] }],
  "build": ["npm", "run", "build"],
  "deploy": ["npm", "run", "deploy"],
  "verify": { "command": ["node", "scripts/health.mjs"], "tries": 5, "everySec": 10 },
  "rollback": ["npm", "run", "deploy:previous"],
  "security": { "failOn": "high" },
  "review": { "command": ["node", "scripts/review.mjs"], "failOn": "high" } }
```

**Secrets.** Every printed line and the release log show commands with the value hidden as `***`: after a flag whose
name holds `token`, `key`, `secret`, `pass`, `auth`, `bearer`, `credential`, `cookie` or `session`, in both spellings
(`--token x` and `--token=x`); after `-t` and `-p`; the password in the value of `-u` and `--user` (`user:***`); in a
`NAME=value` word with such a name; after `Bearer`; in the value of an `Authorization:` or `Cookie:` header, or of a
header whose name ends in `key`, `token`, `secret` or `auth`, such as `X-Api-Key:`; and in the user and password of a
URL (the part between `://` and `@`). Hiding one value too many, such as the folder of `mkdir -p`, is the price of
never showing one. Each word is
looked at part by part, split at spaces, so `sh -c "deploy --token x"` is redacted too. Every `run`, the checks and
the build of a release included, keeps its command redacted the same way in the journal and in its slot file. The
environment is never logged. Only the
commands are redacted: what the deploy, verify and rollback print is your own output and is shown as it is. The
commands themselves get the real values, and the process list of the computer shows them while they run; keep real
credentials in the environment or in a file, not in the words.

**What it is and is not.** A release stops honest mistakes: untested code, a failed health check, a stale build, a
deploy over uncommitted changes, two releases racing each other, a change its review command failed. The review's
verdict is that command's word, not a boundary: the queue does not check that a review took place. It is not a
boundary against an agent that edits `dotime.release.json`, which can change any step, or that holds the deploy
credentials itself and can deploy without the queue. A staged rollout, such as a canary or a percentage of traffic,
belongs in your deploy command for now.

The MCP tool `queue_release` starts this same command in a folder, with `label`, `maxWait` and `dryRun` and no command
of its own, as a job that `queue_job` reports: the exit code, and the outcome word `released`, `refused`, `rolled-back`,
`not-restored`, `gave-up`, `left`, `bad-config` or `dry-run`. It deploys to the live target like the command. It is
never started again when it is lost, and a lost release job, or one that ended with no release exit code, says that the
deploy may have run, and may still be running if only the runner died; check `dotime-queue releases` and the live state
before releasing again: a release cut off after its deploy began is `unknown`, exit 7.

### `releases`

```
dotime-queue releases [--cwd <dir>] [--limit <n>]
```

Lists the releases of the repository (`--cwd`, else the current folder), newest first, at most `--limit` of them
(default 20), from the release log: the outcome, the commit, the previous release, the time, the checks and the
reason. Exits 0, or 2 for bad words or a folder outside git. The previous release of a refused release is the one that
was live when it was refused, also when the refusal came before the deploy; an `end` line written before this version
has none, and shows `previous none`.

```
releases: /home/you/shop, 3 of 3, newest first
rolled-back: commit 4d5e6f70, previous 0a1b2c3d, <date and time> UTC, checks tests, verify failed 5 times after the deploy
released: commit 0a1b2c3d, previous none, <date and time> UTC, checks tests
refused: commit 0a1b2c3d, previous none, <date and time> UTC, check "shop: tests" exited 1
```

### `setup`

```
dotime-queue setup [--write] [--cwd <dir>] [--mcp]
```

Puts the queue instruction into a project's agent instruction files, so the coding agents that work in it start
their heavy commands through the queue. The project folder is the one `--cwd` names; without it, the top folder of
the git repository the current folder is in, or the current folder outside git. The first line says which folder
was used. setup looks there for `AGENTS.md`, `CLAUDE.md` and `.claude/CLAUDE.md`. Each one it finds gets the
instruction block; when none exists, `AGENTS.md` is created with the block alone.

Claude Code does not read `AGENTS.md` when it finds a `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` in the
folder or above it. `CLAUDE.local.md` is one person's own file, usually kept out of git. When it is the only one of
those three in the project folder, it gets the block too, beside the `AGENTS.md` that other agents read, and setup
prints a note that says why; next to a `CLAUDE.md` or `.claude/CLAUDE.md` it is left alone, unless it holds the
block already. Adding the block there is safer than a warning alone: it is the file Claude Code reads, the change
sits between the markers, and a dry run shows it first. When no file in the project folder that Claude Code reads
gets the block and a folder above holds one, setup prints a note that names it and the `@` import line to add;
it never writes above the project folder.

A `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` without the block that imports `AGENTS.md` with an `@`
line (such as `@AGENTS.md`, or `@../AGENTS.md` in `.claude/CLAUDE.md`) is not given a copy of its own: Claude Code
reads the block through the import. setup prints `would skip` or `skipped` for it, with the reason. An `@` inside
a code span or a fenced code block is no import.

Without `--write`, setup is a dry run: it prints `would create`, `would add the block to` or `would update the block
in` for each file, then the block, and changes nothing. With `--write` it makes those changes and prints `created`,
`added the block to`, `updated the block in` or `unchanged:` for each file, then a `changed:` line that names every
file it wrote, or `changed: nothing`.

The block starts with the line `<!-- dotime-queue setup: begin; ... -->` and ends with
`<!-- dotime-queue setup: end -->`. A file without the block gets it at the end, after a blank line; a file with it
gets only the lines from the begin marker to the end marker replaced. Every other byte of the file stays as it was,
so running setup again changes nothing until the block's text changes in a newer version. A file whose lines end in
CRLF gets the block in CRLF too. Marker lines inside a fenced code block are an example and do not count; spaces
after a marker do not matter. A file with a begin marker and no end marker, with two blocks, or with the end
before the begin, is not changed: fix the markers by hand.

setup writes only inside the project folder, and only the files it names. A `CLAUDE.md` that is a link to
`AGENTS.md` is written once; an agent file that is a link to a file outside the project folder is refused, and so
is one with a second hard link, since that other name may be outside the project folder. A missing `AGENTS.md`
is created only when no file or link of that name exists, so a dangling link is never followed. Before
anything is written, every file to change is checked: when one cannot be read or written (a read-only file, for
example), setup names it, writes nothing and exits 1. It never writes the state folder. Without `--mcp` it reads
`config.json` there, for the health gate below; with `--mcp` it reads nothing there.

Without `--mcp`, setup then reads the [health gate](#health-gate) once, as `status` does, with the limits in
`config.json`. Reading that file prints the same warnings on stderr as in every other command: `setting ignored: ...`
for a value that does not fit or a name that is not known, and `config.json ignored: ...` for a file that is not
valid JSON or cannot be read. setup still does its work then, and its exit code does not change. Only when the gate is
shut now, which on a small computer can be the case right after install, it prints why, that jobs wait until it
opens, and for low memory or disk the hint a waiting `run` prints:

```
health gate: shut now: memory too low: 12% free, 20% needed; jobs wait until it opens
hint: the job starts once there is more free memory; to start with less, lower health.minFreeMemPct in ~/.dotime/config.json
```

While the gate is open it prints nothing more, and a reading that fails prints nothing and never fails setup.

`--mcp` also prints the settings for the [MCP server](../README.md#use-with-an-mcp-client): the generic
`mcpServers` entry with `"command": "dotime-mcp"`, the command that adds it to Claude Code, and the entry for a
clone that was not linked, with the full path of its `mcp/server.mjs`. It writes no MCP settings file.

setup exits 0 when it is done, also as a dry run, 1 when a file cannot be read or written, and 2 for an unknown
option, a `--cwd` that is not an existing folder, or, without `--cwd`, a current folder that was removed.

## Projects and kinds

The project of a job is the label text before the colon. That text may be at most 40 characters: a longer one is
not taken as a project name, so a sentence with a colon in it does not make a new project. Without a project in the
label, the project is the name of the git repository the job runs in (a linked worktree counts as its main
repository), and outside git the name of the folder.

The kind groups similar jobs for the run limit. It is read from the label's task part (the text after the project
prefix) and, only when that matches nothing, from the command. In each, it is the first match in this list, read
from the top: `deploy tests` is a `deploy` job, and `build tests` is a `test` job.

| Kind | Words |
| --- | --- |
| `debug` | `debug`, `repro`, `bisect`, `probe`, or a question mark in the label's task part. See below. |
| `deploy` | `deploy`, `release`, `publish` |
| `security` | No words: only [`dotime-queue security`](#security) and `--kind security` set it, so `shop: security tests` stays a `test` job. |
| `release` | Never guessed: only [`release`](#release) sets it, on the one job that holds a whole release; `--kind release` on another command exits 2. |
| `review` | Never guessed: only [`review`](#review) sets it, and `--kind` does not take it (exit 2). A `review` job is skipped on a pass stamp like a check. |
| `test` | `test`, `tests`, `check`, `suite`, `spec`, `e2e`, `vitest`, `jest`, `playwright`, `node --test` |
| `build` | `build`, `bundle`, `compile` |
| `lint` | `lint`, `typecheck`, `tsc`, `format` |
| `other` | anything else |

In the command, a `debug` word followed by `=` does not count, so `DEBUG=1` does not make a debug job.

## Run limits

Without `--max-run`, the journal decides the limit. Only passed runs count (exit 0), from the job's own project,
at most `limits.windowDays` (14) days old:

- With at least `limits.minSamples` (5) passed runs of the same command: `limits.p90Factor` (1.5) times their 90th
  percentile.
- Otherwise, with that many passed runs of the same kind: the same formula over those runs.
- Otherwise: `limits.defaultMin`, 30 minutes.

A measured limit is never below `limits.floorMin` (10 minutes). A `debug` job gets `limits.debugMin` (15 minutes)
instead. Even before it has 5 passed runs, a command's own runs count: when 1.5 times its longest passed run is more
than the limit above, that becomes the limit. Passed runs under `--max-run` count as history too.

**The 30-minute trap.** Until a command, or its kind in that project, has enough passed runs, its limit is
`limits.defaultMin`, 30 minutes. A command that normally takes longer is stopped at 30 minutes every time. A stopped
run is not a pass, so it never builds a history and the limit never grows. Two such stops on unchanged code also
lead to a refusal (see [Repeated failures](#repeated-failures)). The fix: pass `--max-run <min>` to that command, or
raise `limits.defaultMin` in `config.json`.

Two commands count as the same when they have the same stem: the program and its task, without paths, flags and
variable assignments (`npm run build -- --watch` and `npm run build` share the stem `npm run build`). Labels and
`--kind` do not split a stem: `npm test -- a.test.js` and `npm test` are both `npm test`. Many quick partial runs
can pull the learned limit of the full suite down; if that happens, give the full suite `--max-run`.

A job that reaches its limit ends `run` with exit 124. Before that, its whole process group receives TERM and,
`limits.killGraceMs` (10 seconds) later, KILL. With `--priority` the stop moves out to `limits.priorityGrace` (2)
times the limit, and reaching the limit itself only prints a warning. When the last KILL is refused, for example
for a process that runs as another user, the job is still there: `run` then prints `timed out: exit 124, stop failed
after N min, KILL refused for group 48210 (EPERM), pid 48215 (EPERM)` instead of `stopped after N min`, naming the
group when the signal to the whole group was refused and each process that refused it, and the journal line gets
`stopFailed` with the same reason. The slot is freed either way, because `run` itself ends.

**Long-run notice.** A job that runs much longer than usual gets one notice and keeps running. `run` prints it,
and it goes out as a [notice](#notices): to `notify.log`, as a desktop notice, and into `notices/`. The mark
is `limits.longRunFactor` (2) times the 75th percentile of the same runs (at least `limits.floorMin`), or
`limits.longRunUnmeasuredMin` (20 minutes) when there are fewer than 5 of them. A command with a few passed runs of
its own raises the mark to 2 times their 75th percentile, when that is more. No notice is sent when the mark is not
earlier than the stop.

## Repeated failures

When the same check failed twice in a row within `limits.failWindowHours` (6), and neither the commit nor the
uncommitted and untracked files have changed since, a third run is refused: `run` prints a `refused:` line and
exits 3. The way out: change the code, or pass `--after-fix "<note>"` in front of the `--` (for a review:
`dotime-queue review --after-fix "<note>"`, as its `refused:` line says). A failure is a non-zero
exit or a stop at the run limit. Runs that were stopped by a signal, commands that could not be started, and runs
that `security` or `review` found not checked (exit 4, class `not-checked`) do not count.

Renaming the label does not reset the count. Earlier runs belong to a check when they carry its label, and runs
under another label still belong when command, project and folder are all identical.

What is compared between the failures and the new run:

- the command line: a new run of the check with another command is let through, and two failures count as the same
  failure twice only when they ran the same command, told by `cmdKey` as for a pass stamp;
- the commit;
- uncommitted changes to tracked files, wherever they are, and the list of changed and untracked paths as
  `git status` prints it;
- the content of untracked files that git does not ignore, up to 2000 files. A file above 1 MB, or one that would
  take the total past 32 MB, counts by its size and modification time;
- files the job's command mentions by path: their content, when they are smaller than 4 MB.

All of this is hashed on the computer; the journal keeps only a short hash, in the field `fp`.

Two groups of untracked files are skipped, because a check rewrites them itself: files inside a folder named in
`outputDirs`, at any depth, and files ending in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.ico`, `.bmp`,
`.mp4`, `.webm`, `.mov`, `.pdf`, `.zip`, `.gz`, `.tgz` or `.log`. Tracked files are never skipped. If your fix
changes only such untracked files, the code counts as unchanged: pass `--after-fix "<note>"`.

## Flaky checks

A check is flaky when, within the last `flakyWindowDays` (14) days, it both passed and failed on the same commit in
the same folder, each time from a clean tree. The same code gave two results, so a failure of it may come from the
test or the machine and not from the change at hand. Checks are told apart the way
[Repeated failures](#repeated-failures) tells them apart: by label, else by command, project and folder. Runs count
together only when they also ran the same command, told by `cmdKey` as for a pass stamp, so a pass of `true` under a
check's label never makes a real failure of it look flaky; the note of `run`, `dotime-queue flaky` and the `history`
counts use the same rule.

Only runs that ended by themselves count: a pass is exit 0, a failure any other exit. A run that hit its run limit,
was stopped, refused, skipped, gave up, left the line or could not start never counts, and neither does a run that
began with uncommitted changes or outside a git checkout, or a [`review`](#review) that was not checked (exit 4). A
review that passed and failed on one commit is flaky like any check.

The flag is advice only. It changes no exit code, no skip and no refusal, and nothing is run again. When a run of a
flaky check fails, `run` prints one more line after the job ends; the run that just failed counts, so a check that
passed earlier on this commit is flagged at its first failure. A `refused:` line of a flaky check ends with the same
note, and `queue_job` gives it in its `flaky` field.

```
dotime-queue: flaky: this check passed and failed on the same commit 3 times in 14 days, last 2 h ago; the failure
may not come from your change
```

`3 times` counts the commits, and `once` stands for one. `dotime-queue flaky` lists the flaky checks, and `history`
counts them per project.

## Failure reasons

A run that failed, hit its run limit or was stopped gets a `reason` in its journal line: `{ "class": ..., "sign": ...
}`, with `alsoSaw` and `source` where they apply. A passing run and every other outcome get no such field. The reason
only records: it changes no exit code, skip, stop, flaky flag or limit.

The job's stdin, stdout and stderr are the queue's own, as they are without reasons: nothing comes between the job
and its output, so a process it leaves behind keeps writing, and order and speed stay as they were. Before the job
starts, the job wrapper notes what its stdout and its stderr are. After a run that exited with a code other than 0,
and only then, it reads back what the run added to them where they are regular files, as when an agent's tool sends
the output to a file: from the size the file had when the job started to its end, at most the last 64 KB, through a
separate read-only open of the same file. The path is found from `/proc/self/fd` on Linux and with `lsof` on macOS,
and is used only if it still names the same file. Output that was there before the run is never read, stdout and
stderr in one file are read once, and the reading takes at most 2 s. Only the class is kept: the journal never holds
output, so it holds no secret from it. A terminal, a pipe or anything else that is not a file is never read; a failure
is then class `unknown` with `source` `tty`, `pipe` (a socket counts as one) or `other`, and `unread` when a file
could not be read back. A run limit or a stop is known without the output.

| Class | When |
| --- | --- |
| `run-limit` | The run limit stopped the job (outcome `timed-out`). |
| `signal` | The job was stopped by a signal, named in `sign` (outcome `stopped`). |
| `memory` | `ENOMEM`, `JavaScript heap out of memory`, or `Killed` with exit 137 (the memory killer; this wins over `signal`). |
| `disk` | `ENOSPC`, `no space left on device`. |
| `files` | `EMFILE`, `ENFILE`, `too many open files`. |
| `port` | `EADDRINUSE`, `address already in use`. |
| `network` | `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `socket hang up`, `getaddrinfo`. |
| `test` | A test runner's failure summary: `# fail N` or `ℹ fail N` (node:test), `Tests: N failed` and `FAIL` (vitest, jest), `N failing` (mocha), `N failed` (pytest), `--- FAIL` (go), or an assertion error. |
| `build` | `error TS` (tsc), or a compiler's `error:` with a file and line. |
| `security` | Given by [`dotime-queue security`](#security) only, for exit 1: it found a secret or an advisory at or above its limit. |
| `review` | Given by [`dotime-queue review`](#review) only, for exit 1: the verdict is `fail`, or a finding is at or above its limit. |
| `not-checked` | Given by `dotime-queue security` and `dotime-queue review` only, for exit 4: nothing was found, but a check that applies could not run, or the review's verdict could not be trusted. Never counted by the repeated-failure stop or as flaky. |
| `unknown` | None of these. `source` says why the output was not read (see above), or is `lost` when the wrapper sent no reading. |

A run limit comes first, then a signal. A test or build summary wins over an environment sign, which is then named in
`alsoSaw`: an environment error inside a failing test still counts as a test failure. Of two environment signs, the
class higher in the table wins. `sign` is always one of the fixed words above, never text from the output.
When a run nested in a job fails, the job's own reason gets `via: "nested"`: the nested run's line holds the failure,
and `reasons` counts it there only. `dotime-queue reasons` sums the reasons up, and `queue_job` gives the reason of a
finished job in its `reason` field.

## Isolated runs

Agents that work side by side in one checkout edit the same files. An isolated run gives each job a checkout of its
own, and brings its work back only after a check passed on the result:

```
dotime-queue run --isolate --label "shop-api: rename price field" -- <agent or edit command>
dotime-queue worktrees
dotime-queue integrate <id> -- npm test
dotime-queue discard <id> [--force]
```

**`run --isolate`.** The folder must be in a git repository with at least one commit and a clean working tree, by
the rule the journal uses: no tracked changes and no untracked files that are not ignored. Otherwise `run` exits 2,
for example `dotime-queue: --isolate needs a clean working tree; /src/shop-api has 2 uncommitted changes or untracked
files; commit or stash your changes first; nothing was started`. A detached HEAD is fine: the job starts from the
commit. The job then waits in line like any other. Once it holds its slot it gets a new id of 8 hex digits, a branch
`dotime/<label>-<id>` (the label in lowercase letters, digits and dashes, at most 40 characters; `job` without a
label) and a folder `<repo>-<id>` in `worktrees/` of the state folder, made with `git worktree add` at the commit the
job was queued on. A branch, folder or id that is already there is never reused: a new id is picked. A job that is
refused (exit 3), gives up waiting (exit 75) or leaves the line (exit 130) never gets a worktree. The command runs in
the worktree, in the same subfolder `run` was started in, under the same slot, gate, limit and repeated-failure rules
as any job. It is never skipped, since it changes files, and a pass in a worktree is no pass stamp for the checkout.
The check is still the one of the folder `run` was started in, so the repeated-failure stop and the flaky flag count
isolated runs and plain runs of one check together.

A fresh worktree holds only what git tracks: no installed packages, no `.env`, no build output. The setting
`isolateLinks` names paths to link into it from your checkout, such as `["node_modules"]`; a path is linked only when it
exists in the checkout and git ignores it there. The links are never committed, and removing a worktree removes only
the links, never what they point to. A job that writes into a linked folder writes into your checkout's copy.
The queue never commits a `node_modules` folder at any depth, also one git does not ignore, nor the paths of
`isolateLinks`; such untracked paths do not count as uncommitted changes either. A change to a tracked file inside
`node_modules` still counts, so `integrate` refuses the job until it is committed.

After exit 0, changes the command left uncommitted are committed on the job's branch as `dotime: <label>` with the
repository's own name and e-mail, and two lines follow:

```
dotime-queue: committed: 1 change on branch dotime/shop-api-rename-price-field-3fa9c2d1 as 9b1e0c4a "dotime: shop-api: rename price field"
dotime-queue: isolated in ~/.dotime/worktrees/shop-api-3fa9c2d1 on branch dotime/shop-api-rename-price-field-3fa9c2d1; integrate with: dotime-queue integrate 3fa9c2d1 -- <check>
```

Without a configured `user.name` and `user.email` (or the `GIT_AUTHOR_` and `GIT_COMMITTER_` variables), or when a
commit hook refuses, the changes stay uncommitted and a `not committed:` line says so; `integrate` refuses such a job
until they are committed. Without the name and e-mail a second line gives the steps in order, since the merge commit of
`integrate` needs them as well:

```
dotime-queue: to integrate it: 1. git -C <top folder> config user.name "<name>" and git -C <top folder> config user.email "<e-mail>"; 2. commit the change in <worktree> on branch <branch>; 3. dotime-queue integrate <id> -- <check>
```

The top folder in the two `git` commands is written as one word of a POSIX shell: in single quotes when it holds a
space, a quote or another character a shell would act on, so the commands work when pasted.

After a failure, a timeout or a stop, the worktree is kept as it is, nothing is committed, and the line is
`dotime-queue: kept <folder> on branch <branch> for a look; remove it with: dotime-queue discard <id>`. The journal
line of an isolated run adds `isolate`: `{ id, branch, worktree, base, baseBranch }`, where `baseBranch` is null on a
detached HEAD.

**`integrate <id> -- <check command>`.** Run it in a folder of the same repository. It refuses with exit 2 and
changes nothing when the check command is missing, the job did not end with exit 0, the job's worktree has
uncommitted changes, your checkout has uncommitted changes, or your checkout is not on the branch the job started
from (the message names the branch to switch to). Then it makes a temporary worktree at your HEAD, detached, and
merges the job's branch there with `git merge --no-ff` as `dotime: integrate <label>`. A conflict aborts the merge,
removes the temporary worktree, names the files and exits 1; the job is kept. The check then runs in the temporary
worktree through the queue, labelled `<job label>: integrate`, with `isolateLinks` linked. When it fails, its exit
code is passed on and nothing else changes. When it passes, your branch is fast-forwarded to the commit the check
passed on. If your branch moved while the check ran, nothing is changed and it says to run `integrate` again. Only
after the fast-forward are the temporary worktree, the job's worktree and its branch removed (`git branch -d`). When
git reports a failed fast-forward, HEAD is read again: at the checked commit it counts as done, and anywhere else but
where it was, the message says where HEAD is now instead of `nothing was changed`. A job
whose branch is already in your HEAD, for example one that changed nothing, is just removed. Two jobs integrated one
after the other both land: the second is merged onto the first. Two started at the same time never both move your
branch: the second finds it moved and asks to run `integrate` again.

Removing the job's worktree also removes the files in it that git does not track, such as an `.env` or build output
the job made, and a `node_modules` folder left out of the commit; the end line then adds `removed <n> ignored files
from the job folder`. Copy out what you want to keep before you integrate. A change to a tracked file made in the job's
worktree while the check ran keeps the worktree, and the line says so. The git steps that run hooks or change files
(`worktree add`, the commit, the merge and the fast-forward) have no time limit, so a slow hook is never cut off
halfway. The other side of that: a `post-checkout` hook that hangs during `worktree add` holds the job's slot until
you stop it, because the run limit starts only when the command does.

The temporary worktree is `<id>-integrate-<pid>-<random>` in `worktrees/`, with a file `<name>.owner.json` that holds
the start time of the `integrate` process. When that process was killed before it could clean up, the next
`integrate`, `discard` or `worktrees` removes the leftover: one whose process is gone, or whose pid now names a
process that started at another time.

**`discard <id> [--force]`.** Removes the job's worktree and branch. Without `--force` it refuses with exit 2 while
the branch has commits that are not in the branch the job started from, or the worktree has uncommitted changes,
and says how many, or when git cannot count those commits. A worktree folder that was deleted by hand is forgotten by
git with `git worktree remove --force <folder>`, for that one folder only. The queue never runs `git worktree prune`,
which would also forget your own worktrees whose folders are missing at that moment, with what they have staged. A
job marked as running whose process is gone is discarded like an ended one; a pid that now names a process that
started at another time, as after a restart, does not count as the job's.

`discard` and `integrate` refuse, with exit 2 and nothing removed, a state file naming a folder, branch, base or links
the queue would not have made: a folder that is not a `worktrees/<name>-<id>` folder of this state folder, a branch
that is not `dotime/<label>-<id>`, a base that is not a commit id, or links that leave the job's folder. The git
variables that point git at another repository (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`,
`GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`), as a hook sets them, are dropped from the queue's own git
calls. A bare-repository setup that works only through such a variable, such as dotfiles kept with
`GIT_DIR=~/.cfg`, is therefore seen as outside git.

A worktree is a separate folder, not a sandbox: the job runs as you, with your files, network and keys, and git runs
the repository's own hooks and filters in it as your own git does. See [Trust boundary](../SECURITY.md#trust-boundary).

**`worktrees`.** One line per kept job, oldest first: `worktree <id>: "<label>", branch <branch>, folder <folder>,
<outcome>, <n> min old`, with the exit code after a failure and `folder missing` when the folder is gone; or
`worktrees: none`. Exits 0.

Nothing here ever stashes, resets or force-pushes, and no branch with unmerged commits is deleted without
`--force`. The state of each kept job is a file `worktrees/<id>.json` in the state folder, so `integrate` and
`discard` work after a restart.

## Scheduled jobs

A scheduled job is a `run` that the queue starts by itself at set times, such as the full suite every night or a lint
every hour. Nothing of the queue keeps running for it. One small system entry starts `dotime-queue schedule tick`
every minute; the tick reads `$DOTIME_HOME/schedule.json`, starts each job that is due, and ends at once. The rules for
when a job is due live in the queue itself, so they are the same on macOS and on Linux.

```
dotime-queue schedule add --label "shop-api: suite" --cron "0 2 * * *" --no-skip -- npm test
dotime-queue schedule add --label "shop-api: lint" --every 1h --cwd ~/code/shop-api -- npm run lint
dotime-queue schedule install --dry     # show the system entry it would write
dotime-queue schedule install
```

**A scheduled run is a normal run.** The tick starts `dotime-queue run --label <label> [--isolate] -- <command>` in the
job's folder, as a process of its own that it does not wait for, so the tick never waits for a slot. That run waits in
line, passes the health gate, runs under its learned limit and is journalled like any other; a check that already
passed on the commit is skipped, two failures on unchanged code refuse the next start with exit 3, the flaky note and
the done notice work as usual. A scheduled run and a manual run with the same label are one check to all of these. Its
journal line carries `scheduled` with the job id, which a manual run's line never has. Its output replaces the last one
in `schedule-runs/<id>.log` in the state folder.

**`add`** prints the new id, 8 hex digits, what the job runs and where, and the next run time. It needs a label, with
the limits of `run --label` (at most 200 characters, no control characters or direction marks), and exactly one of:

- `--every <step>`: a whole number with `m`, `h` or `d`, such as `15m`, `2h` or `1d`, at least `1m`. The job is due
  at the moment it was added plus whole steps.
- `--cron "<expr>"`: the standard five fields, minute (0-59), hour (0-23), day of month (1-31), month (1-12) and day of
  week (0-7, where 0 and 7 are Sunday). Each field takes `*`, a number, a range `a-b`, a list `a,b` and steps `*/n`
  and `a-b/n`; names such as `MON` and the `@daily` forms are not taken. When both day fields are restricted, a day
  that fits either one counts, as in every cron; as in Vixie cron and cronie, a day field that starts with `*`, such
  as `*/2`, counts as unrestricted, so `0 9 */1 * 1-5` runs on weekdays only. The times are read in **this computer's
  own time zone**, not in `DOTIME_TZ`, and `add` and `list` print them in that zone. When the clock shifts, the queue
  does as cronie does. A fixed time (minute and hour fields that do not start with `*`) that the clock skips when it
  moves ahead runs once, right after the jump; one it repeats when it moves back runs once, the first time. A job
  with `*` in its minute or hour field, such as `*/15 * * * *`, follows the clock: it runs at the times the clock
  shows, also twice in a repeated hour, and not in a skipped one. An `every` job steps in real time and does not see
  a shift. An expression that names a day that never comes, such as the 30th of February, is refused.

The job runs in the current folder, or in `--cwd`. `--isolate` makes each run an [isolated run](#isolated-runs).
`--no-skip` starts each run with `run --no-skip`, as in the nightly example above. Without it, a nightly suite on a
commit that has not changed is skipped after its first pass, so a break that comes from outside the code, such as a new
dependency version, the date, or an outside service, is never caught. A missing label, a bad step or expression, a
missing command after `--`, a folder that does not exist and any other flag exit 2 and store nothing. Without the tick
installed, `add` prints one hint on how to install it.

**`list`** prints one line per job, or `schedule: none`:

```
schedule 0a1b2c3d: "shop-api: suite", cron 0 2 * * *, no-skip, enabled; command npm test, in /srv/shop-api; next: <date and time> CET; last: ran, exit 0
schedule 4e5f6a7b: "shop-api: lint", every 1h, disabled; command npm run lint, in /srv/shop-api, isolated; next: none; last: missed 3 runs
```

`no-skip` shows a job added with `--no-skip`, `isolated` one added with `--isolate`. The command is shown with its
secret values hidden, as the journal keeps it; `schedule.json` keeps the real words, which the tick runs. `last` is the
newest journal line of the job. **`remove`**, **`enable`** and **`disable`** take the id; an unknown id exits 2. A
disabled job is never started; once enabled again, its due times count from that moment, so the time it was disabled is
not reported as missed.

**`tick`** prints nothing and exits 0 when nothing is due. A tick that finds another tick at work, by the lock file
`schedule.lock`, exits 0 at once; so a slow tick never runs twice at the same time. For each enabled job it looks at
the due times since the last one it handled:

- the newest one: the job is started, once, even when it is late;
- every one before the newest, because the computer slept, the tick was not installed or a tick came late: one
  journal line with outcome `missed`, the number of missed times and the oldest and newest of them, and one notice,
  `dotime: missed <label>` / `<n> runs missed while the tick did not run; running once now`. Then the job runs
  **once** to catch up, never once per missed time, and goes on at its normal times. Each due time is either started
  or counted as missed; none is dropped without a word;
- its last scheduled run still waits or runs (its process is alive and is the one that was started, checked the way
  slots are, against the start time read right after the run was started, so a slow notice before the start never
  makes a live run look gone): no second start, and one journal line with outcome `busy` for that due time. Runs
  never pile up. A run whose pid could not be saved counts as still going until a journal line of the job from its
  start on comes, for at most a day;
- its last scheduled run is gone with no journal line of its own, as after a restart: each tick first journals the
  [cut-off runs](#cut-off-runs) it finds in the slots, and a last run that never reached its slot gets a line with
  outcome `lost`, `lostPid` and `lastStart` from the tick. The job then counts as free, and the rules above decide:
  it starts once, with one `missed` line when due times passed meanwhile, never a burst.

The tick saves the due time, and that a start is under way, in `schedule.json` before it starts the run, and the
run's pid after. When that first save fails, for example on a full disk, it starts nothing, journals nothing and
exits 1, so the same run is never started each minute. A job whose folder is gone gets a `could-not-start` line with
exit 127; those lines are left out of the wait median and p90 of `history`. A `lastDue` that is not a time, or lies
more than 2 minutes ahead, is said once, and the job's due times count from now.

`schedule.json`, its lock, `schedule.log`, `schedule-notes.json` and the run logs are written for their owner alone
(mode 600). The tick runs nothing, and exits 1, while `schedule.json` belongs to another user or its group or other
users may write it: the file names the commands it runs. `schedule add`, `remove`, `enable` and `disable` refuse such
a file the same way, with exit 1, so they never rewrite it as yours. The tick also exits 1 when `schedule.json`
cannot be read or is not valid; its jobs are kept as they are. It skips, with a message, a job in the file that is
not complete. Each of these problems, and a save that fails, is sent as one notice, `dotime: schedule not run`,
`dotime: schedule cannot be used` or `dotime: schedule tick stopped`, with the fix, such as `chmod 600 <file>`;
`schedule-notes.json` keeps which ones were sent, so the next ticks do not send them again. A broken file is told
again once it changes, and a problem that went away and comes back is told again. A notice is sent only once that
record is saved, so it is never sent each minute; when even that file cannot be written, as on a full disk, the
notice goes out on the tick in minute 0 of each hour instead, so it is still told, at most once an hour.

**`install`** writes the one system entry and starts it; `--dry` prints what it would write and run, and changes
nothing. On macOS it is the LaunchAgent `~/Library/LaunchAgents/com.deployontime.schedule-tick.plist`, with an
empty `StartCalendarInterval`, which fires at the start of every minute as cron does, loaded with `launchctl
bootstrap`. The minutes the Mac sleeps through give one tick on wake, and the tick does not drift against the
clock. A tick installed by an older version runs every 60 seconds from when it was loaded; run `install` again to
switch it. On Linux, when `systemctl --user` works, it is the user service
and timer `dotime-schedule-tick` in `~/.config/systemd/user`, enabled with `systemctl --user enable --now`; a user timer
runs only while you are logged in, unless `loginctl enable-linger` is on for your account. The service has
`KillMode=process` so the runs the tick starts outlive it; while one still runs, systemd may log `Found left-over
process ... in control group while starting unit` at the next tick, which is expected and harmless. When the `launchctl`
or `systemctl` call fails, `install` says so, removes the files it wrote and exits 1. Elsewhere it prints the line to
add with `crontab -e` and exits 1: the queue never edits your crontab. A `%` in a path is written as `%%` in the systemd
units and as `\%` in the crontab line, and a `$` as `$$` in `ExecStart=`, so each means itself. The entry names the
absolute paths of `node` and `cli.mjs` and passes on `PATH`, the state folder, and `DOTIME_TZ`, `DOTIME_NOTIFY`,
`DOTIME_NOTIFY_CMD` and `DOTIME_EXIT_CODES` when they are set, so run `install` from a shell in which your job commands
are found. For `node`
it takes a `node` on `PATH` that leads to the running one, such as Homebrew's `/opt/homebrew/bin/node`, rather than
the folder named for its version, so a node upgrade does not leave the entry pointing at nothing; after you switch to
another node, run `install` again. Install writes its files with mode 600 (and makes one that exists 600) and keeps
only the absolute `PATH` entries, with one warning naming the ones it dropped. The tick passes only those entries on to
the scheduled jobs: a relative entry such as `node_modules/.bin` is dropped, so call such a tool by its path, for
example `./node_modules/.bin/eslint`. A `schedule.lock` with a live pid but no start time in it is taken over once it
is 2 minutes old; a lock held for over 10 minutes by a live tick sends one notice per holder, naming its pid, and is
never taken over. The tick's
own lines go to `schedule.log` in the state folder. **`uninstall`** stops and removes the entry; a crontab line is left
for you to remove.

Not the same as the [scheduled-job report](#scheduled-job-report): that report only reads the launchd jobs you made
yourself and tells whether they ran well. `schedule` runs jobs of its own through the queue.

## Cut-off runs

A restart, or a queue process that is killed, can cut off a job while its command runs. A process cannot carry on
from the middle, so the queue records the run instead: it never vanishes. Once a job has started its command, `run`
keeps the fields of its journal line in its slot file. The next queue command that finds the slot of a holder that is
gone, or whose pid now belongs to a later process (`status`, a `run` that waits, the reaper, the schedule tick, the MCP
server), journals that run once with outcome `lost`, `exit` null, its label, project, folder, command, start and
commit, `endedAt` set to when it was found, `reason: { "class": "lost", "source": "slot" }`, and for an isolated run
the `isolate` fields that name the worktree it left, so it can be looked at. The slot file is first claimed with a
hard link into `lost/`, under a name fixed by the run (its pid, its start and the start of its command); only one
finder can make that link, so several of them at the same moment write one line, and a finder with an old reading
never frees the slot of the job that holds it now. A holder that was still in line or claiming its slot writes no
line, and neither does a run that wrote its own line before it died; its slot is freed through the same claim. A
claim whose finder died is finished by the next finder after a minute, and a line that could not be written stays
claimed for it.

When such a holder's job left processes running in its process group, they are stopped first: the finder sends TERM
to this user's processes in the group, KILL to those still there `limits.killGraceMs` (10 seconds) later, and the slot
stays held, so no other job starts in it, until the group is empty; the `lost` line then gets `leftInGroup` with
`stoppedBy`, or with `stoppedBy` null and `refused` when processes were still there a grace after KILL. Each look
takes one step, so `status` and a waiting `run` never wait for the grace. A group is signalled only while it is
provably the job's own: its leader, the wrapper, is gone (no new process can get the group's id while it has a
member), or is still the wrapper by its start. A live process with that pid that started at another time leads a new
group, which is never signalled.

An isolated run that is cut off while `git worktree add` makes its worktree gets no line: its command never started.
Its worktree may remain under `$DOTIME_HOME/worktrees`; `dotime-queue worktrees` lists it and `discard` removes it.

On Linux `ps` counts the age of a process from the boot, so when the clock is set by more than a few seconds every
live process seems to have started at another time. A holder whose pid is alive and whose age alone disagrees is
therefore taken for gone only once its job's process group is gone too, and `status` writes nothing for a live run.
On Linux the slot also keeps the process start in clock ticks since boot and the boot it belongs to, so a clock change
cannot make a live holder look gone; the same goes for the other files below, the schedule lock, the tick's last run,
the MCP runner and the owner files of `integrate`.

A `lost` line means the machine or the queue process died, not the code. It counts in no failure rule: not for the
[repeated-failure stop](#repeated-failures), [flaky checks](#flaky-checks), [run limits](#run-limits), pass stamps or
the [extra slots](#extra-slots). `history` counts it as `lost N` and `reasons` on a line of its own.

A `dotime-queue run` that is cut off cannot be started again by the queue: the caller that waited for it is gone too.
Its line says `lost`; run it again, unless it was a [release](#release): one cut off after its deploy began may have
deployed, so look at `dotime-queue releases` and at the live state before you release again. The
[schedule tick](#scheduled-jobs) treats a scheduled job whose last run was cut off as free, and the MCP server can
start a lost job again once when `queue_run` was given `rerunIfLost` (see "Use with an MCP client" in the README): at
the next `queue_run`, `queue_security`, `queue_review`, `queue_release` or
`tasks/get`, never at a read-only tool such as `queue_status` or `queue_job`. The re-run's words are built again from
the stored label, command and options. A lost job of `queue_review` or `queue_release` is never started again. Exit
codes do not change.

## Exit codes

| Code | Meaning |
| --- | --- |
| the job's own | The job ran and ended by itself. A job ended by a signal gives 1; see [`run`](#run). |
| 0 | Also a `test` or `lint` job, or a [`review`](#review), that was skipped because it already passed on this commit; see [`run`](#run). |
| 1 | Also, for every command, a state folder that belongs to another user: nothing is used or changed. The stderr line `dotime-queue: the state folder <dir> belongs to another user` tells it apart from a job's own exit 1. Also `cancel` when the process list could not be read before the TERM, so it could not tell whether the pid is still the job's `run` process (nothing is signalled), when that process could not be signalled, or when it still ran `limits.killGraceMs` plus 10 s later. |
| 2 | The command line was not understood, for example an unknown option or a value that is not a number. Also `run`, and `passed` and `setup` without `--cwd`, from a folder that was removed. Also `run --isolate` outside git or in a dirty tree, and `integrate` or `discard` refused before changing anything. Also `cancel` with a pid that names no job of this state folder, with a `refused:` line. |
| 3 | Refused: the same check failed twice on unchanged code. Change the code or pass `--after-fix "<note>"`. With `DOTIME_EXIT_CODES=rare` this code is 111. |
| 4 | `security` and `review` only: not checked. For `security`, it found nothing, but a check that applies could not run (a tool missing, a registry out of reach, a tool that failed); for `review`, no verdict file, one that is not valid or is for another commit, a command that could not start or did not exit 0 with verdict `pass`, HEAD at another commit before or after the command, or a job that left no result of its own. Not a pass; see [`security`](#security) and [`review`](#review). |
| 5 | `release` only: refused before the deploy, nothing was deployed; see [`release`](#release). |
| 6 | `release` only: the deploy or verify failed and the rollback put the previous release back. |
| 7 | `release` only: the deploy or verify failed and the previous release could not be put back, or the outcome is unknown. The live state may be broken. |
| 8 | The job was taken out with [`cancel`](#cancel), waiting or running. With `DOTIME_EXIT_CODES=rare` this code is 112. Journalled as `cancelled`, not as a failure. A cancelled `release` exits with the code of its release instead, 5 when nothing was deployed (see [`cancel`](#cancel)). |
| 75 | Gave up waiting after `--max-wait`. Not a test failure. |
| 124 | Stopped at the run limit. |
| 127 | The job's command could not be started. Journalled as `could-not-start`, not as a failure. |
| 130 | Left the line because of a signal. |

A job's own command may exit 3, 8, 75 or 124 too, and `run` passes that code on unchanged. The queue's line on stderr
decides: the code is the queue's only when `run` also printed `dotime-queue: refused:`, `dotime-queue: cancelled:`,
`dotime-queue: gave up:` or `dotime-queue: timed out:`; without that line it is the job's own code.

### Rare codes for refused and cancelled

3 and 8 are small codes that other programs use for their own errors too: a test runner may exit 3 on an internal
error. With the environment variable `DOTIME_EXIT_CODES=rare`, a refusal exits **111** and a cancel exits **112**, two
codes that few programs use. Unset, or with any other value, the codes are 3 and 8, as this manual writes them. The
default changes to 111 and 112 in version 0.8.0; set the variable now to move your scripts over before that.

Each process reads the variable when it starts, so set it for every caller of one state folder, for example in your
shell profile, and not for one command only. The `refused:` and `cancelled:` lines, the journal lines, the reason of
a refused release, the texts of the MCP tools and the block `setup` writes all name the code in force for the process
that writes them. After setting it:

- run `dotime-queue setup --write` again in each project, so that the block in its agent files names 111 and 112;
- add `"env": { "DOTIME_EXIT_CODES": "rare" }` to the entry of the MCP server in your client settings;
- run `dotime-queue schedule install` again, so that scheduled runs get the variable too.

A journal line keeps the code its run ended with. A run cancelled by a `cancel` that runs with the other set still
exits with the code of its own process.

`schedule add`, `remove`, `enable` and `disable` exit 2 for words they do not understand and for an unknown id, and 1
when `schedule.json` cannot be read or written, or its lock stays taken for 5 seconds; `schedule tick` exits 0 also when
another tick is at work, and 1 when `schedule.json` cannot be read, saved or trusted; `schedule install` exits 1 when it
could not install, also when it can only print the crontab line.

`integrate` exits 0 once your branch holds the job, 1 for a merge conflict or a branch that moved during the check, and
the check's own code when the check fails; see [Isolated runs](#isolated-runs). `discard` exits 1 when git could not
remove the worktree or branch. `passed` exits 0 with a stamp and 1 without. `setup` exits 1 when an agent file cannot be
read or written; see [`setup`](#setup).

## Message format

Every message has the same shape: clauses separated by `; `, each clause a topic, a colon, and facts separated by
commas. Durations are written as `12 min`, percentages as `20%`, sizes as `40 GB`, clock times on a 24-hour clock
with the zone name.

Sample lines. Each is one line on screen; long lines are wrapped here, and `<date and time>` stands for a value.

```
dotime-queue: in line: position 2, 3 min waited, wait limit 60 min; no free slot: 2 of 2 taken, by "shop-api: e2e"
and "docs-site: build"
dotime-queue: in line: position 1, 0 min waited, wait limit 60 min; disk too low: 7.4 GB free, 10 GB needed; hint:
the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in
/home/you/.dotime/config.json
dotime-queue: gave up: exit 75, position 1, 60 min waited; memory too low: 9% free, 20% needed; hint: --max-wait 0
waits without limit
dotime-queue: skipped: "shop-api: unit tests" already passed on commit 0a1b2c3d (12 min ago); --no-skip runs it anyway
stamp: commit 0a1b2c3d, passed 4 min ago by "shop-api: unit tests", command npm test, run time 2.5 min, tree clean
at start, finished <date and time> UTC
```

## Health gate

The gate is checked only before a job starts. A running job is never stopped because the computer got busy.

| Reading | Taken from | Holds a job when |
| --- | --- | --- |
| Load | 1-minute load average per core, and the share of CPU time in use since the last shared reading, when that was half a second to 5 seconds ago, or else over one second. While jobs wait, a new shared reading is taken about every `pollMs`, so the span is about `pollMs` when that is between half a second and about 5 seconds. With a shorter `pollMs` a reading waits until half a second has passed; from about 5 seconds up, the saved CPU times are always too old, and every reading that measures the CPU waits one second. | above `health.loadPerCore` while the CPU is at least `health.busyCpuPct` percent busy |
| Free memory | on macOS the free percentage that `memory_pressure` reports; on Linux `MemAvailable` as a share of `MemTotal` in `/proc/meminfo` | below `health.minFreeMemPct` |
| Free disk | the space free for users on the disk that holds `/`, as `df` counts it, read through Node's `statfs` | below `health.minFreeDiskGB` |
| Battery | `pmset -g batt` on macOS; on Linux the batteries and chargers in `/sys/class/power_supply` (batteries of a mouse, keyboard or phone do not count) | at or below `health.minBatteryPct` while on battery |

If the charger cannot keep up and the charge keeps falling, the battery limit applies as if unplugged.
A computer without a battery of its own, such as a server or a desktop, has no battery limit, and neither has one
whose battery state cannot be read. On Linux, several batteries count as one, with their mean charge.

The 1-minute load average lags: after heavy work ends it stays high for up to a minute while the CPU is already
idle. So when the load is above its limit, the gate also measures how busy the CPU is right now, from two readings
of the CPU times, and holds the job only when that share is at or above `health.busyCpuPct`. Each shared reading
of a waiting job keeps the CPU times it ended on in `health.json`; a `status` reading only reads them. When those
are between half a second and 5 seconds old, the next reading measures the CPU since then and does not wait; when
they are younger, it waits for the rest of the half second and then measures since then; when there are none, they
are older or they make no sense, it takes two readings one second apart. The message then names both numbers, for
example `load too high: 12.4 now, 8.0 allowed; CPU 96% busy now`. When the load is inside its limit, the load never
holds a job, and the CPU is measured only when an [extra slot](#extra-slots) is in question: the base slots are all
taken, an extra slot is left and, for `run`, the job is first in line. A job that finds a base slot free never
waits for a CPU reading. The CPU is measured after
memory, disk and battery, and not at all when one of those already holds the job. When the CPU is not measured or
cannot be measured, a load above its limit holds the job as the load alone would.

### Extra slots

The base slots are always there: `slots` of them, or 1 where `slots` is not set and the CPU budget is under 2 CPUs
(see below). Beyond them, the first job in line may take an extra slot, up to the most slots the computer has, but
only when at that moment:

- the live CPU reading, the same one the load check above takes and shares between waiting jobs, is below
  `extraSlotCpuPct` percent busy; and
- no job has started in the last `extraSlotSettleSec` seconds, so a job that just started has time to show its real
  load before another one joins. Every start counts: in a base slot, in an extra slot, and of a nested run, which
  counts from the moment it starts to run. A job that has taken its slot but not started yet, such as an isolated
  run that is still making its worktree, counts as starting now.

The most slots comes from one of three places, in this order:

- `maxSlots` set in the settings file: that number, which must be at least the base slots: `slots`, or 1 where
  `slots` is not set and the CPU budget is under 2 CPUs (see below). A `maxSlots` that does not fit, such as `0`,
  `"3"` or a number below the base slots, gives exactly the base slots, with a warning: no extra slots until it is
  fixed, never the automatic number.
- `slots` set in the settings file, without `maxSlots`: exactly `slots`, so no extra slots. A slot count you chose is
  never raised, also when it is the same number as the default.
- Neither set: half the cores, at least 2. A computer with 2 to 5 cores therefore has exactly the 2 default slots
  and no extra slots, and runs as if extra slots did not exist: no live CPU reading for them, no other messages. A
  computer with a CPU budget under 2 CPUs, such as one with 1 core, has 1 slot instead, and no extra slots either.

What counts is whether the file sets the key, not whether the value equals the default. The CPU budget is the smaller
of the cores Node reports and, on Linux, the CPU limit of the control group when one is set. That limit is read only
at the top of `/sys/fs/cgroup`: `/sys/fs/cgroup/cpu.max` for cgroup version 2 (`150000 100000` is 1.5 CPUs,
`max 100000` no limit), else `cpu.cfs_quota_us` divided by `cpu.cfs_period_us` under `/sys/fs/cgroup/cpu/` for
version 1 (a quota of -1 is no limit). A file that is missing, cannot be read or does not hold a limit counts as no
limit. This is the limit of a container, which finds its own control group at that place. A limit set on a systemd
slice of the host, or on any other control group below the top, is not read: set `slots` yourself there. While the
budget is under 2 CPUs and `slots` is not set, the base is 1 slot, and only a `maxSlots` set in the file gives more:
`maxSlots` 1 is exactly that 1 slot, and `maxSlots` 3 gives up to 3 while the CPU has room. A `slots` set in the file
is never lowered. Inside a container whose CPU share is limited some other way, the core count and the CPU reading
may describe the host, so set `slots` (and `maxSlots`) yourself there.
`status` names the source at the end of its first line, and `queue_status` of the
[MCP server](../README.md#use-with-an-mcp-client) gives it as `base` (the base slots), `max` (the most slots) and
`source` (`maxSlots`, `slots` or `cores`). `cores` stands for the CPU budget of the computer: it is also the source
when the CPU limit of the control group, not the core count, made the base 1, and the line then names the budget.
The rules live in `capacity.mjs`, which is handed only numbers, so the same answer holds for any computer.

The base slots are the slot files numbered from 0 up to one below the number of base slots, and the others are the
extra slots. A base slot that frees while jobs hold extra slots is taken again at once, without the CPU check, as any
base slot is. A job that took a slot file numbered at or above the number of base slots is journalled with
`extraSlot`, and `status` names it `extra slot` while more jobs than the base slots run.
When only the settle time holds the first job in line back, it looks again as soon as the settle time has passed,
not only at its next poll. Two jobs that take a slot at the same moment never both start inside the settle time
with one of them in an extra slot: a job that has just taken an extra slot looks at the slots again, and gives it
back and waits on when another job took a slot first inside the settle time.

When the CPU reading is unknown, no extra slot is given. The health gate applies to a job in an extra slot exactly as
to one in a base slot, and the line keeps its order: an extra slot goes to the first job in line. A job that holds an
extra slot keeps it until it ends, also when the CPU gets busy later. `maxSlots` set to the number of base slots,
or `slots` set on its own, turns extra slots off. Isolated runs and the runs the schedule tick starts take extra slots
like any other job: they wait in the same line.

Why the number follows the CPU and is not simply set higher: runs of `node bench/slots.mjs` on one many-core
computer, with a light workload whose busy threads fit the cores easily (6 agents whose suites use 1 thread each)
and a heavy one that asks for twice the cores (4 agents with 5 threads each), took 64 s for the light work with 2
slots and 36 s with 6 slots. The heavy work took 55 to 58 s with no failed tests with 2 slots, but 115 to 173 s with
3, 4 or 6 slots, with 225 to 340 of 400 tests failing because they were slowed past their limit. A fixed higher count
makes heavy work 2 to 3 times slower, and a fixed 2 leaves cores idle with light work. With the automatic plan the
light work took 41 s, with 3 jobs in extra slots, and the heavy work 56 s with no failed tests and no extra slot,
the same in three runs. A settle time of 10 s held the light work to 54 s: every start, base slots included, held
the next extra slot back, so no more than 3 jobs ran at once. `node bench/slots.mjs --slots 2,6,auto` runs the
same comparison.

When a value cannot be read, such as on a computer with no battery or when a tool does not answer, that check is
left out and never holds a job, so it protects nothing until it can be read again. A reading of 0, such as a full
disk, is a real value and does shut the gate.

## Reaper

```
node queue/reaper.mjs          # one run; schedule it to run every few minutes
node queue/reaper.mjs --dry    # print what a run would do, change nothing
```

The reaper is optional. It runs only if you schedule it, and the queue works without it. It exits 0 after a run,
also a dry one, and 1 when the run fails. An option other than `--dry`, or `--dry` given twice, is refused with
exit 2, and then nothing runs, as for an option given twice to `run`.

**When it runs, it can stop idle dev servers of your user anywhere on this computer**, also ones you started yourself
and not through the queue, in any project. It stops nothing else. It lists only the processes of the user it runs as
(`ps -U <uid>`), so it never sees another account's dev servers; do not run it, or the queue, as root. To protect a
server, add a part of its command line to `reaper.keepPattern` (see [Settings](#settings)). To see first what it would
do, run it with `--dry`.

It stops a dev server only when all of these hold:

- its command matches `reaper.serverPattern` (by default `vite`, `vitest`, `next dev`, `wrangler dev`,
  `webpack serve`, `webpack-dev-server` and `nodemon`);
- its process group is older than `idle.serverIdleMin` (30) minutes and used less than `idle.serverCpuS` (10)
  seconds of CPU in that time;
- its process group holds nothing but the server and its launchers (details below), so nothing else is stopped
  with it;
- no process in the group holds a slot, runs a one-shot test command, or matches `reaper.keepPattern`, and the group
  is not the reaper's own.

It then sends TERM to the group and, `limits.killGraceMs` later, KILL to what is left that still has the start
time it noted, so a pid that was freed and taken by a new process meanwhile is not sent KILL. When a signal is refused,
for example for a server that runs as another user, the reaper prints `stop failed: idle dev server ...` with the
reason, keeps the server under watch, and sends a notice, at most one an hour for the same process group. CPU use
is compared between reaper runs, so one run by hand only takes a sample: idle servers show up only after runs have
covered a whole idle window.

Each run also:

- sends one notice for a job that used less than `idle.slotCpuS` seconds of CPU in `idle.slotIdleMin` minutes while
  holding a slot;
- reports a large test run that was not started through the queue: 5 or more test processes, or 2 or more that
  together use 2 GB of memory or more. It is left running, with at most one notice an hour;
- reports an overloaded computer when two runs in a row see it, at most once an hour;
- reports low disk space, at most every six hours.

A test run counts as started through the queue when it descends from a process that holds a slot. A shell that
starts a test runner with `-c`, such as `bash -c "npx vitest run"`, is only its launcher: it is not counted as a test
process and is never reported as the run's root. This holds for `sh`, `bash` and `zsh` in any folder: a shell in
`/opt/homebrew/bin` or `/usr/local/bin` counts as a launcher just like one in `/bin`.

What "nothing but the server and its launchers" means: the server, the processes it started, and the processes
above it that are package-script launchers (`npm`, `npx`, `pnpm`, `yarn`, `bun`, or the script `node` runs for one
of them, and `sh -c`, `bash -c`, `zsh -c`) or name a dev server themselves. The server is the innermost matching
process, so a launcher that names the server is never taken for it. An idle server that shares its group with
another program is reported and left running.

### Scheduling the reaper with cron

Run `crontab -e` and add these two lines. On macOS:

```
PATH=/usr/bin:/bin:/usr/sbin
*/5 * * * * /path/to/node /path/to/deployontime/queue/reaper.mjs >> "$HOME/Library/Logs/dotime-reaper.log" 2>&1
```

On Linux:

```
PATH=/usr/bin:/bin
*/5 * * * * /path/to/node /path/to/deployontime/queue/reaper.mjs >> "$HOME/.local/state/dotime-reaper.log" 2>&1
```

Create the log folder first if it does not exist (`mkdir -p ~/.local/state`).

Replace `/path/to/node` with what `command -v node` prints, and `/path/to/deployontime` with the folder of the
package: `$(npm root -g)/deployontime` after `npm install -g`, or your clone. The
`PATH` line lets the reaper find the system tools it reads (`sysctl` lives in `/usr/sbin`); it applies to every
line below it in your crontab. If you use `DOTIME_HOME`, add a `DOTIME_HOME=...` line the same way. If the clone
sits in a folder that macOS protects, such as Documents, cron may be refused access to it; a clone elsewhere in your
home folder avoids that. Notices always reach `notify.log`, also when no desktop notice shows.

To stop it, run `crontab -e` again and delete the reaper line, plus the `PATH` and `DOTIME_HOME` lines if nothing
else in your crontab needs them.

On a Linux computer with systemd, a user timer does the same. Create `~/.config/systemd/user/dotime-reaper.service`:

```
[Unit]
Description=dotime reaper

[Service]
Type=oneshot
ExecStart=/path/to/node /path/to/deployontime/queue/reaper.mjs
```

and `~/.config/systemd/user/dotime-reaper.timer`:

```
[Unit]
Description=dotime reaper every 5 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
```

Then run `systemctl --user daemon-reload` and `systemctl --user enable --now dotime-reaper.timer`. The reaper's
lines go to the journal: `journalctl --user --unit dotime-reaper`. For `DOTIME_HOME`, add
`Environment=DOTIME_HOME=...` under `[Service]`. A user timer runs only while you are logged in, unless
`loginctl enable-linger` is on for your account. To stop it, run
`systemctl --user disable --now dotime-reaper.timer` and delete the two files.

## Scheduled-job report

```
node queue/schedule-check.mjs [--dry] [--json]
```

An optional extra, separate from the queue: a health report on your own scheduled jobs. It runs nothing itself; to
have the queue run jobs on a schedule, see [Scheduled jobs](#scheduled-jobs). It reads every job file in
`~/Library/LaunchAgents`, not only ones made for this project, and checks each job: loaded, last exit code
accepted, scripts present, log as recent as the schedule implies. It changes no job; it only adds to its own log
files in the state folder. Problems go out as one notice; `--dry` only prints (it still makes the state folder
private, like every command). It exits 1 when it cannot read the job list from `launchctl`, and 2, without running,
for an option other than `--dry` and `--json` or for one of them given twice, as for an option given twice to `run`.
Optional rules in `$DOTIME_HOME/schedule-check.json`, where
`skip` leaves jobs out:

```json
{ "skip": ["com.example.*"], "okExit": { "com.example.sync": [0, 2] }, "maxLogAgeH": { "com.example.weekly": 200 } }
```

A rules file that cannot be read, is not valid JSON or is not one JSON object is ignored, and the report runs
without rules. The warning goes to stderr, to the front of the notice and into the `warnings` field of the line in
`schedule-check.jsonl`. A missing file simply means no rules.

The report works on macOS only for now, because it reads launchd job files and `launchctl`. On Linux it prints
`schedule-check: works on macOS only for now: ...` to stderr and exits 1 without checking anything, sending a
notice or writing to its log; an option it does not know is still refused with exit 2 first. Jobs that cron or
systemd timers start on Linux are not checked.

## Notices

A notice is always appended to `$DOTIME_HOME/notify.log`. It is also shown as a desktop notice: on macOS through
`osascript` (if none appear, look at the notification settings in System Settings), on Linux through `notify-send`
when it is installed and a desktop session is running. A Linux computer without `notify-send`, such as a server,
keeps the log line and the notify command only. When `DOTIME_NOTIFY_CMD` is set, the notice is also handed to that
command through `/bin/sh`, with the texts in the environment variables `DOTIME_TITLE` and `DOTIME_MESSAGE`:

```
export DOTIME_NOTIFY_CMD='printf "%s: %s\n" "$DOTIME_TITLE" "$DOTIME_MESSAGE" >> "$HOME/queue-notices.txt"'
```

**Done notice.** A job that ran for at least `notifyDoneMin` minutes (default 5) sends one notice when it ends, so
quick runs stay quiet. The title is `dotime: done <label>`, and the message says how it ended and how long it ran:
`passed, exit 0, ran 12 min`, `failed, exit 1, ran 12 min`, `stopped by SIGTERM, ran 6 min` or
`run limit hit, ran 30 min`. A skipped or refused job, and one that gave up or left while waiting, never ran and
sends none. The notice goes out after the journal line is written; a notice that fails or hangs changes nothing about
the job's result or exit code, and the notify command is stopped after 15 seconds. Jobs started with `queue_run`
get it too, since they go through `run`. `"notifyDoneMin": 0` sends it for every job that ran.

`DOTIME_NOTIFY=log` keeps only the log line. Long-run and idle-slot notices are also stored in the folder
`$DOTIME_HOME/notices/`, one JSON file per notice, as a record you can look through. Each job gets at most one of
each, also when several processes send notices at the same time. Earlier versions kept them all in one file,
`notices.json`; it is no longer read, and you can delete it.

## Settings

Settings live in `$DOTIME_HOME/config.json`. The file is optional: create it only to change a default. The queue
creates the state folder itself the first time it runs.

The settings apply to every caller that uses the state folder. That is on purpose: no flag or variable of one run
loosens a limit for the others. No environment variable changes a setting. A caller can ask for more for one job only,
through the flags of `run`: `--max-run`, `--priority` and `--after-fix`, described above. `DOTIME_HOME` does not change
a setting either: it picks a whole other state folder, with its own settings, slots and journal.

The queue is cooperative, not an enforcement boundary between processes of one user. Any process that runs as you
can edit `config.json`, the journal, the slots, `schedule.json` and `mcp-jobs/`, or run its commands without the
queue at all. The limits keep well-behaved agents from crowding the computer by mistake; they do not hold back an
agent that sets out to get around them. See [Trust boundary](../SECURITY.md#trust-boundary).

```json
{ "slots": 3, "health": { "minFreeDiskGB": 25 }, "idle": { "serverIdleMin": 45 } }
```

A value that does not fit is replaced by its default, with one warning on stderr. A value does not fit when it is:

- of the wrong type;
- a negative number;
- a number the table rules out. "Above 0": 0 is too low. "At least 1": anything under 1 is too low. "A whole
  number": a fraction does not fit either;
- a time in milliseconds (a key ending in `Ms`) above 2147483647, about 24 days;
- a pattern that does not compile.

An unknown name is skipped, also with one warning. A `config.json` that is not valid JSON, or that exists but cannot
be read (no permission, or a folder in its place), is ignored with one warning, and every setting keeps its
default. Only a missing file is silent.

| Key | Default | Meaning |
| --- | --- | --- |
| `slots` | 2 | Jobs that may run at once: the base slots, always there. Not set, it is 1 when the CPU budget (the cores, or on Linux the CPU limit of the control group when it is smaller; see [Extra slots](#extra-slots)) is under 2 CPUs, else 2. Set in this file without `maxSlots`, it is the exact number: no extra slots, and never lowered. At least 1; a fraction is rounded down. |
| `maxSlots` | not set | The most jobs that may run at once, [extra slots](#extra-slots) included. Not set, it is half the cores, at least 2, while `slots` is not set either (1 with a CPU budget under 2 CPUs), and exactly `slots` when it is. The number of base slots turns extra slots off. A whole number, at least the base slots: `slots`, or 1 where `slots` is not set and the CPU budget is under 2 CPUs, so 1 fits there. A value that does not fit gives exactly the base slots, with a warning. |
| `extraSlotCpuPct` | 60 | An extra slot is given only while the live CPU reading is below this percent busy. From 1 to 100. |
| `extraSlotSettleSec` | 5 | An extra slot is given only when no job has started in this many seconds. |
| `nestedPerJob` | 2 | Nested runs that one job may run at once; a further one waits for a place under that job. A whole number, at least 1. See nested runs under [`run`](#run). |
| `mcpMaxJobs` | 20 | Jobs started by `dotime-mcp` that may wait or run at once; `queue_run` refuses a further one with a tool error. Each costs two Node processes while it waits. A soft limit per state folder: servers that start jobs at the same moment can pass it. A whole number, at least 1. |
| `flakyWindowDays` | 14 | How many days back the [flaky flag](#flaky-checks) and `dotime-queue flaky` read the journal. A whole number, at least 1. |
| `notifyDoneMin` | 5 | A job that ran at least this many minutes sends a [done notice](#notices) when it ends. 0 sends one for every job that ran. |
| `maxWaitMin` | 60 | Default for `--max-wait`. `0`: no limit. |
| `pollMs` | 3000 | How often a waiting job looks at the line when no change in its folders wakes it sooner (see [`run`](#run)), and at most how long a health reading is shared between waiting jobs. Above 0. |
| `health.loadPerCore` | 1.0 | Gate shuts above this 1-minute load per core, while the CPU is busy now. Above 0. |
| `health.busyCpuPct` | 90 | A load above `health.loadPerCore` shuts the gate only while this percent of CPU time, or more, is in use since the last shared reading (half a second to 5 seconds) or over one second. Above 0, at most 100. |
| `health.minFreeMemPct` | 20 | Gate shuts below this free memory, in percent, as `memory_pressure` reports it on macOS or `/proc/meminfo` gives it on Linux. |
| `health.minFreeDiskGB` | 10 | Gate shuts below this free disk space. |
| `health.minBatteryPct` | 15 | Gate shuts at or below this charge while running on battery. |
| `limits.defaultMin` | 30 | Run limit with fewer than `limits.minSamples` passed runs. Above 0. |
| `limits.debugMin` | 15 | Run limit of a debug job. Above 0. |
| `limits.floorMin` | 10 | Lowest measured run limit. Above 0. |
| `limits.p90Factor` | 1.5 | Run limit as a multiple of the 90th percentile. Above 0. |
| `limits.longRunFactor` | 2 | Long-run mark as a multiple of the 75th percentile. Above 0. |
| `limits.longRunUnmeasuredMin` | 20 | Long-run mark with fewer than `limits.minSamples` passed runs. Above 0. |
| `limits.minSamples` | 5 | Passed runs needed before history sets a limit. At least 1. |
| `limits.windowDays` | 14 | How far back history is read. Above 0. |
| `limits.failWindowHours` | 6 | How long two failures stay "in a row". |
| `limits.priorityGrace` | 2 | A `--priority` job is stopped at this multiple of its limit. At least 1. |
| `limits.killGraceMs` | 10000 | Time between TERM and KILL. |
| `limits.orphanCheckMs` | 2000 | How often a job checks that its queue process is alive. Above 0. |
| `idle.serverIdleMin` | 30 | Idle window for dev servers. Above 0. |
| `idle.serverCpuS` | 10 | CPU seconds below which a dev server is idle. |
| `idle.slotIdleMin` | 10 | Idle window for a job in a slot. Above 0. |
| `idle.slotCpuS` | 5 | CPU seconds below which a job in a slot is idle. |
| `reaper.overloadPerCore` | 2.0 | Overload above this load per core. Above 0. |
| `reaper.overloadSwapPct` | 80 | Overload above this swap use. |
| `reaper.overloadMemPct` | 10 | Overload below this free memory. |
| `reaper.overloadDiskGB` | 5 | Overload below this free disk space. |
| `reaper.lowDiskGB` | 20 | Early low-disk notice below this. |
| `reaper.serverPattern` | see below | Regular expression for dev-server commands. |
| `reaper.keepPattern` | `/Applications/\|LaunchAgents` | Commands the reaper never stops. See below. |
| `outputDirs` | see below | Folder names whose untracked files are left out when failed runs are compared. |
| `isolateLinks` | `[]` | Paths, relative to the top of the repository, linked into the worktree of an [isolated run](#isolated-runs) when git ignores them, such as `"node_modules"`. No `..`, no leading `/`. |

Default `reaper.serverPattern`: `vite` (but not `vite build`), `vitest`, `next dev`, `wrangler dev`,
`webpack serve`, `webpack-dev-server` and `nodemon`. A one-shot test run, such as `vitest run`, `vitest --run`,
`node --test`, `playwright test` or `jest` without `--watch`, is never taken for a dev server.

Default `reaper.keepPattern`: the regular expression `/Applications/` or `LaunchAgents`, written as one pattern with
a `|` between the two. Programs inside `/Applications/` and scripts kept in a `LaunchAgents` folder are never
stopped. Both are macOS folders, so on Linux the default protects nothing beyond the other rules above; add the
servers you want kept the same way. To protect your own server too, add a part of its command line, for example
`{ "reaper": { "keepPattern": "/Applications/|LaunchAgents|docs-site" } }`.

Default `outputDirs`: `node_modules`, `dist`, `build`, `out`, `coverage`, `.cache`, `.next`, `.turbo`, `.wrangler`,
`.vercel`, `test-results`, `playwright-report`.

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DOTIME_HOME` | `~/.dotime` | The state folder. Callers share a queue only when they use the same folder. |
| `DOTIME_TZ` | `UTC` | Time zone (an IANA zone name) for printed times and for calendar days. |
| `DOTIME_NOTIFY` | not set | `log`: notices go to the log file only. |
| `DOTIME_NOTIFY_CMD` | not set | Shell command that receives each notice. |
| `DOTIME_JOB` | set by `run` | Given to each job; names the slot of the outermost job, also inside nested runs. Not a setting: see nested runs under [`run`](#run). |
| `DOTIME_PARENT` | set by `run` | Given to each job; names its direct parent: the slot it holds, or for the job of a nested run that run itself. Not a setting: see nested runs under [`run`](#run). |
| `DOTIME_GROUP_FILE` | set by `run` | Given to the wrapper that starts a job's command: the slot or nested-run file that must name the job's process group before the command starts. Not handed on to the job's own command. Not a setting. |
| `DOTIME_SCHEDULED` | set by `schedule tick` | Given to each run the tick starts: the id of its job, which `run` puts in `scheduled` in the journal line. Not handed on to the job's own command. Not a setting. |
| `DOTIME_NO_SKIP` | set by `run` | `1` in a job started with `--no-skip`, in a job that could not be skipped itself (such as a build), and in any job nested in either; the runs nested in it are then never skipped. Not a setting: see **Checks that already passed** under [`run`](#run). |

## Files in the state folder

The state folder is for its user alone. Every command that writes to it (`dotime-queue`, `dotime-mcp`, its job runner,
the reaper, the scheduled-job report and the schedule tick, which runs as `dotime-queue`) first makes it with mode 700.
When it already exists with bits for the group or for others, they are taken away, and one line on stderr says so:
`dotime-queue: made the state folder <path> private: mode 0755 -> 0700`. A state folder that belongs to another user
is left as it is and not used: the command prints one line, `dotime-queue: the state folder <path> belongs to another
user (uid <n>); it was left as it is (mode <mode>) and is not used`, reads and writes nothing there and exits 1 (the
MCP server writes the line to its log and exits 1). So another account's folder, such as a shared `DOTIME_HOME` in
`/tmp`, can never feed you settings, schedules or job requests.

The settings files, the journal (also through the journal window), the timetable `schedule.json`, the tick log and the
MCP log are read only when they are regular files: a FIFO or a device in place of one, such as `config.json`, is
reported as unreadable at once and never waited on; a link to a regular file, such as a `config.json` linked from a
dotfiles folder, is followed. The `command-key` file is read neither through a link nor when it is not a regular file:
the run then has no command hash. An MCP job log `mcp-jobs/<id>.log` that is a link or not a regular file is refused,
and the job ends with that error in its exit file. A line is added only to a regular file that is not a link, so the
journal and logs are never written through a link. When the last line of the journal or a log was cut off, as by a full
disk, a line feed is written first, so the new line stays whole. The folders the queue makes in it are 700 and its files
600; a journal or log an earlier release left wider is made 600 the next time a line is added. The umask is never
changed, as the jobs inherit it: the files a job writes, also in the worktree of an isolated run, keep the job's own
modes, and only the private state folder around them keeps other users out.

| File | Content |
| --- | --- |
| `config.json` | Settings. Optional. |
| `command-key` | 32 random bytes, the key of the hash `cmdKey` that journal lines keep of the command as it ran (see below). Made with mode 600 by the first `run` that needs it, written in full before it is put in place, and never changed; an empty or cut-off one, left by a process that died, is replaced once; removed, it is made again, and older lines then match no new run. |
| `nested/` | One small file per nested run while it waits for a place and while it runs, so `status` can show it under its parent job; it names the slot or nested run, pid and start time of that job, so it never shows under a later job in the same slot. Its name without `.json` is the `DOTIME_PARENT` the run hands its own job, and it names the outer slot the run hands on in `DOTIME_JOB`. Removed by the run when it ends; the file of a run that died goes the same way as one in `slots/`. |
| `places/` | One small file per place a running nested run holds under its parent job, named after that job's marker and start time and the place number. Claimed and freed the same way as a slot, and the file of a run that died goes the same way as one in `slots/`. |
| `slots/`, `line/` | One small file per running and per waiting job. The files of ended processes are removed by a `run` that waits in line and by the reaper (not with `--dry`); `status` leaves them, except the slot of a [cut-off run](#cut-off-runs), which any of them journals as `lost` and removes. |
| `journal.jsonl` | One line per job. |
| `cancel/` | One small file per job that [`cancel`](#cancel) asked to stop, `<pid>.json`, naming the `run` process by its pid and start, so a later process given the same pid never takes it for its own. Removed by that run when it ends, and by `cancel` once the run has ended or when it gives up with exit 1; a `cancel` that signals a run also removes, unread, the files named for a pid that no longer runs, and a temporary file a killed `cancel` left there, once it is a minute old. |
| `lost/` | A slot file of a [cut-off run](#cut-off-runs) for the moment between its claim and its `lost` line, `<pid>-<slot>-<finder pid>-<random>.claim`. A claim older than a minute was left by a finder that died, and the next one finishes it. While what a cut-off run left in its group is stopped, a `.group` note under the run's claim name keeps when TERM and KILL were sent. |
| `notices/` | Long-run and idle-slot notices, one file each. |
| `review/` | Per [`review`](#review) that runs now, two folders with mode 700, named for the pid of its `review` process: `verdict-<pid>-<random>`, where the review command writes its verdict file, and `summary-<pid>-<random>`, which the review job makes only once the command has ended, for the counts of the journal line. Both are removed when the review ends; what a killed `review` process left is removed by the next review once that pid is gone, and a `verdict-<random>` or `summary-<random>` folder without a pid, as an earlier version named them, once it is more than a day old. |
| `releases.jsonl` | The release log: per [release](#release) a `started` line before its deploy and an `end` line with its outcome, sharing an `id`, each with `repo` (the real path of the common git folder, the same for every worktree), `top` (the top folder it ran in), `project`, `commit` and `at`; `started` adds `previous`, `checks`, `checkCommands` (redacted), `security` (counts only), `review` (the verdict and counts, when a review is set) and `commands` (redacted), `end` adds `outcome`, `reason`, and `verifyTries` or `verify: "none"`, and `previous` when the release process writes it, as for a refusal, which has no `started` line. Only ever added to. |
| `release-locks/` | One file per repository while a release of it runs, naming the `release` process that holds it, the release job (`job`) and the step it runs (`step`: the pid that leads its process group, its start marks, its name and the name of its program). Remove a file by hand only when no release, deploy or rollback of that repository runs. |
| `notify.log` | Every notice sent. |
| `reaper-state.json` | CPU samples between reaper runs. |
| `health.json` | The last health reading of a waiting job, with the live CPU reading when one was taken, the time the reading ended and the CPU times it ended on. Other waiting jobs reuse the reading for up to `pollMs`, and never once it is 5 seconds old; the next reading measures the CPU from the saved CPU times. A temporary `health.json.tmp-<pid>` that a process left behind when it died while writing is removed by the next saved reading once it is a minute old. |
| `schedule-check.json`, `schedule-check.jsonl` | Rules and results of the scheduled-job report. |
| `schedule.json` | The [scheduled jobs](#scheduled-jobs): `{ "v": 1, "jobs": [...] }`, each with `id`, `label`, `cwd`, `command` (the words), `every` or `cron`, `enabled`, `isolate` and `noSkip` when given, `createdAt`, and once handled `lastDue`, `lastStart`, `lastPid` and `lastBorn` (the time read right after the run was started). Written whole, under the lock, with mode 600; the tick runs nothing from it while another user owns it or others may write it. |
| `schedule.lock` | Held by a tick or a `schedule` change while it works; the lock of a process that is gone is taken over, after it is first moved to a name of the taker's own (`schedule.lock.stale-<pid>-<random>`), so only one of two takers wins. |
| `schedule-notes.json` | The problems of the tick that were sent as a notice, so each is sent once. |
| `schedule-runs/` | The output of the last run of each scheduled job, `<id>.log`. |
| `schedule.log` | The lines of the tick, when the system entry that `schedule install` wrote starts it. |
| `worktrees/` | The worktrees of [isolated runs](#isolated-runs), `<repo>-<id>`, with one state file `<id>.json` per kept job, and the temporary worktrees of `integrate` while it runs. |
| `mcp-jobs/` | The jobs `dotime-mcp` started: per job id the request (`.json`; a command with a secret value is stored redacted, with `redacted: true`, and its real words reach the runner on its command line only, so such a job is never started again when it is lost), the runner and queue pids (`.pid`), how the queue process ended (`.exit`), its output (`.log`) and, for a lost job that was started again, the new job's id (`.rerun`). Removed by `dotime-mcp` 7 days after the job started, or sooner beyond 200 finished jobs; a job whose runner is still alive is kept. |

A file in `slots/`, `line/`, `nested/` or `places/` is also removed when its pid now belongs to a process that
started later, and when its pid is not a whole number above 1. On Linux each of these files also keeps its process's
start in clock ticks since boot (`ticks`) and the boot it belongs to (`boot`, from `/proc/sys/kernel/random/boot_id`);
while the boot is this one and the pid's own can be read, the ticks alone tell whether it is the same process, so a
change of the wall clock cannot make a live holder look gone, and a new process after a restart that got the same pid
and ticks is never taken for it. A file whose boot is known and is not this one names a process that has ended,
whatever its age says.

Each line of `journal.jsonl` is one JSON object with `v` (the format, now 1), `label`, `project`, `projectKey`, `cwd`,
`priority`, `queuedAt`, `startedAt`, `endedAt` (times in ISO form), `waitMin`, `runMin`, `outcome`, `exit`, `waitBy`
(minutes waited per gate), `cmd` (the command line with its secret values hidden, as `release` prints them: see
`redact.mjs`), `head` and `clean` (the commit and whether the tree was clean), `kind`, `limitMin`,
`limitBasis`, `fp` (the hash of the code, used by the repeated-failure stop) and `cmdKey` (a keyed hash of the command
as it ran: HMAC-SHA256 with the key in `command-key`, 32 hex digits). Some lines add `stem`, `afterFix`,
`signal`, `stopFailed`, `stoppedAt`, `cancelledAt` (on a `cancelled` line: when [`cancel`](#cancel) asked), `review`
(on the line of a [`review`](#review): the verdict, `commandVerdict` where the command's own word differs, the
counts per severity, the commit, the base and the fail-on level, never the text of a finding),
`leftInGroup` (what was stopped in the job's group after it ended, also on a
`lost` line), `reason` (on a failed, timed-out or stopped run: see [Failure
reasons](#failure-reasons)), `longRunAt`, `warnedAt`, `nested` with `parentPid` (the `pid` of the job it ran in),
`isolate` (an isolated run), `security` (the counts of a [security](#security) job), `stamp` (on a line with outcome
`skipped`: the passing run it relied on), `scheduled` (the id of the scheduled job that started the run), `rerunOf` (the
MCP job that this run starts again) or `extraSlot` (the job ran in an extra slot). Outcome `lost` marks a [cut-off
run](#cut-off-runs). The schedule tick also writes lines of its own, with `scheduled` and outcome `missed` (with
`missed`, the number of missed times, and `missedFrom` and `missedTo`), `busy` (with `busyPid`, the last run that still
went), `could-not-start`, or `lost` (with `lostPid` and `lastStart`, a last run that ended with no line of its own).
The command that runs is never changed. Two commands that differ only in a hidden value, such as `jest -t login` and
`jest -t logout`, have the same `cmd` but not the same `cmdKey`, so they are not the same command. A pass stamp needs
an equal `cmdKey` on both lines; a line without one, written before the hash was kept, stamps only a command with no
hidden value and the same redacted form. The repeated-failure stop takes a different `cmdKey` for a changed command,
and compares lines without one in their redacted form; when that form has a hidden value, the new run's command as it
was typed is also compared with the line's `cmd`, which an older version wrote as it ran, and any difference lets the
run through. The flaky flag and the run limits compare the redacted forms,
so a line written before commands were redacted still matches a new run of the same command. These rules hold the
same way on the rows of a [journal window](#the-journal-window).
Lines written by `run` also carry `pid`, the pid of the `run` process, so whoever started that process can find its own
line. Copies of the queue that share a state folder all read the same fields, so a field keeps its name; a new field is
only ever added.

The journal and the logs are only ever added to; nothing trims them. The journal is never read whole, though: see [The
journal window](#the-journal-window). Delete or move them when they grow too large: the queue starts new ones. The run
limits, the stamps and the repeated-failure stop then start again from no history. For the same reason, on a computer
that starts fresh for every job, such as many CI runners, the queue never has a history.

### The journal window

Nothing reads the whole journal. It is read from its end, 1 MB at a time, only as far back as the reader needs. Lines
from several processes may come a little out of order, so the read goes on past a line up to a day before the window
without returning it, and stops only once lines more than a day before the window fill half a chunk in a row. Only
lines close below the window count toward that stop: within one window length of it, or a year when that is longer.
A line older than that was written under a wrong clock: it is skipped, and lines like it never end the read however
many come in a row; only the 32 MB cap does, with the warning below. `run` reads the largest of
`limits.windowDays` (14 days, for run limits), `flakyWindowDays` (14, for the flaky note) and `limits.failWindowHours`
(6 hours, for the repeated-failure stop); pass stamps and `passed` are looked for in the same window, so a pass older
than that no longer skips a check. `release` reads the same window for its learned run limits and for what
`--dry-run` says `run` would skip. `history`, `reasons` and `flaky` read their `--days`; the schedule tick and
`schedule list` read back to a day before a job's last start (or, for one that never started, before it was added);
the MCP server reads back to a job's start for its lost line. The rows are read and judged before the job waits, and
are not kept while it waits or runs.

At most 32 MB are read for one window. A journal that cannot be read, or whose window holds more than that, never
counts as empty without a word: one warning line says so, for example `journal: <file> cannot be read (EACCES); no
run is skipped on a pass stamp, and the repeated-failure stop could not be judged; hint: check the file, or move it
away to start a new one`. On such a read no run is skipped. The repeated-failure stop still refuses on what was read,
and the line says when it could not be judged, because the rows read do not reach back over its window. `history`,
`reasons` and `flaky` print the same kind of line on stderr, and `queue_passed` and `queue_history` add it to their
text and as `warning`; `release` and `schedule list` print it too. On such a read the schedule tick never takes the
last run for lost, and says so in `schedule.log`, and the MCP server does not start a lost job again.

These files stay on the computer, but they hold working folders, command lines (with the secret values that
`redact.mjs` knows hidden), job labels and the labels and log paths of scheduled jobs. The output of a job, in
`mcp-jobs/<id>.log` and `schedule-runs/<id>.log`, is kept as the job printed it, secrets included: no redaction can
know them all, so these logs are mode 600 in the private state folder. Keep that in mind before sharing them, and when
`DOTIME_NOTIFY_CMD` forwards notices to another service.

## Code layout

All code lives in `queue/`, one module per job. An entry point is started as a script; it reads the settings, the
state folder and the time zone once and hands them to the libraries, which read none of them by themselves. No
module opens a network connection itself; a `DOTIME_NOTIFY_CMD` that you set can, and so can the npm audit and
osv-scanner that `security-scan.mjs` starts, unless `--offline` is given.

| Module | Purpose | Kind | Side effects it owns |
| --- | --- | --- | --- |
| `cli.mjs` | The `dotime-queue` command: reads the command line and runs `status`, `passed`, `history`, `flaky`, `reasons`, `security`, `review`, `release`, `releases`, `setup`, `run`, `cancel`, `integrate`, `discard`, `worktrees` or `schedule`, each with its deps; the deps of `run` and `schedule`. | entry point | Prints to stdout and stderr through `cli-print.mjs`; ends the process, in one place. |
| `cli-print.mjs` | The two ways the commands print: a `dotime-queue:` line on stderr and a line on stdout, both through `printable()`. | library | Prints to stdout and stderr. |
| `cli-status.mjs` | The `status` command and the view `queue_status` shares: slots, extra slots, nested runs, the waiting line and the gate. | library | Reads slot, line and nested files and the health reading; writes the lost line of a run that was cut off (see `lost.mjs`). |
| `cli-reports.mjs` | The `passed`, `history`, `flaky` and `reasons` commands and their lines. | library | Reads the journal. |
| `cli-setup.mjs` | The `setup` command and the health gate lines it prints. | library | Writes a project's agent files through `setup.mjs`, with `--write`. |
| `run.mjs` | The `run` command in steps: plan the limit, wait for a slot (or a nested run's place), run the job; it chains the steps of the modules below. | library | Handles INT and TERM through run-deps while a job waits; reads and removes its own `cancel/` request; makes the worktree of an isolated run. |
| `run-plan.mjs` | What `run` decides from the journal before a job waits: the run limit, a refusal, and the pass stamp a check is skipped on. | library | Reads the journal. |
| `run-wait.mjs` | The wait of `run`: in line until a slot is taken, or for a nested run until a place under its parent is free; the hint for low memory or disk; then runJob. | library | Takes and gives back slot and place files; writes the line ticket and the nested note; reads the slots, line, nested and place files. |
| `run-job.mjs` | The job of `run` once it holds its slot or place: starts it under the run limit, one stop for the run limit and a cancel, and its journal line. | library | Starts the job wrapper, signals the job, handles INT, TERM and HUP; writes through slots, journal and notices. |
| `run-end.mjs` | The end of a run: the exit codes of dotime-queue, the job's one journal line and its reason, the lines printed at the end, the done notice and the flaky note. | library | Appends to the journal; reads it back for the flaky note and for runs nested in the job. |
| `run-deps.mjs` | What `run` takes from the process: its real deps, the folder a job runs in, the scheduled job that started it, and the INT and TERM that take a waiting job out of the line. | library | Handles INT and TERM while a job waits. |
| `exit-codes.mjs` | The two sets of exit codes for a refusal and a cancel, 3 and 8 or 111 and 112, and the one `DOTIME_EXIT_CODES` puts in force. | library | Nothing: reads the environment. |
| `cancel.mjs` | The `cancel` command, which the MCP tool `queue_cancel` shares: the pid, the job it names in the slots, line and nested runs, the request a run reads, and the wait for that run to end. | library | Writes and removes `cancel/` files; sends TERM to the `run` process of a job; reads the journal. |
| `worktree.mjs` | Isolated runs: the checks before one, the making of the worktree, branch, links and state file, and the commit after a pass. | library | Runs `git` that adds worktrees, branches and commits in them; writes `worktrees/`. |
| `worktree-git.mjs` | The git calls of isolated runs, which may change a repository, and the facts, changes, untracked files, identity, branches and worktrees of a checkout. | library | Runs `git`. |
| `worktree-state.mjs` | The state file of an isolated job: its id, its path in `worktrees/`, the checks on one read back, and the start fields of this process. | library | Reads, writes and removes `worktrees/` state files. |
| `worktree-links.mjs` | The links of an isolated job: the paths of `isolateLinks` linked into its worktree, and their removal. | library | Makes and removes links; runs `git check-ignore`. |
| `worktree-cleanup.mjs` | Removes a worktree the queue made, makes git forget one that is gone, and removes the temporary worktrees of an integrate process that died. | library | Runs `git worktree remove`; removes folders and owner files in `worktrees/` and git's entry of a gone worktree. |
| `integrate.mjs` | The `integrate`, `discard` and `worktrees` commands. | library | Runs `git` that merges in a temporary worktree, fast-forwards your branch, removes worktrees and branches; removes `worktrees/` files. |
| `job-wrapper.mjs` | Starts the job in a process group of its own, once the job's slot file or nested note names that group, and ends the way the job ended; after a failure, sends its reason class. | entry point | Reads the job's slot file or nested note, starts the job, signals its own process group, writes to file descriptor 3. |
| `release.mjs` | The `release` and `releases` commands: their words, the checks before the job is queued, the one queue job, and the exit code once the job has ended. | library | Runs `git` through `git.mjs`; appends to `releases.jsonl`; sends the outcome-unknown notice. |
| `release-config.mjs` | `dotime.release.json`: its fields, their checks and defaults, and the file as the working tree and as a commit hold it. | library | Reads `dotime.release.json`; runs `git cat-file` through `git.mjs`. |
| `release-plan.mjs` | The plan of a release: the label of each check, the run limit of each step and of the release job, and the `--dry-run` lines. | library | None. |
| `release-lock.mjs` | The claim of one release per repository in `release-locks/`, and whether the `release` process, its release job and the step it runs are gone. | library | Writes and removes `release-locks/` files; frees a broken claim through `lost.mjs`. |
| `release-job.mjs` | The job of `release`: the checks, security, the review and build as nested runs, then the deploy, verify and rollback run directly, each under a run limit; the end line and notice when its `release` process has died, with the running step left to finish. | entry point | Starts the deploy, verify and rollback in process groups of their own and signals them; writes its pid and the step's group into its `release-locks/` file; appends to `releases.jsonl`; sends the not-restored and outcome-unknown notices. |
| `release-step.mjs` | The direct steps of a release job: the deploy, verify tries and rollback, each in a process group of its own under a run limit; the stop watch, and whether a stop is passed on once the `release` process is gone. | library | Starts the direct steps through `step-relay.mjs` and signals their groups; handles INT, TERM and HUP for the release job. |
| `release-checks.mjs` | The words of the security and review steps of a release, and how a review result decides whether the release goes on. | library | None. |
| `release-job-deps.mjs` | The release job's ties to the queue: its environment, its line on stderr, the real deps of its steps, and the check that it runs inside the release job that holds the claim. | library | Prints to stderr; writes its pid and the step's group into its `release-locks/` file; appends to `releases.jsonl`; sends notices; runs `ps`. |
| `step-relay.mjs` | The go-between of each direct release step: copies its stdout and stderr to the job's, and to the same regular file or `/dev/null` once the `release` process is gone (a zombie counts as gone) or a write fails, letting go of the pipe, so a step left to finish never dies of a broken pipe and never keeps the caller's pipe open. | entry point | Starts the step with pipes in the group it leads; watches the `release` process; closes descriptors 1 and 2 and opens `/dev/null` in their place; re-raises the step's signal on itself. |
| `release-log.mjs` | The release log: its lines, the outcome of each release, the previous release, and the `releases` lines. | library | Reads and appends `releases.jsonl`. |
| `redact.mjs` | Hides secret values in a command before it is printed or stored: of secret flags, `-t`, `-p`, the password of `-u` and `--user`, `NAME=value` words, `Bearer`, `Authorization:`, `Cookie:` and key, token, secret or auth headers and URL user info, in each space-separated part of a word; and the keyed hash of a command as it ran (`cmdKey`), by which pass stamps and the repeated-failure stop tell apart commands that differ only in a hidden value; `printable()`, which takes the control characters out of the lines the queue writes itself and every MCP result (a job's output under `run` passes through as it is); and `oneLine()`, which also turns line breaks and tabs in a stored label into spaces. | library | Creates `command-key` once and reads it. |
| `statedir.mjs` | Makes the state folder private before a process writes to it: creates it with mode 700, takes group and other bits off one that has them with one line on stderr, and reports one that belongs to another user, which every entry point then refuses with exit 1; names the modes of the folders (700) and files (600) the queue creates. | library | Creates the state folder and changes its mode. |
| `security.mjs` | The `security` command: its words, the checks on the folder and `--base`, the one queue job, and the summary for its journal line. | library | Makes and removes a private temp folder; reads the summary in it; runs `git rev-parse`. |
| `review.mjs` | The `review` command: its words, the checks on the folder, the commit and `--base`, the command from the words or from `dotime.release.json` as HEAD holds it, the one queue job, started at the git top folder with the commit it is for, and the summary for its journal line, which makes a result that is not the job's own not checked. | library | Makes the verdict folder in `review/` and removes it and the summary folder, also those a review left behind; reads the summary, a regular file of this user only; runs `git rev-parse` and `git cat-file`. |
| `review-run.mjs` | The job of `review`: compares HEAD with the commit it was started for, before and after the review command, starts that command with its three variables, reads and checks the verdict file, writes the summary, and prints the findings and the result line, on stderr together with the command's stdout for `review --json`. | entry point | Starts the review command without a shell; reads the verdict file, a regular file of this user only; makes the summary folder once the command has ended and writes the summary there; runs `git rev-parse`. |
| `review-json.mjs` | Builds and prints the one JSON result line of `review --json`. | library | Prints the one line on stdout. |
| `security-scan.mjs` | The job of `security`: runs gitleaks, npm audit and osv-scanner, keeps only ids, files, lines, commits, packages and severities, prints them and writes the summary. | entry point | Runs `gitleaks`, `npm` and `osv-scanner`, which may use the network, and `git add --intent-to-add` and `git update-index --no-skip-worktree` and `--no-assume-unchanged` on a private copy of the index, each git with the attributes read from a `* diff` tree it writes to a private object folder; writes and removes 0600 report files, that copy and that folder, and writes the summary in the private folder. |
| `security-scan-secrets.mjs` | The secrets check of `security-scan.mjs`: gitleaks on the history, the staged and unstaged changes and the new files, through a private copy of the index. | library | Runs `gitleaks`, and `git add --intent-to-add` and `git update-index --no-skip-worktree` and `--no-assume-unchanged` on a private copy of the index; writes and removes 0600 report files and that copy. |
| `security-scan-attributes.mjs` | Keeps the repository's git attributes out of the secrets scan: the `* diff` tree or attributes file, and the checks that make the scan not checked. | library | Runs `git`; writes and removes the attributes file, a private object folder and a temporary index in the scan's private folder. |
| `security-scan-deps.mjs` | The dependencies check of `security-scan.mjs`: npm audit and osv-scanner on the lockfiles at the top folder, and the rules the repository sets for them. | library | Runs `npm` and `osv-scanner`, which may use the network; reads `.npmrc`. |
| `security-scan-files.mjs` | The files the scan looks at: lockfiles and manifests, the repository's gitleaks rules, the new, hidden and changed files git lists, and the review words of a path. | library | Reads files it is handed; runs `git` through the function it is handed. |
| `security-scan-findings.mjs` | Severities, a value as it may be printed, and the readers of the gitleaks, npm audit and osv-scanner reports, which keep only the fields that may be kept. | library | None. |
| `security-scan-env.mjs` | The environment git and the scanners get, with the git settings gitleaks depends on pinned, and the calls that start them. | library | Runs `git` and the tools it is handed. |
| `security-scan-report.mjs` | The printed lines, the exit code and the journal summary of a scan, from the results of its two checks. | library | None. |
| `outputfile.mjs` | What a failed job added to the file its stdout or stderr goes to, read back for its reason class. | library | Reads the file again, read only; runs `lsof` on macOS. |
| `schedule.mjs` | The `schedule` commands: add, list, remove, enable and disable, and the hand-over to the tick and to install. | library | Reads the journal; writes `schedule.json` through `timetable.mjs`. |
| `timetable.mjs` | The scheduled jobs in `schedule.json`, the checks on a stored job, and the lock. | library | Reads and writes `schedule.json` and `schedule.lock`. |
| `cron.mjs` | When a scheduled job is due: `every` steps, the five cron fields, next and due times on a wall clock. | library | None. |
| `tick.mjs` | `schedule tick`: the lock, each due job in turn, its missed, busy, lost and could-not-start lines, and the notices for a schedule it cannot use. | library | Appends to the journal; writes `schedule.json`. |
| `tick-due.mjs` | What a scheduled job's stored times and last run say: what is due or missed, a `lastDue` that cannot be counted from, and whether the last run still goes or was cut off. | library | Reads `lost/` through `lost.mjs`. |
| `tick-start.mjs` | Starts a due job as a `dotime-queue run` of its own in its folder, with its log in `schedule-runs/`. | library | Starts `dotime-queue run` processes; writes `schedule-runs/`. |
| `tick-notes.mjs` | The tick's notice book: one notice for a problem that would otherwise come back every minute. | library | Writes `schedule-notes.json`. |
| `tick-install.mjs` | `schedule install` and `uninstall`: the LaunchAgent, the systemd user timer or the crontab line. | library | Writes and removes the LaunchAgent or timer files; runs `launchctl`, `systemctl` and `crontab -l`. |
| `reaper.mjs` | One reaper run: idle dev servers, stray test runs, idle slots, overload, low disk. | entry point | Stops idle dev-server groups, writes `reaper-state.json`, prunes `slots/`, `line/`, `nested/` and `places/`. |
| `schedule-check.mjs` | The report on scheduled jobs in `~/Library/LaunchAgents`, macOS only. | entry point | Reads job files, appends to `schedule-check.jsonl`. |
| `setup.mjs` | The queue instruction block and where `setup` puts it in a project's agent files; the MCP settings it prints. | library | Reads and, with `--write`, writes `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` in the project folder. |
| `args.mjs` | The flags each command accepts, their values, the label and kind checks, and the usage text. | library | None. |
| `settings.mjs` | Defaults, `config.json`, which slot settings the user set, and the file names in the state folder. | library | Reads `config.json` and the `DOTIME_` variables, when an entry point asks; reads the core count and the CPU limit of the control group for the capacity plan, and for a `maxSlots` below the default `slots`. |
| `slots.mjs` | Slot, waiting-line, nested-run and place files: snapshot, join, take, release, update. | library | Reads and writes `slots/`, `line/`, `nested/` and `places/`; runs `ps` for process ages. |
| `lost.mjs` | Cut-off runs: the claim of a dead holder's slot and its one `lost` journal line, and the marker of an MCP re-run. | library | Moves slot files to `lost/` and removes them; appends to the journal. |
| `nested.mjs` | Nested runs: the marker a job is given, the check that a marker is genuine, and the key of a parent's places. | library | Runs `ps` when no listing is given. |
| `capacity.mjs` | How many slots a computer has, from its core count, its CPU limit and the settings the user set, and whether one more job may take an extra slot. Pure: it is handed numbers, so it holds for any computer. | library | None. |
| `gate.mjs` | Who may take a free slot, what keeps a job out, when a waiting job gives up; asks `capacity.mjs` about extra slots. | library | None. |
| `health.mjs` | The health gate: judges a reading, takes one, shares it for up to `pollMs` and at most 5 s. | library | Runs the health probes; reads and writes `health.json` and removes its abandoned temporary files. |
| `limits.mjs` | Run limits from the journal history. | library | None. |
| `kinds.mjs` | Job kinds and command stems. | library | None. |
| `failstop.mjs` | The stop for a check that failed twice on unchanged code, and the rule that tells two checks apart. | library | None. |
| `failreason.mjs` | The class of a failure from the end of its output and how it ended. | library | None. |
| `reasons.mjs` | The `reasons` report: failures by class and the ones that passed on a re-run of the same clean commit. | library | None. |
| `flaky.mjs` | Flaky checks: the ones that passed and failed on one commit with one command, the note `run` prints, and the `flaky` lines. | library | None. |
| `fingerprint.mjs` | A short hash of the code under test. | library | Runs read-only git commands, reads files in the working tree. |
| `journal.mjs` | Journal lines, pass stamps and `history` totals. | library | Reads and appends `journal.jsonl`. |
| `journal-window.mjs` | Reads the journal from its end, only as far back as a window and at most a byte cap, and the warning when it could not. | library | Reads `journal.jsonl`. |
| `notices.mjs` | Done, long-run and idle-slot notices and the notices store. | library | Writes `notices/`; runs `ps` for CPU samples. |
| `notify.mjs` | Sends a notice: log line, desktop notice, `DOTIME_NOTIFY_CMD`. | library | Appends `notify.log`, runs `osascript` or `notify-send` and the notify command. |
| `idle.mjs` | Idle verdicts from CPU samples; the dev-server test. | library | None. |
| `stray.mjs` | Finds large test runs outside the queue. | library | None. |
| `commands.mjs` | The test, shell and launcher command patterns, each with its reason, the one-shot test check, in time linear in the command's length, and `cmdString`, which writes an argument list as one command line. | library | None. |
| `git.mjs` | The queue's git calls, read-only and with time limits; whether a tree is clean, skip-worktree and assume-unchanged marks included; the repository's top folder for `setup`, the common git folder that names a repository for `release`, and whether a file is tracked. | library | Runs `git`. |
| `project.mjs` | The project of a job: label prefix, repository name or folder name. | library | Runs `git` through `git.mjs`. |
| `probes.mjs` | Readings from the operating system, one function each, with a macOS and a Linux branch where they differ; finds a system tool on the absolute PATH entries. | library | Runs `ps`, on macOS also `memory_pressure`, `sysctl`, `pmset`, `osascript`, `launchctl`, `plutil`, on Linux `notify-send`; reads `/proc/meminfo` and the disk through `statfs`. |
| `linux.mjs` | Readings Linux keeps in `/proc` and `/sys`, with their parsers. | library | Reads `/proc/meminfo`, `/proc/<pid>/stat`, `/sys/class/power_supply` and the CPU limit files under `/sys/fs/cgroup`. |
| `ps.mjs` | Parsers for `ps` output. | library | None. |
| `proctree.mjs` | Process trees: descendants, ancestors, a job's pids and CPU; group signals and stops, also of what a job left in its group. | library | Sends signals; runs `ps` when no listing is given. |
| `files.mjs` | JSON read with warnings (regular files only), the read of a file another program wrote for the queue (a regular file of this user, or of any user when asked, no link followed, with a size cap), atomic JSON write, removal of abandoned temporary files, append with folder (to a regular file that is not a link, ending a cut-off last line first). | library | Reads, writes and removes the files it is handed. |
| `timer.mjs` | Timers that can be cancelled, also ones longer than one Node timer can hold, and a sleep that can be ended early. | library | Sets and clears timers. |
| `wake.mjs` | Wakes a waiting job as soon as an entry of a folder its turn depends on changes, with the poll as the fallback; events close together give one look, an event that names a temporary file or an entry the job wrote itself none. | library | Watches folders without keeping the process alive; sets and clears timers. |
| `clock.mjs` | Clock times, days and zone offsets. | library | None. |
| `stats.mjs` | The percentile that limits and `history` share. | library | None. |
| `units.mjs` | Time units and rounding. | library | None. |
| `testkit.mjs` | Test helpers: temp folders, started processes, isolated git and state folder, stored notices, a script started as on another platform or with another core count (`asCores`), one started with a faster clock (`fastClock`) or one that marks its first clock reading (`clockSeen`), a stand-in for `fs.watch` (`fakeWatch`) and timers fired by hand (`fakeTimers`), job scripts that write a whole pid, and whether a pid has ended. | test helper | Creates and removes temp folders, signals processes the tests started. |

## Tests

From the repository's top folder:

```
npm test                         # everything (the same as node --test)
node --test queue/slots.test.mjs # one file
```

The code has no switch for the tests. A test that needs a made-up health reading, or a clock that jumps ahead, runs
the steps of `run` inside the test process and hands them stand-ins for the clock, the health reading and the
signals (see `queue/run.testkit.mjs` and the `queue/run*.test.mjs` files). Every test file gets a state folder of its
own inside the temp folder. Each test file holds one topic. Helpers that the files of one area share live beside them
in `<area>.testkit.mjs` (such as `queue/run.testkit.mjs` or `mcp/server.testkit.mjs`); like `testkit.mjs`, they are
left out of the package.

The tests run on macOS and on Linux, and CI runs them on both. The Linux readers are tested on sample text on any
computer, and a few tests start a script as if on the other platform. The tests that need launchd and `plutil` are
skipped on Linux, each with its reason.

## Publishing a release

A release is published to npm by the `publish` workflow, never from a laptop, and only after a maintainer approves
it. npm's trusted publishing gives the workflow a short-lived identity, no npm token is stored, and npm adds a
provenance statement that ties the package to this repository and commit. The trusted publisher on npmjs.com may only
stage a version: the workflow runs `npm stage publish`, and the version goes live once a maintainer approves it on
npmjs.com (Staged Packages) or with `npm stage approve`, with two-factor authentication, after npm's malware scan.
The steps: set the version in `package.json` and `server.json` and rename the changelog's `Unreleased` heading to it
(`queue/package.test.mjs` checks the three agree), merge, tag the commit `v<version>`, start the workflow by hand from
that tag, then approve the staged version. The workflow refuses any other ref and a version already on npm, and runs
the tests once more before it stages.
