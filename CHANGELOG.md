# Changelog

What changed in each release of the `deployontime` package (`dotime-queue` and `dotime-mcp`). The full manual is
[queue/README.md](queue/README.md).

## 0.7.3

Two exit codes of the queue can now be moved to rare codes, so that a job's own code is less often taken for the
queue's. Nothing changes unless you ask for it:

- With the environment variable `DOTIME_EXIT_CODES=rare`, a check refused because it already failed twice on unchanged
  code exits **111** in place of 3, and a job taken out by `dotime-queue cancel` exits **112** in place of 8. A test
  runner, for one, may exit 3 on an internal error of its own.
- Unset, or with any other value, the codes stay 3 and 8.

The default changes to 111 and 112 in version 0.8.0. To move over before that, set the variable for every caller of
the queue, run `dotime-queue setup --write` again to refresh the block in your agent files, add the variable to the
`env` of the MCP server entry, and run `dotime-queue schedule install` again if you use the schedule. The `refused:`
and `cancelled:` lines, the texts of the MCP tools and the block of `setup` name the code in force. 75 (gave up
waiting) and 124 (run limit) do not change. As before, a code is the queue's only when the queue also prints its
`dotime-queue: refused:`, `cancelled:`, `gave up:` or `timed out:` line on stderr.

Upgrade if a script or agent file of yours checks for exit 3 or 8 from `dotime-queue`: it has until 0.8.0 to check
for 111 or 112.

## 0.7.2

`dotime-queue review --json` prints the result of a review as one JSON line on stdout, for a program that starts
`review` and reads its result without parsing the `review:` line. Every other line goes to stderr: the `finding:`
lines, the `review:` result line and the queue's own `dotime-queue:` lines. The JSON line has the fields `verdict`
(`pass`, `fail` or `not-checked`), `exit`, `meaning` (the word for the exit code, such as `findings` for 1 or `gave-up`
for 75), `findings` with the counts for `critical`, `high`, `medium` and `low`, `commit`, `base` and `label`,
in that order. The exit code is the same with or without the switch, a usage error (exit 2) prints no JSON
line, and without `--json` the output is what it always was.

Upgrade if a program of yours parses the `review:` result line or maps the exit codes of `review` by hand.

Inside the package, every file of code or tests is now 300 lines or less: long modules and test files were split
by responsibility, with no change to what the queue does.

## 0.7.1

No change to what the queue does. The manual now says exactly when the queue writes in your repository, and the
README is shorter, with the longer parts moved to pages of their own.

Upgrade if you read the manual from the package: 0.7.0 said the queue never edits your repository.

- **When the queue writes in your repository.** The manual said the queue never edits your repository. It does when
  you ask: `setup --write` adds the queue instruction to the project's agent files, or creates `AGENTS.md` when there
  is none, and an isolated run (`--isolate`) adds a worktree and a branch and commits the job's changes on that
  branch. The manual now says so, and that only `integrate` moves your branch.
- **A shorter README.** The README is cut to one screen of about 200 lines. How it works, the MCP setup, the FAQ, the
  install steps and the tests moved word for word to pages under `docs/`, which the README links to, with a page on
  the architecture, a page on how the project was built and checked, and a demo recorded from a real session.
- **The tests that need the real gitleaks run in CI** on Linux with Node 22 and Node 24, and fail there in place of
  skipping when gitleaks is missing.
- **Inside the code**, `cmdString` moved from the journal module to the commands module, so the modules import each
  other in no cycle; a test keeps it that way and keeps files and functions under a length limit.

## 0.7.0

A waiting job now looks again as soon as a slot, the line or a place changes, instead of only every `pollMs`. Also:
a killed `release` process that its parent has not reaped yet counts as gone, `cancel` removes the temporary file a
killed `cancel` left, `queue_review` refuses a folder with no commit on HEAD at once, and the steps to remove the
package name `dotime-queue schedule uninstall`.

Upgrade if jobs often wait in line: they look again as soon as a slot is given back, not up to `pollMs` (3 seconds)
later. Upgrade also if you use `release`: a deploy whose `release` process was killed and not yet reaped was stopped
halfway.

