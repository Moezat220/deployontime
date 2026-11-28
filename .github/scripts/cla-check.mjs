// The check behind the "CLA" workflow: a pull request from anyone but the repository's owner (or a bot) passes only
// when its description has the agreement box ticked. It reads the event file GitHub writes; it never runs code from
// the pull request and needs no token.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const BOX = /^[ \t]*[-*][ \t]*\[[xX]\][ \t]*I have read \[CLA\.md\]\([^)\s]*\) and agree to it/m;

/** → { ok, reason } for one pull request: its author's login, the repository owner's login, and its description. */
export function claVerdict({ author, owner, body }) {
    if (typeof author !== "string" || !author) return { ok: false, reason: "the pull request has no author" };
    if (author === owner) return { ok: true, reason: `${author} is the repository owner` };
    if (author.endsWith("[bot]")) return { ok: true, reason: `${author} is a bot` };
    if (BOX.test(typeof body === "string" ? body : "")) return { ok: true, reason: `${author} agreed to CLA.md` };
    return {
        ok: false,
        reason: `${author}: tick the box "I have read CLA.md and agree to it" in the pull request description `
            + "(the template adds it), then this check runs again",
    };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const pr = event.pull_request ?? {};
    const verdict = claVerdict({ author: pr.user?.login, owner: event.repository?.owner?.login, body: pr.body });
    console.log(`CLA: ${verdict.reason}`);
    process.exit(verdict.ok ? 0 : 1);
}
