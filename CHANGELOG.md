# Changelog

What changed in each release of the `deployontime` package (`dotime-queue` and `dotime-mcp`). The full manual is
[queue/README.md](queue/README.md).

## Unreleased

- **Clean means clean**: a tracked file marked skip-worktree or assume-unchanged, or a repository's own
  `status.showUntrackedFiles=no` or submodule ignore setting, no longer hides an edit: the tree is not clean, so no
  pass stamp, no skip and no release; the security scan clears those marks in its private index copy and scans the
  files; a release reads `dotime.release.json` from the commit and refuses (exit 5) when the working file differs.
- **`dotime-queue release`** ships one commit only after its checks pass, as one queue job of the new kind `release`
  that holds one slot: the checks of `dotime.release.json` as nested runs (skipped only by `run`'s own rule), a fresh
  full `security` check (exit 1 or 4 refuses), the build, a clean-tree check, then the deploy, verify and, after a
  failure, the rollback to the previous release, run directly under the deploy run limit. One release per repository
  runs at a time. It exits 5 when refused (nothing deployed), 6 when rolled back and 7 when not restored, with a notice;
  `--dry-run` prints every step and runs nothing. **`dotime-queue releases`** lists the outcomes from the new release
  log `releases.jsonl`. Commands are printed and logged with secret values hidden (flags, `NAME=value`, `-p`, the
  password of `-u` and `--user`, `Bearer`, `Authorization:`, `Cookie:` and `X-Api-Key:`-like headers, URL user info,
  also inside a shell string), and the checks and build of a release are journalled the same way. A repository is its
  common git folder, so linked worktrees share one claim and one release history; the claim stays held while the release
  job or the step it runs lives, each known by its start marks, so a reused pid or group number holds nothing, and a
  refusal names the holder and its file; a release whose log cannot be written, whose `dotime.release.json` is not
  tracked, that was stopped or that has too little run time left is refused before the deploy; a release whose process
  died during the deploy ends `unknown` with a notice, and the deploy is left to finish instead of being stopped
  halfway, its output moved off a pipe nobody reads so it never dies of SIGPIPE and the pipe is let go of; a release job
  that dies during the deploy while its `release` process lives leaves the claim held until the deploy has ended.
  `verify.timeoutSec` sets each verify try's limit.
- A job of kind `release` never gives a pass stamp, never counts as flaky and is never refused by the
  repeated-failure stop, as a `security` job already was not.

- **`dotime-queue security`** and the MCP tool `queue_security`: gitleaks on the commits, the staged and unstaged
  changes and the new files git does not ignore, and npm audit or osv-scanner on the lockfiles, as one queue job of
  the new kind `security`. It runs only the scanners you have, keeps ids, files, lines, commits, packages and
  severities but never a secret, exits 1 for findings and the new 4 when a check could not run, is never skipped or
  stamped, and gets the reason classes `security` and `not-checked`. `--offline` sends nothing over the network.
  Without `--base` it is the full check, for releases; with `--base <ref>` it scans `<ref>..HEAD` and checks the
  dependencies only when a lockfile or manifest changed, printing the skip; `--full` forces the full check. A
  `review:` line names changed sign-in, payment, upload or secrets files without changing the exit code. Merge
  commits are read against their first parent, and new files are scanned through a private copy of the git index,
  so ignored files are never read. The repository's attributes are replaced by a `* diff` tree written to a private
  object folder (`GIT_ATTR_SOURCE`, git 2.42 or newer; `core.attributesFile` on an older git), so `-diff`, `binary`,
  textconv and filter drivers and NUL bytes hide no key and no driver runs; inherited `git -c` and `GIT_CONFIG_*`
  settings are never passed on; colour, `log.showRoot` and the other settings that change what gitleaks reads are
  pinned over every config file; an `info/attributes`, or on an older git a `.gitattributes`, that could hide content
  is not checked. A gitleaks scan that logs an error (gitleaks stops reading when git writes to stderr, yet exits
  0) is not checked, `core.autocrlf` and `core.safecrlf` are pinned off and the history is read with `--no-notes`;
  an npm audit report that is not whole, or an osv-scanner exit code that does not fit its report, is not checked
  too. A key a merged branch brought in is counted once, and a nested repository git does not track is named as not scanned. The
  dependencies checked are those of JavaScript (npm, pnpm, yarn), Python, Go, Rust and Ruby lockfiles; PHP projects
  are not checked yet.
- **The macOS tick fires on the minute.** The LaunchAgent uses an empty `StartCalendarInterval` instead of
  `StartInterval` 60, so it runs at the start of every minute as cron and the systemd timer do, does not drift, and
  runs once on wake for the minutes the Mac slept through. Run `dotime-queue schedule install` again to switch a tick
  installed by an older version.
- **A clock change on Linux no longer makes a live job look gone.** `ps` there counts a process's age from the boot,
  so after the wall clock was set, a job that had claimed a slot but not yet started its command could lose its slot
  to another job. Slot, line, nested-run and place files, the schedule lock, the tick's last run, the MCP runner and
  the worktree and owner files of `--isolate` and `integrate` now also keep the process start in clock ticks since
  boot, which the clock cannot move, and the boot they belong to, so a process after a restart with the same pid and
  ticks is never taken for the old one; macOS and files written by an older version are judged as before.
- A slot or lock file that names pid 0 or 1, or a pid that is no number, no longer holds its slot for ever: it is
  freed like the file of a holder that is gone. `queue/schedule-check.mjs` gives a job whose calendar entry sets
  neither `Minute` nor `Hour`, which fires every minute, the half-hour log age limit instead of three hours.

## 0.3.2

- **No missed due time is dropped without a word** ([#36](https://github.com/Moezat220/deployontime/pull/36)). When
  the schedule tick comes back after a gap, every due time before the newest is now counted as missed: before, due
  times from the last 2 minutes other than the newest were neither started nor reported. A single late due time just
  starts, and is no longer also reported as missed. Found by a real launchd test on macOS.
- Everything in 0.3.1, which was tagged but not published to npm.

## 0.3.1 (tagged, not published)

- **CPU-aware slots** ([#31](https://github.com/Moezat220/deployontime/pull/31)). The base `slots` (2) always stay.
  On a computer with more than 5 cores, a job may take an extra slot, up to half the cores, but only while the live
  CPU reading is below `extraSlotCpuPct` (60) and no job started in the last `extraSlotSettleSec` (5 s). The health
  gate applies to every job. A `slots` count you set yourself always wins: without `maxSlots` it means no extra slots.
  A computer with up to 5 cores behaves as before. `dotime-queue status` and `queue_status` show the effective count
  and why. The decision lives in `queue/capacity.mjs`. New settings: `maxSlots`, `extraSlotCpuPct`,
  `extraSlotSettleSec`.
- **Failure reasons** ([#32](https://github.com/Moezat220/deployontime/pull/32),
  [#33](https://github.com/Moezat220/deployontime/pull/33)). A failed run's journal line gets a reason class (port,
  network, disk, files, memory, test, build, run-limit, signal or unknown), read back from the file its output
  went to. Only a fixed token such as `EADDRINUSE` is stored, never output text; the job's own output is untouched.
  New command `dotime-queue reasons [--days N] [--json]`, and `queue_job` carries `reason`. Nothing is retried: this
  only measures.
- **Cut-off runs are recorded as lost** ([#34](https://github.com/Moezat220/deployontime/pull/34)). A run cut off by
  a restart or a dead queue process gets one `lost` journal line instead of vanishing, and its slot is freed safely.
  `lost` never counts for fail-stop, flaky checks or run limits. `history` shows `lost N`. MCP tasks of such a run end
  failed with a plain message; the new `queue_run` argument `rerunIfLost` starts one lost job again, once.
- **Full-disk notice** ([#30](https://github.com/Moezat220/deployontime/pull/30)). When the schedule tick cannot save
  even its notes file, its notice goes out once an hour instead of not at all.

## 0.3.0

- Isolated runs: `run --isolate`, `integrate`, `discard` and `worktrees`
  ([#27](https://github.com/Moezat220/deployontime/pull/27)).
- Scheduled jobs: `dotime-queue schedule` with one system entry that runs the tick every minute
  ([#28](https://github.com/Moezat220/deployontime/pull/28)); the entry names a `node` that survives an upgrade
  ([#29](https://github.com/Moezat220/deployontime/pull/29)).

## 0.2.0

- Flaky checks flagged from the journal, and `dotime-queue flaky`
  ([#23](https://github.com/Moezat220/deployontime/pull/23)).
- MCP tasks: long-job results without polling, and a done notice
  ([#24](https://github.com/Moezat220/deployontime/pull/24)).
- The website deployontime.com as the package homepage ([#25](https://github.com/Moezat220/deployontime/pull/25)).

## 0.1.1

- Listed in the MCP Registry ([#20](https://github.com/Moezat220/deployontime/pull/20)), and a hint on what to do
  when low memory or disk holds a job ([#21](https://github.com/Moezat220/deployontime/pull/21)).

## 0.1.0

- The first release: the machine queue `dotime-queue` and the MCP server `dotime-mcp`.
