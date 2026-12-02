# How this was built

This page says who made DeployOnTime, how each change was checked, and where a reader can check each claim.

## Who built it

One developer built this repository by directing several coding agents that worked in parallel.
The author set the architecture, the standards and the checks; the agents wrote the changes.
The tool comes from the author's own problem: several coding agents ran their checks on one computer, failed each
other's test suites, and an agent then spent rounds fixing code that was never broken.
The machine queue lets several agents share one computer without overloading it.

## What a change has to pass at version 0.7.0

- It comes with tests: a change of behaviour has a test that fails before it and passes after
  ([AGENTS.md](../AGENTS.md)).
- The whole suite runs on macOS and on Linux, each on Node 22, 24 and 26, for every pull request and every push to
  main ([test.yml](../.github/workflows/test.yml)).
- The package has no dependencies, is plain JavaScript and has no build step ([package.json](../package.json),
  [AGENTS.md](../AGENTS.md)).
- From version 0.4.0 on, a workflow stages each release on npm, and npm adds a provenance statement that ties the
  published files to this repository, that workflow and that commit ([publish.yml](../.github/workflows/publish.yml),
  [CHANGELOG.md](../CHANGELOG.md) at 0.4.0).
- From 0.4.0 on, a staged version goes live only when a maintainer approves it, with two-factor authentication
  ([publish.yml](../.github/workflows/publish.yml)).
- The rules an agent follows in this repository are in [AGENTS.md](../AGENTS.md).

## The numbers at version 0.7.0

| What | Number | Where to check |
| --- | --- | --- |
| Commits at the 0.7.0 tag | 332 | `git rev-list --count v0.7.0` |
| Test files | 62 | `git ls-tree -r --name-only v0.7.0 \| grep -c '\.test\.mjs$'` |
| Tests | 1354 | the `tests` line that `npm test` (`node --test`) prints at the tag |
| Published versions | 11 | the 12 version sections of [CHANGELOG.md](../CHANGELOG.md) up to 0.7.0, less 0.3.1, "tagged, not published" |
| Merged pull requests | 84, counted on GitHub by the maintainer when this page was written | [pull requests](https://github.com/Moezat220/deployontime/pulls?q=is%3Apr+is%3Amerged) |
| Lines in `.mjs` files that are not `*.test.mjs` | 14765 | `git grep -h -c '' v0.7.0 -- '*.mjs' ':!*.test.mjs' \| awk '{s+=$1} END {print s}'` |
| Lines in `*.test.mjs` files | 22207 | `git grep -h -c '' v0.7.0 -- '*.test.mjs' \| awk '{s+=$1} END {print s}'` |

## What this page does not claim

The first commits reached main before the first pull request, so not every change went through a pull request.
The checks above did not all exist from the start: the test workflow came with the third commit and its
Linux jobs with the 108th (`git rev-list --count` of the two oldest commits that `git log -- .github/workflows/test.yml`
lists).
The 5 versions published before 0.4.0 (0.1.0, 0.1.1, 0.2.0, 0.3.0, 0.3.2) were not staged by a workflow and had no
approval step.
Reviews of the changes ran outside GitHub, so a pull request page shows the checks and the commits, not review comments.
The numbers are for 0.7.0 and will be out of date after it.

## Where to read more

- [README.md](../README.md): what the queue does and how to install it.
- [AGENTS.md](../AGENTS.md): the rules for coding agents in this repository.
- [CHANGELOG.md](../CHANGELOG.md): what changed in each version.