- **A waiting job looks again as soon as a slot or the line changes**, not only every `pollMs` (3 seconds), and a
  nested run that waits for a place as soon as a place is freed. Measured on one Mac with default settings: six
  2-second jobs started together took 6.80, 6.83 and 6.82 s through the queue, against 17.67, 17.66 and 17.71 s
  before; two jobs waiting behind two 12-second jobs used 0.40 and 0.26 CPU seconds, against 0.42 and 0.26 before.
  The health gate is the same, and where a folder cannot be watched the job looks every `pollMs` as before.
- **A `release` process killed during the deploy** whose parent had not reaped it yet (a zombie) still counted as
  running to the release job, so the stop the queue sends then reached the deploy: the deploy was stopped halfway
  and no `unknown` end line was written (for a first release, the end line said `not-restored`). To the job, a zombie
  now counts as gone, also one that its parent reaps while the job reads it: it writes the `unknown` line, sends the
  notice, and leaves the deploy to finish.
- **The step relay of a release** still counted a killed `release` process that its parent had not reaped yet (a
  zombie) as running, so a deploy left to finish kept writing into a pipe nobody read, and the caller's pipe was not let
  go of. To the relay too, a zombie now counts as gone: the step's later output goes to the file or `/dev/null`, and
  the pipes are let go of.
- **A `cancel` killed between writing its request and moving it into place** left the temporary file in `cancel/`
  for good, as the clean-up of that folder skipped it. A `cancel` that signals a run now also removes such a file
  once it is a minute old; a younger one is a write still in progress and stays.
- **`queue_review` in a repository with no commit on HEAD** was not refused, and its request kept no commit, so the
  HEAD moved check was skipped for that job. Like `dotime-queue review`, the tool now refuses such a folder as an
  argument error before anything starts: "there is no commit on HEAD to review; commit first".
- **The steps to remove the package**, in the README and the manual, now start with `dotime-queue schedule
  uninstall` for anyone who ran `schedule install`, and say to remove by hand a crontab line that `install` printed.
- **The exit code table of the manual** names for exit 1 also a `cancel` that could not read the process list
  before the TERM, as the `cancel` section already said.
- **The notes of 0.6.0** said that the MCP tool texts tell that `tasks/cancel` of a waiting release exits 130; they
  do not, and that entry now says so.

## 0.6.0

A new MCP tool, `queue_review`, which runs `review` for an MCP client, and `kind` in `queue_passed`, so a client can
tell a passed review from a plain run labelled review. Also: 1 slot by default on a computer with a CPU budget under 2
CPUs, `setup` says when the health gate is shut, and fixes to `review`, `cancel` and `releases`.

Upgrade if you read review verdicts from the journal: before this release a review line that was not exit 0 could
still say `pass`. Upgrade also if you use `cancel`, or run the queue on a computer or in a container
with a CPU budget under 2 CPUs, where 2 jobs at once could crowd it.

- **The new MCP tool `queue_review`** keeps the commit on HEAD it was called on, which `failOn` is checked against.
  `queue_job` then gives `headMoved` (`from`, `to`), says that HEAD moved, and gives `ok` false when the job ran on,
  or reviewed, another commit: one that waited in line while HEAD moved (not checked, exit 4), or one that started
  after HEAD moved, which `review` itself cannot tell. A review whose command ends with HEAD on another commit is not
  checked (exit 4), as before, and has no `headMoved`; HEAD that moves after the job has ended changes nothing in
  `queue_job`.
- **The MCP tool `queue_job`** gives a review job that did not run to its end the word its journal line has, such
  as `stopped` for one a signal ended and `lost` for one whose queue process died; `ok` stays false.
- **The MCP tool `queue_job`** gives the `stamp` of a skipped job only in its own shape: `head` a full commit,
  `endedAt` a text made one line, `runMin` a number of minutes; other fields are left out, and a stamp of any other
  shape is `null`.
- The text `setup --write` puts in agent files says that a review that passed on a commit is skipped the same way as
  a test or lint run. Run `dotime-queue setup --write` again to put the new sentence into a project's agent files.
- **`dotime-queue review`** also removes the private folders an earlier version left in the state folder's
  `review/` without a pid in their names (`verdict-<random>`, `summary-<random>`), once they are more than a day old.
