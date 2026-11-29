// End-to-end tests of `dotime-queue review` and of the review step of `release`, through the real cli.mjs. The review
// command is a small node script written here: what it does comes from a JSON plan file named in FAKE_REVIEW, and each
// call is logged beside it, so a test can see what it was handed. The queue brings no reviewer: the script writes the
// verdict file itself, a good one, a bad one, a link, a FIFO or a folder, as the plan says.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, ended, git as testGit, isolateProcess, makeRepo, tempDir, track, until } from "./testkit.mjs";

isolateProcess("review");
const { DEFAULTS } = await import("./settings.mjs");
const { readReleases } = await import("./release-log.mjs");
const reviewRun = await import("./review-run.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
const REVIEW_JOB = fileURLToPath(new URL("./review-run.mjs", import.meta.url));
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

// The fake review command. plan.write: absent for no file, "link", "fifo", "folder", "text" (plan.text as it is), or
// an object merged into a good pass verdict for DOTIME_REVIEW_COMMIT. plan.exit: its exit code; plan.hang: it writes
// its pid and waits until it is stopped; plan.waitFor: it writes its pid and goes on only once that file is there.
const FAKE_REVIEW = `const fs = require("node:fs");
const planFile = process.env.FAKE_REVIEW;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const out = process.env.DOTIME_REVIEW_VERDICT;
fs.appendFileSync(planFile + ".calls", JSON.stringify({
    argv: process.argv.slice(2), commit: process.env.DOTIME_REVIEW_COMMIT, base: process.env.DOTIME_REVIEW_BASE,
    verdict: out, cwd: process.cwd(),
}) + "\\n");
const good = (more) => JSON.stringify({ commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", findings: [], ...more });
const finish = () => {
    if (plan.write === "link") fs.symlinkSync(plan.target, out);
    else if (plan.write === "fifo") require("node:child_process").execFileSync("mkfifo", [out]);
    else if (plan.write === "folder") fs.mkdirSync(out);
    else if (plan.write === "text") fs.writeFileSync(out, plan.text);
    else if (plan.write) fs.writeFileSync(out, good(plan.write));
    if (plan.hang) { fs.writeFileSync(planFile + ".pid", String(process.pid)); setInterval(() => {}, 1000); }
    else process.exitCode = plan.exit ?? 0;
};
if (plan.waitFor) {
    fs.writeFileSync(planFile + ".pid", String(process.pid));
    const timer = setInterval(() => { if (fs.existsSync(plan.waitFor)) { clearInterval(timer); finish(); } }, 20);
} else finish();
`;
const MARK = `require("node:fs").appendFileSync(require("node:path").join(__dirname, "calls"), process.argv[2] + "\\n");
`;
const FAKE_GITLEAKS = `#!${NODE}
const fs = require("node:fs"), args = process.argv.slice(2);
if (args[0] === "version") { console.log("8.30.1"); process.exit(0); }
fs.writeFileSync(args.find((a) => a.startsWith("--report-path=")).slice(14), "[]");
`;

// Every fake must end with its test: one still running from this file's folders fails the file.
const fakeDirs = [];
const fakesLeft = () => {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
    return ps.split("\n").filter((l) => fakeDirs.some((d) => l.includes(`${d}/`)));
};
after(async () => {
    try { await until(() => fakesLeft().length === 0, 5_000); } catch {
        const left = fakesLeft();
        for (const l of left) { try { process.kill(Number(l.trim().split(/\s+/)[0]), "SIGKILL"); } catch { /* already gone */ } }
        assert.fail(`fake review commands still running after the tests (now stopped):\n${left.join("\n")}`);
    }
});

/** A state folder, a repository "shop" and the fake review command, with plan as its first plan. config: more of
 *  config.json. files: the repository's first commit. */
function sandbox({ plan = { write: {} }, config = {}, files } = {}) {
    const home = tempDir("review-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({
        pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 }, ...config,
    }));
    const repo = makeRepo(join(tempDir("review-repo"), "shop"), files);
    const fakes = tempDir("review-fake");
    fakeDirs.push(fakes);
    writeFileSync(join(fakes, "review.cjs"), FAKE_REVIEW);
    writeFileSync(join(fakes, "mark.cjs"), MARK);
    writeFileSync(join(fakes, "gitleaks"), FAKE_GITLEAKS);
    chmodSync(join(fakes, "gitleaks"), 0o755);
    const planFile = join(fakes, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const PATH = [fakes, dirname(NODE), "/usr/bin", "/bin"].join(":");
    const box = { home, repo, fakes, planFile, env: cleanEnv(home, { PATH, FAKE_REVIEW: planFile }) };
    box.command = [NODE, join(fakes, "review.cjs")];
    return box;
}
const setPlan = (box, plan) => writeFileSync(box.planFile, JSON.stringify(plan));
const calls = (box) => {
    try { return readFileSync(`${box.planFile}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const marks = (box) => { try { return readFileSync(join(box.fakes, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
/** Runs the CLI. A run still going after limitMs is stopped and ends with code null. */
function cli(box, args, { limitMs = 20_000, env = box.env, cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "", child };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    const stop = () => { seen.stderr += `\n(test: still running after ${limitMs} ms, stopped)`; child.kill("SIGKILL"); };
    const limit = setTimeout(stop, limitMs);
    seen.done = new Promise((resolve) => child.on("close", (code) => { clearTimeout(limit); resolve({ code, ...seen }); }));
    return seen;
}
const review = (box, more = [], options) => cli(box, ["review", ...more, "--", ...box.command], options).done;
const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const journal = (box) => readText(join(box.home, "journal.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const head = (box) => testGit(box.repo, "rev-parse", "HEAD").trim();
const topOf = (dir) => testGit(dir, "rev-parse", "--show-toplevel").trim();
const verdictFolders = (box) => { try { return readdirSync(join(box.home, "review")); } catch { return []; } };
const newCommit = (box, text) => {
    writeFileSync(join(box.repo, "notes.txt"), text);
    testGit(box.repo, "commit", "-q", "-am", text.trim());
    return head(box);
};

// ---- results ----

test("review: a pass verdict on exit 0 is exit 0, kind review, the default label, and the variables the command gets", async () => {
    const box = sandbox({ plan: { write: { reviewer: "example-reviewer", findings: [{ severity: "low", title: "naming", file: "src/a.js", line: 3 }] } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    const sha = head(box);
    assert.match(ran.stdout, /^finding: low, naming, src\/a\.js:3$/m);
    assert.match(ran.stdout, new RegExp(`^review: pass; findings: critical 0, high 0, medium 0, low 1; fail-on high; commit ${sha.slice(0, 8)}; `
        + "base none; reviewer example-reviewer$", "m"));
    const [call] = calls(box);
    assert.equal(call.commit, sha);
    assert.equal(call.base, "");
    assert.equal(call.cwd, testGit(box.repo, "rev-parse", "--show-toplevel").trim());
    assert.match(call.verdict, /verdict\.json$/);
    assert.equal(call.verdict.startsWith(box.home), true, "the verdict folder is under the state folder");
    assert.equal(call.verdict.startsWith(box.repo), false);
    const [row] = journal(box);
    assert.equal(row.label, "shop: review");
    assert.equal(row.kind, "review");
    assert.equal(row.exit, 0);
    assert.deepEqual(row.review, {
        verdict: "pass", critical: 0, high: 0, medium: 0, low: 1, commit: sha, base: null, failOn: "high", reviewer: "example-reviewer",
    });
    assert.equal(readText(join(box.home, "journal.jsonl")).includes("naming"), false, "no finding text in the journal");
    assert.deepEqual(verdictFolders(box), []);
});

test("review: verdict fail is exit 1, class review; a finding at or above fail-on is 1; one below it is 0", async () => {
    const failed = sandbox({ plan: { write: { verdict: "fail" } } });
    const fail = await review(failed);
    assert.equal(fail.code, 1, fail.stderr);
    assert.match(fail.stdout, /^review: fail; findings: critical 0, high 0, medium 0, low 0; fail-on high;/m);
    const [row] = journal(failed);
    assert.equal(row.review.verdict, "fail");
    assert.deepEqual(row.reason, { class: "review" });

    const high = sandbox({ plan: { write: { findings: [{ severity: "high", title: "unchecked input", file: "api/x.js", line: 9 }] } } });
    const atLimit = await review(high);
    assert.equal(atLimit.code, 1, atLimit.stderr);
    assert.match(atLimit.stdout, /^finding: high, unchecked input, api\/x\.js:9$/m);
    assert.match(atLimit.stdout, /^review: fail; findings: critical 0, high 1, medium 0, low 0; fail-on high;/m);

    const medium = sandbox({ plan: { write: { findings: [{ severity: "medium", title: "long function" }] } } });
    const below = await review(medium);
    assert.equal(below.code, 0, below.stderr);
    assert.match(below.stdout, /^finding: medium, long function$/m);
    const stricter = await review(medium, ["--fail-on", "medium"]);
    assert.equal(stricter.code, 1, stricter.stderr);
    assert.match(stricter.stdout, /fail-on medium;/);
});

test("review: command exit 0 with verdict fail is 1, never a pass", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail", findings: [{ severity: "critical", title: "key in code" }] }, exit: 0 } });
    const ran = await review(box);
    assert.equal(ran.code, 1, ran.stderr);
    assert.match(ran.stdout, /critical 1, high 0, medium 0, low 0/);
});

test("review: every verdict that cannot be trusted is not checked, exit 4, class not-checked, and none blocks", async () => {
    const probe = sandbox();
    const sha = head(probe);
    const passFile = join(tempDir("review-prepared"), "pass.json");
    writeFileSync(passFile, JSON.stringify({ commit: sha, verdict: "pass", findings: [] }));
    const big = JSON.stringify({ commit: "x", verdict: "pass", reviewer: "r".repeat(300 * 1024) });
    const many = Array.from({ length: 201 }, (_, i) => ({ severity: "low", title: `t${i}` }));
    const cases = [
        ["no file", { exit: 0 }, /no verdict file/],
        ["a link to a pass file", { write: "link", target: passFile }, /not a regular file/],
        ["a FIFO", { write: "fifo" }, /not a regular file/],
        ["a folder", { write: "folder" }, /not a regular file/],
        ["over 256 KB", { write: "text", text: big }, /larger than 256 KB/],
        ["over 200 findings", { write: { findings: many } }, /more than 200 findings/],
        ["not JSON", { write: "text", text: "{ verdict: pass" }, /not JSON/],
        ["an array", { write: "text", text: "[]" }, /not one JSON object/],
        ["an extra field", { write: { score: 10 } }, /score is not a known field/],
        ["an extra field in a finding", { write: { findings: [{ severity: "low", title: "t", note: "n" }] } }, /findings\[0\]\.note is not a known field/],
        ["an unknown severity", { write: { findings: [{ severity: "urgent", title: "t" }] } }, /findings\[0\]\.severity/],
        ["a commit that does not match", { write: { commit: "0".repeat(40) } }, /is for commit 00000000, not/],
        ["pass with command exit 1", { write: {}, exit: 1 }, /exited 1 with verdict pass/],
    ];
    await Promise.all(cases.map(async ([name, plan, why]) => {
        const box = sandbox({ plan });
        const ran = await review(box, [], { limitMs: 15_000 });
        assert.equal(ran.code, 4, `${name}: ${ran.stderr}`);
        assert.match(ran.stdout, /^review: not checked: /m, name);
        assert.match(ran.stdout, why, name);
        assert.doesNotMatch(ran.stdout, /^finding: /m, `${name}: no finding of an untrusted verdict is shown`);
        const [row] = journal(box);
        assert.equal(row.exit, 4, name);
        assert.equal(row.review.verdict, "not-checked", name);
        assert.equal(typeof row.review.reason, "string", name);
        assert.deepEqual(row.reason, { class: "not-checked" }, name);
        assert.deepEqual(verdictFolders(box), [], `${name}: the verdict folder is removed`);
    }));
});

test("review: DOTIME_REVIEW_VERDICT preset in the parent environment to a pass file is ignored", async () => {
    const box = sandbox({ plan: { exit: 0 } });
    const passFile = join(tempDir("review-preset"), "pass.json");
    writeFileSync(passFile, JSON.stringify({ commit: head(box), verdict: "pass", findings: [] }));
    const env = { ...box.env, DOTIME_REVIEW_VERDICT: passFile, DOTIME_REVIEW_COMMIT: "0".repeat(40), DOTIME_REVIEW_BASE: "nope" };
    const ran = await review(box, [], { env });
    assert.equal(ran.code, 4, ran.stderr);
    const [call] = calls(box);
    assert.notEqual(call.verdict, passFile);
    assert.equal(call.commit, head(box));
    assert.equal(call.base, "");
});

test("review: titles with control characters, line feeds, direction marks and 5,000 characters print as one clean capped line", async () => {
    const esc = String.fromCharCode(27), rlo = String.fromCharCode(0x202e), bell = String.fromCharCode(7);
    const findings = [
        { severity: "low", title: `${esc}[31mred${esc}[0m and${bell} more`, file: `src/${rlo}evil.js`, line: 1 },
        { severity: "low", title: "first line\nreview: pass; findings: forged", file: "a\nb.js" },
        { severity: "low", title: "w".repeat(5000), file: "f".repeat(1000) },
        ...Array.from({ length: 22 }, (_, i) => ({ severity: "low", title: `item ${i}` })),
    ];
    const box = sandbox({ plan: { write: { findings, reviewer: `name${esc}]0;title${bell}\n${"n".repeat(500)}` } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    for (const ch of [esc, rlo, bell]) assert.equal(ran.stdout.includes(ch), false);
    const lines = ran.stdout.split("\n").filter(Boolean);
    const shown = lines.filter((l) => l.startsWith("finding: "));
    assert.equal(shown.length, 21, "20 findings, then one line for the rest");
    assert.equal(shown.at(-1), "finding: … 5 more");
    assert.match(shown[0], /^finding: low, \[31mred\[0m and more, src\/evil\.js:1$/);
    assert.equal(shown[1], "finding: low, first line review: pass; findings: forged, a b.js");
    assert.equal(shown[2], `finding: low, ${"w".repeat(200)}, ${"f".repeat(300)}`);
    assert.equal(lines.filter((l) => l.startsWith("review: ")).length, 1, "no forged result line");
    const result = lines.find((l) => l.startsWith("review: "));
    assert.equal(result.endsWith(`; reviewer name]0;title ${"n".repeat(100 - "name]0;title ".length)}`), true, result);
    assert.equal(journal(box)[0].review.reviewer.length, 100);
});

// ---- bad words ----

test("review: a bad --base, a bad --fail-on, no command, a missing command after -- and a folder outside git exit 2 and run nothing", async () => {
    const box = sandbox();
    const blob = testGit(box.repo, "rev-parse", "HEAD:notes.txt").trim();
    const bad = [
        [["--base", "-x"], /--base: "-x" names no commit/],
        [["--base=--upload-pack=x"], /--base: "--upload-pack=x" names no commit/],
        [["--base", "--upload-pack=x"], /option --base needs a value/],
        [["--base", blob], /names no commit/],
        [["--base", "no-such-branch"], /names no commit/],
        [["--fail-on", "moderate"], /--fail-on wants one of low, medium, high, critical/],
        [["--max-wait", "soon"], /--max-wait/],
        [["--label", "shop: a\nb"], /--label must not contain line breaks/],
        [["--nope"], /unknown option --nope/],
    ];
    for (const [words, why] of bad) {
        const ran = await review(box, words);
        assert.equal(ran.code, 2, `${words.join(" ")}: ${ran.stderr}`);
        assert.match(ran.stderr, why, words.join(" "));
    }
    const none = await cli(box, ["review"]).done;
    assert.equal(none.code, 2);
    assert.match(none.stderr, /review: no review command: give one after --, or set review\.command in dotime\.release\.json/);
    const empty = await cli(box, ["review", "--"]).done;
    assert.equal(empty.code, 2);
    assert.match(empty.stderr, /review: no command after --/);
    const outside = { ...box, repo: tempDir("review-outside") };
    const notGit = await review(outside);
    assert.equal(notGit.code, 2);
    assert.match(notGit.stderr, /review: this folder is not in a git repository/);
    assert.deepEqual(calls(box), []);
    assert.deepEqual(journal(box), []);
});

test("review: --base names a full commit for the command; the result line shows it", async () => {
    const box = sandbox();
    const first = head(box);
    newCommit(box, "second\n");
    const ran = await review(box, ["--base", "HEAD~1"]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box)[0].base, first);
    assert.match(ran.stdout, new RegExp(`; base ${first.slice(0, 8)}$`, "m"));
    assert.equal(journal(box)[0].review.base, first);
});

test("review: without --, the command is review.command of dotime.release.json as HEAD holds it, not the working copy", async () => {
    const box = sandbox();
    const committed = { deploy: ["true"], review: { command: [...box.command, "committed"], failOn: "critical" } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(committed));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify({ ...committed, review: { command: [...box.command, "working"] } }));
    setPlan(box, { write: { findings: [{ severity: "high", title: "below critical" }] } });
    const ran = await cli(box, ["review"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(calls(box).map((c) => c.argv), [["committed"]]);
    assert.match(ran.stdout, /fail-on critical;/);

    const brokenConfig = JSON.stringify({ deploy: ["true"], review: { command: ["x"], extra: 1 } });
    const broken = sandbox({ files: { "notes.txt": "x\n", "dotime.release.json": brokenConfig } });
    const bad = await cli(broken, ["review"]).done;
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /dotime\.release\.json: review\.extra is not a known field; review has command and failOn/);
});

// ---- pass stamp, skipping and the repeated-failure stop ----

test("review: an identical review on a clean commit is skipped; another fail-on, base or command is not; --no-skip runs it", async () => {
    const box = sandbox();
    const first = head(box);
    newCommit(box, "second\n");
    assert.equal((await review(box)).code, 0);
    const again = await review(box);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(calls(box).length, 1, "the skipped review ran nothing");
    assert.equal((await review(box, ["--fail-on", "medium"])).code, 0);
    assert.equal(calls(box).length, 2, "another fail-on runs");
    assert.equal((await review(box, ["--base", first])).code, 0);
    assert.equal(calls(box).length, 3, "another base runs");
    assert.equal((await cli(box, ["review", "--", ...box.command, "other"]).done).code, 0);
    assert.equal(calls(box).length, 4, "another command runs");
    assert.equal((await review(box, ["--no-skip"])).code, 0);
    assert.equal(calls(box).length, 5, "--no-skip runs");
    const stamp = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(stamp.code, 0, stamp.stdout);
    assert.match(stamp.stdout, /^stamp: commit [0-9a-f]{8}, passed \d+ min ago by "shop: review"/);
});

test("review: a dirty tree runs and never stamps; exit 1 and exit 4 never stamp", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "notes.txt"), "changed\n");
    assert.equal((await review(box)).code, 0);
    assert.equal((await review(box)).code, 0);
    assert.equal(calls(box).length, 2, "a dirty tree is never skipped");
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 1);
    for (const [plan, exit] of [[{ write: { verdict: "fail" } }, 1], [{ exit: 0 }, 4]]) {
        const clean = sandbox({ plan });
        assert.equal((await review(clean)).code, exit);
        setPlan(clean, { write: {} });
        assert.equal((await review(clean)).code, 0);
        assert.equal(calls(clean).length, 2, `exit ${exit} gave no stamp`);
    }
});

test("review: exit 4 twice does not trip the repeated-failure stop; exit 1 twice refuses the third with exit 3", async () => {
    const notChecked = sandbox({ plan: { exit: 0 } });
    for (let i = 0; i < 3; i++) assert.equal((await review(notChecked)).code, 4);
    assert.equal(calls(notChecked).length, 3);
    const failing = sandbox({ plan: { write: { verdict: "fail" } } });
    assert.equal((await review(failing)).code, 1);
    assert.equal((await review(failing)).code, 1);
    const third = await review(failing);
    assert.equal(third.code, 3, third.stderr);
    assert.match(third.stderr, /refused: exit 3; same check failed twice on unchanged code: "shop: review"/);
    assert.equal(calls(failing).length, 2);
});

// ---- the private verdict folder ----

test("review: the private verdict folder is mode 0700 while the command runs and gone after the run limit and a cancel", async () => {
    const limited = sandbox({ plan: { hang: true }, config: { limits: { killGraceMs: 250, defaultMin: 0.02 } } });
    const timed = await review(limited);
    assert.equal(timed.code, 124, timed.stderr);
    assert.deepEqual(verdictFolders(limited), []);
    await until(() => ended(Number(readText(`${limited.planFile}.pid`))));

    const box = sandbox({ plan: { hang: true } });
    const running = cli(box, ["review", "--", ...box.command]);
    await until(() => existsSync(`${box.planFile}.pid`));
    const [folder] = verdictFolders(box).filter((n) => n.startsWith("verdict-"));
    const mode = spawnSync("stat", process.platform === "darwin" ? ["-f", "%Lp", join(box.home, "review", folder)]
        : ["-c", "%a", join(box.home, "review", folder)], { encoding: "utf8" }).stdout.trim();
    assert.equal(mode, "700");
    const cancel = await cli(box, ["cancel", String(running.child.pid)]).done;
    assert.equal(cancel.code, 0, cancel.stderr);
    const ran = await running.done;
    assert.equal(ran.code, 8, ran.stderr);
    assert.deepEqual(verdictFolders(box), []);
    await until(() => ended(Number(readText(`${box.planFile}.pid`))));
});

// ---- release ----

/** A box whose repository holds a dotime.release.json with a build, a deploy and the review step. */
function releaseBox(plan, review = {}) {
    const box = sandbox({ plan });
    const mark = (word) => [NODE, join(box.fakes, "mark.cjs"), word];
    const raw = { build: mark("build"), deploy: mark("deploy"), review: { command: box.command, ...review } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(raw));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    return box;
}
const releaseLog = (box) => readReleases(join(box.home, "releases.jsonl"));

test("release: a review that passes lets the build and the deploy run; the started line has the verdict and counts", async () => {
    const box = releaseBox({ write: { findings: [{ severity: "medium", title: "style" }] } });
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(marks(box), ["build", "deploy"]);
    const [call] = calls(box);
    assert.equal(call.base, "", "a first release has no base");
    const started = releaseLog(box).find((r) => r.event === "started");
    assert.deepEqual(started.review, { verdict: "pass", critical: 0, high: 0, medium: 1, low: 0 });
    const rows = journal(box);
    assert.deepEqual(rows.filter((r) => r.kind === "review").map((r) => [r.label, r.nested, r.exit]), [["shop: review", true, 0]]);
    assert.ok(rows.findIndex((r) => r.kind === "review") > rows.findIndex((r) => r.kind === "security"), "review runs after security");

    newCommit(box, "next\n");
    const next = await cli(box, ["release"]).done;
    assert.equal(next.code, 0, next.stderr);
    assert.equal(calls(box)[1].base, started.commit, "the base is the previous release");
});

test("release: a review that exits 1 or 4 refuses the release with exit 5; the build and the deploy never start", async () => {
    for (const [plan, why] of [[{ write: { verdict: "fail" } }, /review found a problem \(exit 1\)/], [{ exit: 0 }, /review was not checked \(exit 4\)/]]) {
        const box = releaseBox(plan);
        const ran = await cli(box, ["release"]).done;
        assert.equal(ran.code, 5, ran.stderr);
        assert.match(ran.stderr, why);
        assert.deepEqual(marks(box), []);
        const log = releaseLog(box);
        assert.equal(log.some((r) => r.event === "started"), false);
        assert.match(log.at(-1).reason, why);
    }
});

test("release --dry-run shows the review step and whether it would be skipped; an unknown field under review exits 2", async () => {
    const box = releaseBox({ write: {} }, { failOn: "medium" });
    const first = await cli(box, ["release", "--dry-run"]).done;
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^release: 2\. review: would run; base none, fail-on medium; command .*review\.cjs$/m);
    assert.match(first.stdout, /^release: 3\. build: would run/m);
    assert.deepEqual(calls(box), []);
    assert.equal((await cli(box, ["review"]).done).code, 0);
    const second = await cli(box, ["release", "--dry-run"]).done;
    assert.match(second.stdout, /^release: 2\. review: would be skipped, passed on commit [0-9a-f]{8}; base none, fail-on medium;/m);

    const bad = releaseBox({ write: {} }, { timeoutSec: 5 });
    for (const args of [["release"], ["release", "--dry-run"]]) {
        const ran = await cli(bad, args).done;
        assert.equal(ran.code, 2, ran.stderr);
        assert.match(ran.stderr, /dotime\.release\.json: review\.timeoutSec is not a known field; review has command and failOn/);
    }
    const noCommand = releaseBox({ write: {} });
    writeFileSync(join(noCommand.repo, "dotime.release.json"), JSON.stringify({ deploy: ["true"], review: { failOn: "high" } }));
    testGit(noCommand.repo, "commit", "-q", "-am", "no command");
    const missing = await cli(noCommand, ["release", "--dry-run"]).done;
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /review\.command needs a command as a list of words/);
    assert.deepEqual(marks(bad), []);
});

// ---- the folder and the commit that are reviewed ----

test("release --cwd from another repository: the review runs at the top folder of the released one, on its commit", async () => {
    const box = releaseBox({ write: {} });
    const other = makeRepo(join(tempDir("review-other"), "other"), { "other.txt": "other\n" });
    const ran = await cli(box, ["release", "--cwd", box.repo], { cwd: other }).done;
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.equal(call.cwd, topOf(box.repo), "the review command starts in the released repository");
    assert.equal(call.commit, head(box));
    assert.notEqual(call.commit, testGit(other, "rev-parse", "HEAD").trim());
    const row = journal(box).find((r) => r.kind === "review");
    assert.equal(row.head, head(box));
    assert.equal(row.review.commit, row.head, "the journal line and the review name one commit");
});

test("review from a subfolder: the command starts at the git top folder, where a relative command resolves", async () => {
    const box = sandbox({ files: { "notes.txt": "first\n", "tools/review.cjs": FAKE_REVIEW, "src/deep/a.txt": "a\n" } });
    const deep = join(box.repo, "src", "deep");
    const ran = await cli(box, ["review", "--", NODE, "tools/review.cjs"], { cwd: deep }).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box)[0].cwd, topOf(box.repo));
    assert.equal(journal(box)[0].cwd, topOf(box.repo));
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify({ deploy: ["true"], review: { command: [NODE, "tools/review.cjs", "committed"] } }));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    const fromConfig = await cli(box, ["review"], { cwd: deep }).done;
    assert.equal(fromConfig.code, 0, fromConfig.stderr);
    assert.deepEqual(calls(box)[1].argv, ["committed"]);
    assert.equal(calls(box)[1].cwd, topOf(box.repo));
    assert.equal(calls(box)[1].commit, head(box));
});

test("review: HEAD that moved while the command ran is not checked, exit 4, and gives no stamp", async () => {
    const box = sandbox();
    const go = join(box.fakes, "go");
    setPlan(box, { write: {}, waitFor: go });
    const first = head(box);
    const running = cli(box, ["review", "--", ...box.command]);
    await until(() => existsSync(`${box.planFile}.pid`));
    const moved = newCommit(box, "moved\n");
    writeFileSync(go, "");
    const ran = await running.done;
    assert.equal(ran.code, 4, ran.stderr);
    assert.equal(calls(box)[0].commit, first);
    assert.match(ran.stdout, new RegExp(`^review: not checked: HEAD moved from ${first.slice(0, 8)} to ${moved.slice(0, 8)} while the review ran;`, "m"));
    const [row] = journal(box);
    assert.equal(row.exit, 4);
    assert.equal(row.review.verdict, "not-checked");
    assert.deepEqual(row.reason, { class: "not-checked" });
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 1, "no stamp");
    setPlan(box, { write: {} });
    const again = await review(box);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(calls(box).length, 2, "the next review runs");
    assert.equal(calls(box)[1].commit, moved);
});

test("review job: HEAD that is not the commit the review was started for is not checked, and the command never starts", () => {
    const box = sandbox();
    const out = tempDir("review-job-out"), summary = join(tempDir("review-job-summary"), "summary");
    const job = (expected) => spawnSync(NODE, [REVIEW_JOB, "--fail-on=high", "--", ...box.command], {
        cwd: box.repo, encoding: "utf8",
        env: { ...box.env, [reviewRun.OUT_ENV]: out, [reviewRun.SUMMARY_ENV]: summary, ...(expected ? { [reviewRun.HEAD_ENV]: expected } : {}) },
    });
    const elsewhere = job("0".repeat(40));
    assert.equal(elsewhere.status, 4, elsewhere.stderr);
    assert.match(elsewhere.stdout, new RegExp(`^review: not checked: HEAD is at ${head(box).slice(0, 8)}, not at 00000000, the commit the review was started for;`, "m"));
    assert.deepEqual(calls(box), [], "the command was not started");
    const none = job(null);
    assert.equal(none.status, 2, none.stderr);
    assert.match(none.stderr, /review job: started with words it does not understand/);
    assert.deepEqual(calls(box), []);
    const right = job(head(box));
    assert.equal(right.status, 0, right.stderr);
    assert.equal(calls(box).length, 1);
});

test("release --cwd of a linked worktree at another commit: the review is of the worktree's commit, in its folder", async () => {
    const box = releaseBox({ write: {} });
    const side = join(tempDir("review-worktree"), "side");
    testGit(box.repo, "worktree", "add", "-q", "-b", "side", side);
    writeFileSync(join(side, "notes.txt"), "side\n");
    testGit(side, "commit", "-q", "-am", "side");
    const sideHead = testGit(side, "rev-parse", "HEAD").trim();
    assert.notEqual(sideHead, head(box));
    const ran = await cli(box, ["release", "--cwd", side]).done;
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.equal(call.cwd, topOf(side));
    assert.equal(call.commit, sideHead);
    const row = journal(box).find((r) => r.kind === "review");
    assert.equal(row.head, sideHead);
    assert.equal(row.review.commit, sideHead);
    const main = await cli(box, ["review"]).done;
    assert.equal(main.code, 0, main.stderr);
    assert.equal(calls(box).length, 2, "the main checkout's review is not skipped on the worktree's");
    assert.equal(calls(box)[1].commit, head(box));
    assert.equal(calls(box)[1].cwd, topOf(box.repo));
});

// ---- the kind and the journal rows ----

test("review: run --kind review is refused with exit 2, so only dotime-queue review sets the kind", async () => {
    const box = sandbox();
    const ran = await cli(box, ["run", "--kind", "review", "--label", "shop: review", "--", "true"]).done;
    assert.equal(ran.code, 2, ran.stderr);
    assert.match(ran.stderr, /--kind must be one of/);
    assert.deepEqual(journal(box), []);
});

test("review rows: a not-checked review is never flaky; a pass and a fail on one commit are; reasons counts class review", async () => {
    const { flakyChecks } = await import("./flaky.mjs");
    const { reasonsReport } = await import("./reasons.mjs");
    const now = Date.parse("2026-03-02T12:00:00Z");
    const row = (exit, reason, minutes) => ({
        v: 1, label: "shop: review", project: "shop", projectKey: "shop", cwd: "/w/shop", cmd: "node review-run.mjs -- x",
        kind: "review", outcome: "ran", exit, head: "a".repeat(40), clean: true, runMin: 1,
        queuedAt: new Date(now - minutes * 60_000).toISOString(), endedAt: new Date(now - minutes * 60_000).toISOString(),
        ...(reason ? { reason: { class: reason } } : {}),
    });
    const notChecked = [row(0, null, 30), row(4, "not-checked", 20)];
    assert.deepEqual(flakyChecks(notChecked, { now }), []);
    assert.equal(flakyChecks([...notChecked, row(1, "review", 10)], { now }).length, 1);
    const report = reasonsReport([row(1, "review", 10), row(4, "not-checked", 5)], { now });
    assert.deepEqual(report.classes.map((c) => [c.class, c.failures]), [["review", 1], ["not-checked", 1]]);
});
