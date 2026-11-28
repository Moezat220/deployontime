# Contributing to DeployOnTime

Thank you for helping. Every kind of help counts, and most of it needs no paperwork at all.

## No agreement needed

- **Bug reports and ideas**: open an issue. A small command that shows the problem is the most useful thing you can
  send, even without a fix.
- **Add-ons**: a tool that uses the queue through its command line (`dotime-queue … --json` where a command offers it)
  or its MCP tools lives in your own repository, under the license you choose. Open an issue to have it listed.

## Pull requests

1. Read [AGENTS.md](AGENTS.md): it is short and holds the rules every change follows (zero dependencies, a test that
   fails before the change and passes after it, plain-English messages).
2. Run one test file directly with `node --test queue/<file>.test.mjs`, and the whole suite with `npm test`.
3. Open the pull request and tick the box for the [Contributor License Agreement](CLA.md). You do this once; it
   covers your later pull requests too.

What to expect:

- A first reply within two days.
- A review that says what to change, or a merge. Every merged change names you in the [changelog](CHANGELOG.md).

## Why there is an agreement

[CLA.md](CLA.md) is a license, not a transfer: you keep your copyright. It lets the maintainer also offer
DeployOnTime under a commercial license, which pays for its development, and it promises that your merged work stays
open in this repository under the AGPL.

## Security problems

Please do not open an issue: see [SECURITY.md](SECURITY.md).
