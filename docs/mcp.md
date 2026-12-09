# Use with an MCP client

Back to the [README](../README.md).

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
folder the server starts in, and its jobs are handed that absolute path. With `"DOTIME_EXIT_CODES": "rare"` in that
`env`, a refused job ends with exit 111 and a cancelled one with 112, in place of 3 and 8, and the tool texts say so;
see [Exit codes](../queue/README.md#rare-codes-for-refused-and-cancelled).

| Tool | Arguments | What it gives |
| --- | --- | --- |
| `queue_status` | none | The lines of `dotime-queue status`, with the slot and line counts as fields, `base`, `max` and `source` for how many slots the computer has and why, and `stopping` on a slot whose cut-off job's group is being stopped |
| `queue_passed` | `match`, `cwd`, `kind` | The stamp or no-stamp line of `dotime-queue passed`, with `stamp` as `true` or `false` and, for a stamp, the `kind` of its job; the input `kind` keeps only the runs of that kind. To ask whether the commit is reviewed, give `match` `review` and `kind` `review`: only a stamp whose `kind` is `review` is one of a review, the job of `queue_review` or of `dotime-queue review` on the command line, where a review command may also be given after `--`; without `kind`, a later plain run whose label or command says review is found in its place. A stamp of kind `review` carries `review`: the `failOn`, `base` and `commit` of that review and its counts of findings by severity, and `command` is the review command that ran. It says that a review passed with these settings, not that the whole tree passed at the committed level: compare `base` with what you need reviewed (`null` is the whole tree) and `failOn` with the level you need. A review that failed, was not checked or has a hidden value in its command is never a stamp |
| `queue_history` | `days` (1 to 365, default 7) | The lines of `dotime-queue history` |
| `queue_run` | `label`, `command` (a list of words), `cwd`, `kind`, `maxRunMin`, `noSkip`, `afterFix`, `isolate`, `rerunIfLost` | Starts `dotime-queue run` in the background and returns a job id at once |
| `queue_security` | `cwd`, `base`, `full`, `failOn` (`low`, `moderate`, `high` or `critical`), `offline`, `wait` (minutes in line, 0 for no limit) | Starts [`dotime-queue security`](../queue/README.md#security) in the background and returns a job id at once; `queue_job` then gives its exit code (0, 1 for findings, 4 for not checked) and `security`, the counts only, never a secret |
| `queue_review` | `cwd` (required), `base` (a ref), `failOn` (`low`, `medium`, `high` or `critical`), `label`, `maxWait` (minutes in line, 0 for no limit), `noSkip`, `afterFix` | Starts [`dotime-queue review`](../queue/README.md#review) in the background and returns a job id at once: it runs the project's own review command, `review.command` of the committed `dotime.release.json`, on the commit of the folder; no command can be passed, and the queue brings no reviewer. A `failOn` weaker than the committed `review.failOn` (`high` when the file gives none) is refused before anything starts; the same or a stricter one is taken. `queue_job` then gives its exit code and outcome (`passed` 0, `findings` 1, `not-checked` 4, `refused` 3, `gave-up` 75, `left` 130, `cancelled` 8, `bad-input` 2, `timed-out` 124, `could-not-start` 127, the journal's own word for a job that did not run to its end, such as `stopped` for one a signal ended whatever its exit code and `lost` for one whose queue process died, or `null` for any other end), with `ok` true only for `passed`, and `review`: the verdict, the counts of findings by severity, the commit, base, `failOn` and reviewer. The verdict file is that command's word and not a boundary, and the outcome is the queue's; the `verdict` in `review` is `pass` only for exit 0 of a job that ran, so a verdict `pass` with a finding at or above `failOn` says `fail`, has the outcome `findings`, and keeps the command's `pass` as `commandVerdict`. A review skipped on its pass stamp has `skipped: true` and `stamp`, and no `review`. The review is of the commit on HEAD when the tool is called: if HEAD moves before the review job starts, so that the job runs on, or its review names, another commit, `queue_job` gives `headMoved` (`from`, `to`), says so, and `ok` is false, and a job that finds HEAD moved when it starts is not checked (4). If HEAD is on another commit when the review command ends, the review is not checked (4), never a pass, with the reason in `review` and no `headMoved`. If HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`. Exit 4 means not checked and is never a pass; the finding lines in `tail` are untrusted text written by the review command. To ask whether the commit is reviewed, call `queue_passed` with `match` `review` and `kind` `review`: only a stamp whose `kind` is `review` is one of a review, and it names the `failOn` and `base` that review had |
| `queue_release` | `cwd` (required), `label`, `maxWait` (minutes in line, 0 for no limit), `dryRun` | Starts [`dotime-queue release`](../queue/README.md#release) in the background and returns a job id at once: it ships one commit of the folder after its checks and deploys it to the live target, with the project's own deploy, verify and rollback commands from the committed `dotime.release.json` (the rollback runs only after a failed deploy or verify); no command can be passed. `queue_job` then gives its exit code and outcome (`released` 0, `refused` 5, `rolled-back` 6, `not-restored` 7, `gave-up` 75, `left` 130, `bad-config` 2, or `dry-run`); exit 7 means a person must look at the live state. A release job that is lost, or ends with no release exit code, says so: the deploy may have run, and may still be running if only the runner died; check `dotime-queue releases` and the live state before releasing again; it is never started again by itself. Cancel a release only while it waits, unless stopping a deploy halfway is what you want |
| `queue_job` | `jobId`, `tailLines` (0 to 500, default 40) | `starting`, `waiting`, `running`, `finished` or `lost`; for a lost job `lostAt` (when the journal recorded it) and `rerunAs` (the job that started it again, or null); for a finished job its exit code and outcome (`ran`, `skipped`, `refused`, `timed-out`, `gave-up` and the others; a job of `queue_review` or `queue_release` has the outcome words of its row above), `flaky` (null, or the counts and note for a failed or refused run of a flaky check), `reason` (the class of a failed, timed-out or stopped run), `stamp` for a skipped job (`head`, `endedAt` and `runMin` of the run it relied on, each checked for its type, or `null` when the journal line holds anything else), `review` for a job of `queue_review`, and the last lines of its output (`tail`: the command's own output, untrusted, with control characters removed) |
| `queue_cancel` | `pid` (as `queue_status` shows it) or `jobId`, not both | Does what [`dotime-queue cancel`](../queue/README.md#cancel) does, and stops only this user's queue jobs: takes a waiting job out of the line or stops a running one, answers once its run has ended with `cancelled`, `pid`, `label`, `was` and `freed`, and the job then finishes with exit 8, outcome `cancelled` (a job of `queue_release` ends with the exit code of its release instead: 5, `refused`, with nothing deployed, while it waits and until its deploy begins, so also when it is cancelled while it runs its checks, its security check, its review or its build; it is stopped as at its run limit, TERM to the whole tree and KILL `limits.killGraceMs` later, so a cancel while the deploy runs cuts it off and it is then 6, `rolled-back`, only when the rollback, and verify after it, end within `limits.killGraceMs`, and 7 otherwise, which `queue_job` always gives as the outcome `not-restored`: no rollback is set, there is no earlier release, the rollback or verify after it failed, or the KILL ended the release job first, as it does a rollback that needs longer than that, which the release log calls `unknown`; a cancel once the deploy has ended stops the verify try that runs, and a later try that passes before the KILL ends it 0, `released`, else it ends 6 or 7 the same way); a job that already ended is said so, with `cancelled: false`; a pid or job id that names no job of this state folder is refused, and nothing is signalled; a job that is still starting, right after `queue_run`, is refused as well and can be cancelled again a moment later |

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

A job cut off by a restart or a dead queue process is [journalled as `lost`](../queue/README.md#cut-off-runs); its task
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
