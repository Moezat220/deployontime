# FAQ

Back to the [README](../README.md).

<details>
<summary><strong>How do I know a long job has finished?</strong></summary>

A job that ran 5 minutes or more sends a done notice, and MCP clients with tasks support get the result by themselves.
</details>

<details>
<summary><strong>What happens to a job when the computer restarts?</strong></summary>

It is journalled as `lost`, never silently dropped, and counts as no failure; see
[Cut-off runs](../queue/README.md#cut-off-runs).
</details>

<details>
<summary><strong>Can it run a job on a schedule?</strong></summary>

Yes: `dotime-queue schedule add` with `--every 1h` or `--cron "0 2 * * *"`, then `dotime-queue schedule install`; see
[Scheduled jobs](../queue/README.md#scheduled-jobs).
</details>

<details>
<summary><strong>How many jobs run at once?</strong></summary>

Two on a computer with 2 to 5 cores, and one where the CPU budget is under 2 CPUs; on a larger one up to half the
cores while the CPU has room, and the number in your settings when you set one; see
[Extra slots](../queue/README.md#extra-slots).
</details>

<details>
<summary><strong>Does it work with my coding agent?</strong></summary>

Yes, with any agent that can run a shell command. There is no plugin; the agent only needs the instruction in
[Install](../README.md#install).
</details>

<details>
<summary><strong>Does it watch everything on my computer?</strong></summary>

No. Only commands started with `dotime-queue run` are queued, held back or limited. Two optional extras look wider,
and only if you schedule them: the reaper (idle dev servers) and the scheduled-job report (your own scheduled jobs).
</details>

<details>
<summary><strong>Does it change my code or my files?</strong></summary>

Not your code. In your repository it reads: read-only git commands, and files to tell whether a check's code changed.
Its own state (slots, journal, settings) lives in `~/.dotime`. It writes in your repository only when you ask:
`setup --write` adds the queue instruction to the project's agent files (without `--write` it only shows the change),
and `run --isolate` adds a worktree and a branch, where only `integrate` moves your branch, by a fast-forward after the
check passed. The commands you run through the queue do what they always do.
</details>

<details>
<summary><strong>What does the reaper stop?</strong></summary>

When you schedule it, it stops dev servers of your user account that sit idle anywhere on the computer, including ones
started outside the queue. A trial run with `--dry` lists the servers it would stop and stops none, and a keep pattern
protects the servers you want left alone. See [the reaper](../queue/README.md#reaper).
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
[manual](../queue/README.md#what-differs-on-linux) lists the differences. Windows: not yet.
</details>

<details>
<summary><strong>What does the AGPL license mean for me?</strong></summary>

Using the queue on your own computer does not put your projects under this license. Its conditions apply when you pass
this code on, changed or not, and when you let others use a changed version of it over a network.
</details>