- **`dotime-queue review`** never journals the verdict `pass` on a line that is not exit 0 of a job that ran: such a
  `pass` is written as `fail` when the job ran and ended with exit 1, and as `not-checked` for any other end, with the
  `pass` kept as `commandVerdict`. So a verdict `pass` with a finding at or above `--fail-on` is now `fail` there.
  This rule turns only a `pass`: it leaves a verdict `fail` or `not-checked` as it finds it. The MCP tool `queue_job`
  gives `commandVerdict` too, names it in its text, and reads a line written before this change by the same rule, so
  it never shows `pass` for such a line.
- **`dotime-queue setup`** (not with `--mcp`) reads the health gate once and, only when it is shut now, says why,
  that jobs wait until it opens, and the hint a waiting `run` prints: which limit to lower in which `config.json`.
  It still never writes the state folder, and a reading that fails prints nothing. It reads `config.json` for the
  limits, so it now prints the warnings of that file too, as every other command does.
- **The default slot count** is 1 instead of 2 on a computer whose CPU budget is under 2 CPUs: the smaller of the
  cores Node reports and, on Linux, the CPU limit of the control group (`/sys/fs/cgroup/cpu.max`, or the version 1
  quota and period files). Extra slots never raise it there unless `maxSlots` is set, and a `slots` set in
  `config.json` is never lowered. `status` says in its slots line when the default was lowered, and how to set it.
  `maxSlots` is judged against that base: `maxSlots` 1 fits there, without a warning. The limit is read at the top of
  `/sys/fs/cgroup`, which is the limit of a container; one set on a systemd slice of the host is not read, so set
  `slots` yourself there. The warning of a `maxSlots` that does not fit gives the base slots it needs at least and
  says the most is the base slots.
- **`run --isolate`** in a repository without `user.name` and `user.email` now says what to do, in order: the two
  `git config` commands for the repository, then a commit in the worktree it names, then `integrate`. It no longer
  prints the plain integrate line in that case. The folder in those commands is quoted for a POSIX shell where it
  needs it, so they work when pasted also for a folder with a space or a quote in its name.
- **The manual** says under `review` that a later exit 1 or exit 4 of the same review on the same commit voids its
  pass, so the next review runs again until a new pass.
- **`dotime-queue releases`** shows the previous release of a release that was refused before its deploy (by a
  check, the security check or the review), as the release that was live then, instead of `previous none`: the `end`
  line of a refusal now names it. Lines written before keep showing `previous none`.
- **`dotime-queue cancel`** removes its request when it exits 1, so a run that has not taken its TERM as a cancel
  takes a later TERM as a plain stop again; a running job that did goes on stopping as cancelled. A failed or empty
  reading of the process list no longer reads as the end of the run while it waits, so it can no longer say
  `cancelled` too early, nor as another process before the TERM, where `cancel` looks again for up to 2 s and then
  exits 1 with nothing signalled. A cancel that signals a run removes only the requests named for pids that no
  longer run, unread.
- **The MCP tool `queue_review`** starts `dotime-queue review` in a folder as a job, with `base`, `failOn`, `label`,
  `maxWait`, `noSkip` and `afterFix` and no way to pass a command: the review command is `review.command` of the
  committed `dotime.release.json`, and a `failOn` weaker than the committed `review.failOn` (`high` when the file gives
  none) is refused. `queue_job` gives its exit code, its outcome (`passed`, `findings`, `not-checked`, `refused`,
  `gave-up`, `left`, `cancelled`, `bad-input`, `timed-out` or `could-not-start`, or the journal's word, such as
  `stopped` or `lost`, for a job that did not run to its end) and the verdict and counts as `review`. A lost review
  job is never started again.
- **The MCP tool `queue_passed`** names the `kind` of a stamp's job and takes `kind` as an input that keeps only the
  runs of that kind. With `match` `review` and `kind` `review` it finds the stamp of a review that passed, which a
  later plain run labelled review can neither hide nor stand in for, and gives as `review` the `failOn`, `base` and
  `commit` of that review and its counts: a review passed with these settings, which is not the whole tree at the
  committed level when the base is narrow.
- **The manual and the README** say which exit code a cancelled release ends with at each step, that `tasks/cancel`
  of a waiting release exits 130, and that a lost release is not simply run again: look at `dotime-queue releases`
  and the live state first. The MCP tool texts say the first and the last.

## 0.5.0

Two new commands, `review` and `cancel`, two new MCP tools, `queue_cancel` and `queue_release`, and two fixes to
`release`.

