# How the queue works

Back to the [README](../README.md).

<p align="center">
  <img src="assets/status.svg" alt="dotime-queue status: two jobs running, one waiting for a free slot" width="860">
  <br>
  <sub>Example output, shortened.</sub>
</p>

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

For a program that starts a review, such as a release script, `dotime-queue review --json` prints the result as one
JSON line on stdout: the verdict, the exit code and its meaning, the counts of findings by severity, the commit, the
base, the path of the verdict file and the label. Every human line goes to stderr, and the exit code is the same as without the
switch.

When a check fails that both passed and failed before on the same commit from a clean tree, `run` adds a `flaky:` line
saying the failure may not come from the change; it is advice only and changes no exit code. Timeouts, stops and runs
with uncommitted changes never count, and `dotime-queue flaky` lists the flaky checks.

Scheduled jobs, such as the full suite every night or a lint every hour, go through the same `run`:
`dotime-queue schedule add --label "shop-api: suite" --cron "0 2 * * *" --no-skip -- npm test`. One small system entry runs
`dotime-queue schedule tick` every minute, which starts what is due, reports a missed run and catches up only once.

Only commands started through the queue are queued. A command an agent runs directly, such as a plain `npm test`, is
not. The queue does not change your code. In your repository it reads, and writes only when you ask: `setup --write`
adds the queue instruction to the project's agent files (without `--write` it only shows the change), and
`run --isolate` adds a worktree and a branch, where only `integrate` moves your branch, by a fast-forward after the
check passed; it keeps its state in `~/.dotime`.

## The benchmark on GitHub's runner

Anyone can also run [the benchmark](../README.md#measured) on GitHub's macOS runner: in Actions, pick "Benchmark
(manual)" and press Run workflow. It is not one of the required checks and only starts by hand. The runner is smaller
than the Mac of [Measured](../README.md#measured), so the settings are scaled to it by the same rule (about twice as
many busy threads as cores; less memory per thread only if 400 MB would not fit in half the RAM); the runner's cores
and memory are recorded in the results. Every run uploads all its results (the raw JSON, the full output and the queue
journals) as one artifact named benchmark-results, whatever they show.