Upgrade if you start `release` with `--cwd`, from another worktree or from a folder below the top folder: before this
release its checks, its security check and its build ran in the folder you started it in, not in the released
repository (the last entry below says what that meant and what to do after an affected release).

- **`dotime-queue review`** runs the project's own review command (the words after `--`, or `review.command` of the
  committed `dotime.release.json`) as one queue job of kind `review`, hands it the commit, the base and the path of a
  verdict file in a private folder, and exits 0 for a pass, 1 for verdict `fail` or a finding at or above `--fail-on`,
  and 4 when the verdict cannot be trusted. The command starts at the git top folder, and a review whose commit is
  not on HEAD before and after it is not checked. A pass stamps and skips like a check, unless the command has a
  hidden value, `--after-fix "<note>"` runs a review that failed twice on unchanged code, and a `release` with
  `review` set runs it after security and before the build, refusing the release on any other exit.
- **`dotime-queue cancel <pid>`** takes a waiting or running job out of the queue at once, by the pid `status` shows:
  a waiting job leaves the line, a running one is stopped as at the run limit and the nested runs inside it stop
  with it, and its `run` exits 8 with a `cancelled:` line. The journal line is `cancelled`, which never counts as a
  failure.
- **The MCP tool `queue_cancel`** does what `dotime-queue cancel` does, through the same code, by `pid` or by the
  `jobId` of a job the server started, and stops only this user's queue jobs; `queue_job` then shows the job as
  `cancelled`, exit 8, except a release job, which ends with its release's exit code: 5 while it waited, and 6 or 7
  once its deploy had begun.
- **The MCP tool `queue_release`** starts `dotime-queue release` in a folder as a job, with `label`, `maxWait` and
  `dryRun` and no way to pass a command; `queue_job` gives its exit code and outcome (`released`, `refused`,
  `rolled-back`, `not-restored`, `gave-up`, `left`, `bad-config` or `dry-run`). A lost release job says that its
  deploy may have run, and is never started again.
- The text `setup --write` puts in agent files names exit 8 and the `cancelled:` line among the queue's own codes.
  Run `dotime-queue setup --write` again to update it.
- `release` gives the verify command `DOTIME_VERIFY_COMMIT`, the commit that should be live (the release commit after
  the deploy, the previous release's commit after a rollback), and `DOTIME_VERIFY_AFTER` (`deploy` or `rollback`). A
  verify that checks the live commit should check `DOTIME_VERIFY_COMMIT`: one that checked `DOTIME_RELEASE_COMMIT`
  could not pass after a rollback that worked, so the release ended `not-restored` instead of `rolled-back`.
- Fixed: on a busy computer a `release` could be refused with `the release job ended with exit 2 before its first
  step`, and a `run` inside a job could wait in line as a run of its own, when the queue process was held for a
  moment right after it started the job. A job's command now starts only once its slot file, or for a nested run its
  nested note, names the job's process group. This changes one case you may notice: a job whose slot file or nested
  note is gone or cannot be written when `run` notes the process group, as on a full disk, used to run anyway. It
  now ends at once as `could-not-start`, with a `start failed:` line and exit 127, and its slot is freed. The same
  end comes when the process group is still not in the slot file or nested note after 30 seconds.
- Fixed: a `release` ran its checks, its security check and its build in the folder it was started in, not at the top
  folder of the released repository. Three ways of starting one were affected. With `--cwd` from a folder of another
  repository, or from another worktree of the same one, the checks and the build ran on that checkout's files and
  commit and the secrets check read its history, so the release could pass and deploy a commit none of them had
  seen. Started in a folder below the top folder, the checks and the build started in that subfolder: the release
  was refused when a relative command was not found there, or it passed on less than the whole repository when a
  command is scoped by its folder, such as the test script of a nested package or a linter given `.`. In each case
  the pass stamp named the top folder and the released commit. Every step of a release now starts at the top folder
  of the released repository, and the variables that name a repository to git (`GIT_DIR`, `GIT_WORK_TREE` and the
  others a git hook sets) are taken out of the environment of its steps, so a step's own git commands read the
  released repository as well. A check or the build whose top folder is gone when it is to start ends as
  `could-not-start`, with the line `start failed: exit 127, the folder <dir> is gone`. A pass stamp that an
  affected release wrote before this fix cannot be told from a true one, so a test or lint check of that same commit
  can still be skipped on it; a new commit makes it moot, so make one before you release again after a release
  started in one of these ways.

## 0.4.2

A hardening pass on input, output and the state folder.

Upgrading changes what you may notice in these ways:

- A state folder that belongs to another user is no longer used: every command, the reaper, the schedule tick and
  the MCP server print one line and exit 1 instead of going on with a warning.
- `run --label` and `schedule add --label` refuse a label with control characters or over 200 characters (exit 2).
  A job already in `schedule.json` with such a label is still started by each tick, but the run it starts exits 2
  before it writes a journal line, so `last:` in `schedule list` does not show it; only `schedule-runs/<id>.log` does.
  `schedule remove <id>` and a new `add` fix it. `release --label` and the MCP `queue_run` label follow the same rule.
- `schedule add` and `schedule list` print what a job runs and where: the line now has
  `; command <command>, in <folder>[, isolated];` before `next:`. A script that reads these lines may need a change.
- `run --kind` takes only `test`, `lint`, `build`, `deploy`, `security`, `release`, `debug` and `other`, in any
  case; any other kind exits 2. `--kind release` is kept for the release job, and `--kind security` lifts the
  repeated-failure stop only for the queue's own scan.
- The text `setup --write` puts in agent files has one more sentence: a code of 3, 75 or 124 is the queue's only with
  its `refused:`, `gave up:` or `timed out:` line on stderr. Run `dotime-queue setup --write` again to update it.

What else changed:

- **Printed text is cleaned**: every line the queue writes itself and every MCP tool result, the output tail of
  `queue_job` included, has its control characters and direction marks removed; tabs and line feeds stay. The output
  of a job under `run` still passes through as the job wrote it. A stored label, from an old journal row, a slot file
  or `schedule.json`, is shown on one line: a line feed, carriage return, tab, line separator (U+2028) or paragraph
  separator (U+2029) in it becomes a space.
  The `queue_job` description says the tail is the command's own, untrusted output.
- **State files**: a FIFO or device in place of a settings file or the command key is reported at once instead of
  blocking; a line is never appended through a link, and an MCP job log that is a link or not a regular file is
  refused; a cut-off last line of the journal gets its line feed before the next line.
- **Flaky checks** count runs together only when they ran the same command, so a pass of `true` under a check's label
  never makes a real failure look flaky.
- **Lost MCP jobs** start again only at `queue_run`, `queue_security` or `tasks/get`, never at a read-only tool, with
  their words built again from the stored fields.
- **`schedule add` and `list`** show what a job runs and in which folder, with secret values hidden.
- **The reaper** judges one-shot test commands in linear time, lists only your own processes, and sends KILL only to
  a process that still has the start time it noted.
- **Host tools and git**: system tools are started from absolute `PATH` entries only; git variables such as
  `GIT_DIR` set by a hook do not reach the queue's own git calls; `discard` and `integrate` refuse a state file that
  points outside its job; `schedule install` writes its files 600 and keeps only absolute `PATH` entries.
- **Docs**: a trust boundary section in SECURITY.md (same-user tool, cooperative limits, one MCP view per user,
  untrusted job output, repository hooks, worktrees are not a sandbox, not as root).

## 0.4.1

A documentation release: no code changed since 0.4.0.

- **The README in the package is current**: it says 0.4.1 is the release on npm, with the security check and the
  release command, where 0.4.0's README still said they were coming in the next release.
- **The one network exception is named**: the manual says the queue opens no network connection of its own, and that
  the dependency part of `dotime-queue security` (and so `release`) sends your lockfile's package list to the npm
  registry or to OSV unless you give `--offline`.

## 0.4.0

Two new commands and a hardening pass after a security review of the queue.

Upgrading from 0.3.2 changes what you may notice in these ways:

- The state folder (`~/.dotime` or `DOTIME_HOME`) is made mode 700 and its files 600 at the next command, with one
  line saying so.
- A pass stamp older than the run window (14 days by default) no longer skips a check.
- Two commands that differ only in a hidden value, such as `--token=…`, are different checks; an MCP job whose command
  held a secret is not started again after a restart (`rerunIfLost`), because its real words were never stored.

- **Published with provenance, approved by a person**: from this release on, the hand-started `publish` workflow
  stages each version with npm trusted publishing (no npm token is stored, and npm shows a provenance statement tying
  it to this repository and commit), and it goes live only when a maintainer approves it after npm's malware scan. Every GitHub Action is pinned to a commit, and a test keeps the version in
  `package.json`, `server.json` and this changelog the same.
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
- **Contributing**: a [Contributor License Agreement](CLA.md) that outside pull requests accept by ticking one box
  (contributors keep their copyright, and merged work stays open here under the AGPL), checked by the read-only `CLA`
  workflow; [CONTRIBUTING.md](CONTRIBUTING.md) says what needs no agreement (issues, ideas, add-ons in their own
  repositories) and how merged work is credited.
- **The journal is read in windows**: nothing reads `journal.jsonl` whole any more. `run` reads it from the end only as
  far back as its rules need (the largest of the run-limit, flaky and fail-stop windows, 14 days by default), at most
  32 MB, and drops the rows before the job waits; `history`, `reasons` and `flaky` read their `--days`. A journal
  that cannot be read, or whose window is larger than that, gives one `journal:` warning line, never skips a run, and
  says when the repeated-failure stop could not be judged. A pass stamp older than the window no longer skips a check.
- **A killed wrapper leaves nothing running**: when the wrapper of a job ends by a signal, as after `kill -9`, `run`
  sends TERM and then KILL to what is left in the job's process group before it frees the slot, prints a
  `left behind:` line and journals `leftInGroup`; the run stays journalled as stopped.
- **A run killed with its wrapper leaves nothing running either**: when `run` dies with the wrapper, as after
  `pkill -9 node`, the queue command that finds its slot sends TERM and then KILL to this user's processes left in the
  job's group, only while that group is provably the job's own, holds the slot until the group is empty, and journals
  `leftInGroup` on the `lost` line.
- **Window reads keep their window**: one journal line with a clock far in the past no longer ends the read early,
  the day of slack before a window is no longer returned (a pass 14 to 15 days old no longer skips), and `release`,
  `schedule list` and the MCP server's lost-job checks read windows too. A read cut off by its cap never makes the
  tick journal a scheduled run as lost.
- **`status` says a slot is stopping**: a slot held while what a cut-off run left in its group is stopped shows as
  `stopping what "<label>" left in group <N>: TERM at <time>, KILL due <time>`, not as a running job with a dead pid,
  and `queue_status` gives it as `stopping` on the job's entry.
- **Wrong-clock lines never end a window read**: a journal line more than a window length (and more than a year)
  older than the window is skipped without counting toward the stop, so a run of them no longer hides the newer
  lines before them; only the 32 MB cap ends such a read, with its warning.
- **A scheduled run's start is its own**: the tick keeps the time read right after the run was started as `lastBorn`,
  so a slow notice before the start no longer makes the next tick take the live run for lost and start a second one.
- **Private state folder**: every process that writes to the state folder makes it with mode 700 first, and one that
  already exists with group or other bits is made 700 with one line on stderr (another user's folder is left alone,
  with a warning). The queue's folders in it are 700 and its files 600, the MCP job logs included; an older journal or
  log is made 600 at its next line. The umask the jobs inherit is not changed.
- **Commands are stored redacted**: the journal `cmd`, the MCP request file and what `passed`, `queue_passed` and
  `queue_run` print hide secret values as `release` already did, and so do the slot files and `queue_job`, also for
  an older request. Each journal line keeps a keyed hash of the command as it ran (`cmdKey`, with the key in the new
  `command-key` file), so `jest -t login` and `jest -t logout` are different checks: a pass of one never skips the
  other, and a retry with a new hidden value is not refused as unchanged, also after two failures journalled by an
  older version. An old line without the hash stamps only a command with no hidden value. Every windowed read above
  matches commands this way, and `release --dry-run` judges a skip by `cmdKey` as `run` does. An MCP job whose command
  held a secret gets its real words on the runner's command line only and is not started again when it is lost; the
  label is not looked at, so `oauth: unit tests` is no secret.
- **Clean means clean**: a tracked file marked skip-worktree or assume-unchanged, or a repository's own
  `status.showUntrackedFiles=no` or submodule ignore setting, no longer hides an edit: the tree is not clean, so no
  pass stamp, no skip and no release; the security scan clears those marks in its private index copy and scans the
  files; a release reads `dotime.release.json` from the commit and refuses (exit 5) when the working file differs.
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
