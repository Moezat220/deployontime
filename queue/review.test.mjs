// End-to-end tests of `dotime-queue review` and of the review step of `release`, through the real cli.mjs. The review
// command is a small node script written here: what it does comes from a JSON plan file named in FAKE_REVIEW, and each
// call is logged beside it, so a test can see what it was handed. The queue brings no reviewer: the script writes the
// verdict file itself, a good one, a bad one, a link, a FIFO or a folder, as the plan says.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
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
// "@COMMIT@" in plan.text stands for DOTIME_REVIEW_COMMIT. plan.plant: a summary it writes, read-only, into every
// summary folder it finds beside the verdict folder, whose names it logs; plan.lockDir: it leaves a folder that
// cannot be removed in the verdict folder; plan.killParent: the signal it sends to the review job that started it.
const FAKE_REVIEW = `const fs = require("node:fs"), path = require("node:path");
const planFile = process.env.FAKE_REVIEW;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const out = process.env.DOTIME_REVIEW_VERDICT;
fs.appendFileSync(planFile + ".calls", JSON.stringify({
    argv: process.argv.slice(2), commit: process.env.DOTIME_REVIEW_COMMIT, base: process.env.DOTIME_REVIEW_BASE,
    verdict: out, cwd: process.cwd(),
    ...(plan.plant ? { beside: fs.readdirSync(path.dirname(path.dirname(out))) } : {}),
}) + "\\n");
const commit = process.env.DOTIME_REVIEW_COMMIT;
const good = (more) => JSON.stringify({ commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", findings: [], ...more });
const finish = () => {
    if (plan.write === "link") fs.symlinkSync(plan.target, out);
    else if (plan.write === "fifo") require("node:child_process").execFileSync("mkfifo", [out]);
    else if (plan.write === "folder") fs.mkdirSync(out);
    else if (plan.write === "text") fs.writeFileSync(out, plan.text.replaceAll("@COMMIT@", commit));
    else if (plan.write) fs.writeFileSync(out, good(plan.write));
    if (plan.plant) {
        const parent = path.dirname(path.dirname(out));
        for (const name of fs.readdirSync(parent).filter((n) => n.startsWith("summary-"))) {
            fs.writeFileSync(path.join(parent, name, "summary.json"), JSON.stringify(plan.plant).replaceAll("@COMMIT@", commit), { mode: 0o400 });
        }
    }
    if (plan.lockDir) {
        const locked = path.join(path.dirname(out), "locked");
        fs.mkdirSync(locked);
        fs.writeFileSync(path.join(locked, "kept.txt"), "kept");
        fs.chmodSync(locked, 0);
    }
    if (plan.killParent) process.kill(process.ppid, plan.killParent);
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
/** A pass verdict as text that is `bytes` long once "@COMMIT@" stands for a full SHA-1 commit: JSON may end in spaces. */
const sized = (bytes) => {
    const text = '{"commit":"@COMMIT@","verdict":"pass"}';
    return text + " ".repeat(bytes - (text.length - "@COMMIT@".length + 40));
};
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
    assert.deepEqual(verdictFolders(failed), [], "the private folders are gone after a failing review");

    const high = sandbox({ plan: { write: { findings: [{ severity: "high", title: "unchecked input", file: "api/x.js", line: 9 }] } } });
    const atLimit = await review(high);
    assert.equal(atLimit.code, 1, atLimit.stderr);
    assert.match(atLimit.stdout, /^finding: high, unchecked input, api\/x\.js:9$/m);
    assert.match(atLimit.stdout, /^review: fail; findings: critical 0, high 1, medium 0, low 0; fail-on high;/m);
    // The row says fail with its exit 1; the command's own word pass is kept as commandVerdict.
    const [highRow] = journal(high);
    assert.deepEqual([highRow.exit, highRow.review.verdict, highRow.review.commandVerdict], [1, "fail", "pass"]);
    assert.equal(row.review.commandVerdict, undefined, "a verdict fail on exit 1 needs no other word");

    const medium = sandbox({ plan: { write: { findings: [{ severity: "medium", title: "long function" }] } } });
    const below = await review(medium);
    assert.equal(below.code, 0, below.stderr);
    assert.match(below.stdout, /^finding: medium, long function$/m);
    const stricter = await review(medium, ["--fail-on", "medium"]);
    assert.equal(stricter.code, 1, stricter.stderr);
    assert.match(stricter.stdout, /fail-on medium;/);

    const critical = sandbox({ plan: { write: { findings: [{ severity: "critical", title: "open door" }, { severity: "low", title: "naming" }] } } });
    const above = await review(critical);
    assert.equal(above.code, 1, above.stderr);
    assert.match(above.stdout, /^review: fail; findings: critical 1, high 0, medium 0, low 1; fail-on high;/m);
    const aboveLow = await review(critical, ["--fail-on", "low"]);
    assert.equal(aboveLow.code, 1, aboveLow.stderr);
    const atTop = sandbox({ plan: { write: { findings: [{ severity: "high", title: "unchecked input" }] } } });
    assert.equal((await review(atTop, ["--fail-on", "critical"])).code, 0, "a finding below fail-on critical passes");
});

test("review: command exit 0 with verdict fail is 1, never a pass", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail", findings: [{ severity: "critical", title: "key in code" }] }, exit: 0 } });
    const ran = await review(box);
    assert.equal(ran.code, 1, ran.stderr);
    assert.match(ran.stdout, /critical 1, high 0, medium 0, low 0/);
    assert.deepEqual(verdictFolders(box), [], "the private folders are gone after a failing review");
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
        ["one byte over 256 KB", { write: "text", text: sized(256 * 1024 + 1) }, /larger than 256 KB/],
        ["over 200 findings", { write: { findings: many } }, /more than 200 findings/],
        ["a field given twice", { write: "text", text: '{"commit":"@COMMIT@","verdict":"fail","verdict":"pass"}' }, /verdict is given twice/],
        ["a field given twice, once escaped", {
            write: "text", text: '{"commit":"@COMMIT@","verdict":"fail","\\u0076erdict":"pass"}',
        }, /verdict is given twice/],
        ["a field of a finding given twice", {
            write: "text", text: '{"commit":"@COMMIT@","verdict":"pass","findings":[{"severity":"critical","title":"t","severity":"low"}]}',
        }, /severity is given twice/],
        ["findings that are null", { write: { findings: null } }, /findings are not a list/],
        ["not JSON", { write: "text", text: "{ verdict: pass" }, /not JSON/],
        ["an array", { write: "text", text: "[]" }, /not one JSON object/],
        ["an extra field", { write: { score: 10 } }, /score is not a known field/],
        ["an extra field in a finding", { write: { findings: [{ severity: "low", title: "t", note: "n" }] } }, /findings\[0\]\.note is not a known field/],
        ["an unknown severity", { write: { findings: [{ severity: "urgent", title: "t" }] } }, /findings\[0\]\.severity/],
        ["a commit that does not match", { write: { commit: "0".repeat(40) } }, /is for commit 00000000, not/],
        ["pass with command exit 1", { write: {}, exit: 1 }, /exited 1 with verdict pass/],
    ];
    const check = async ([name, plan, why]) => {
        const box = sandbox({ plan });
        const ran = await review(box);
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
    };
    // A few at a time: each review is four processes, and all of them at once could outlast the limit of a run.
    for (let i = 0; i < cases.length; i += 6) await Promise.all(cases.slice(i, i + 6).map(check));
});

test("review: exactly 200 findings and a verdict file of exactly 256 KB are read", async () => {
    const findings = Array.from({ length: 200 }, (_, i) => ({ severity: "low", title: `t${i}` }));
    const full = sandbox({ plan: { write: { findings } } });
    const most = await review(full);
    assert.equal(most.code, 0, most.stderr);
    assert.match(most.stdout, /^finding: … 180 more$/m);
    assert.match(most.stdout, /^review: pass; findings: critical 0, high 0, medium 0, low 200;/m);
    const text = sized(256 * 1024);
    assert.equal(Buffer.byteLength(text.replaceAll("@COMMIT@", "0".repeat(40))), 256 * 1024);
    const large = sandbox({ plan: { write: "text", text } });
    const largest = await review(large);
    assert.equal(largest.code, 0, largest.stderr);
    assert.match(largest.stdout, /^review: pass; /m);
});

test("review: a review command that cannot be started is not checked, exit 4, not 127", async () => {
    const box = sandbox();
    const ran = await cli(box, ["review", "--", join(box.fakes, "no-such-program")]).done;
    assert.equal(ran.code, 4, ran.stderr);
    assert.match(ran.stdout, /^review: not checked: no verdict file was written; the review command could not start: ENOENT;/m);
    assert.deepEqual(journal(box)[0].reason, { class: "not-checked" });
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
    const sameBase = await review(box, ["--base", first]);
    assert.equal(sameBase.code, 0, sameBase.stderr);
    assert.match(sameBase.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(calls(box).length, 3, "the same review with the same base is skipped");
    assert.equal((await cli(box, ["review", "--", ...box.command, "other"]).done).code, 0);
    assert.equal(calls(box).length, 4, "another command runs");
    assert.equal((await review(box, ["--no-skip"])).code, 0);
    assert.equal(calls(box).length, 5, "--no-skip runs");
    const stamp = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(stamp.code, 0, stamp.stdout);
    assert.match(stamp.stdout, /^stamp: commit [0-9a-f]{8}, passed \d+ min ago by "shop: review"/);
});

test("review: a later exit 4 or exit 1 of the same review on the commit voids its pass; a new pass brings the skip back", async () => {
    for (const [plan, exit] of [[{ exit: 0 }, 4], [{ write: { verdict: "fail" } }, 1]]) {
        const box = sandbox();
        assert.equal((await review(box)).code, 0);
        setPlan(box, plan);
        assert.equal((await review(box, ["--no-skip"])).code, exit);
        setPlan(box, { write: {} });
        const after = await review(box);
        assert.equal(after.code, 0, after.stderr);
        assert.doesNotMatch(after.stderr, /skipped:/, `exit ${exit} after the pass`);
        assert.equal(calls(box).length, 3, `exit ${exit}: the plain run after it ran`);
        const again = await review(box);
        assert.equal(again.code, 0, again.stderr);
        assert.match(again.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
        assert.equal(calls(box).length, 3, `exit ${exit}: the new pass is skipped on`);
    }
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
    // The run limit is 3 s: long enough for the command to start and leave its pid on a busy computer.
    const limited = sandbox({ plan: { hang: true }, config: { limits: { killGraceMs: 250, defaultMin: 0.05 } } });
    const timed = await review(limited);
    assert.equal(timed.code, 124, timed.stderr);
    assert.equal(existsSync(`${limited.planFile}.pid`), true, "the command had started when the run limit came");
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
    assert.equal(rows.filter((r) => r.kind === "security").length, 1, "the security step has its own journal line");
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

test("releases: a release refused at the review names the release that is live as its previous one", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["release"]).done).code, 0);
    const first = head(box);
    newCommit(box, "next\n");
    setPlan(box, { write: { verdict: "fail" } });
    const refused = await cli(box, ["release"]).done;
    assert.equal(refused.code, 5, refused.stderr);
    const end = releaseLog(box).at(-1);
    assert.deepEqual([end.event, end.outcome, end.previous], ["end", "refused", first]);
    // A refusal before the job is queued, here of a dirty tree, names it too.
    writeFileSync(join(box.repo, "notes.txt"), "changed\n");
    assert.equal((await cli(box, ["release"]).done).code, 5);
    assert.equal(releaseLog(box).at(-1).previous, first);
    const list = await cli(box, ["releases"]).done;
    assert.equal(list.code, 0, list.stderr);
    const short = first.slice(0, 8);
    assert.match(list.stdout, new RegExp(`^refused: commit [0-9a-f]{8}, previous ${short}, .*review found a problem \\(exit 1\\)`, "m"));
    assert.match(list.stdout, new RegExp(`^refused: commit [0-9a-f]{8}, previous ${short}, .*uncommitted changes`, "m"));
    assert.match(list.stdout, /^released: commit [0-9a-f]{8}, previous none/m);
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
    assert.equal(second.code, 0, second.stderr);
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

/** Starts the review job itself, as review.mjs would: { out, summary, expected } are the folders and the commit. */
const reviewJob = (box, { out = tempDir("review-job-out"), summary = join(tempDir("review-job-summary"), "summary"), expected } = {}) =>
    spawnSync(NODE, [REVIEW_JOB, "--fail-on=high", "--", ...box.command], {
        cwd: box.repo, encoding: "utf8",
        env: { ...box.env, [reviewRun.OUT_ENV]: out, [reviewRun.SUMMARY_ENV]: summary, ...(expected ? { [reviewRun.HEAD_ENV]: expected } : {}) },
    });

test("review job: HEAD that is not the commit the review was started for is not checked, and the command never starts", () => {
    const box = sandbox();
    const elsewhere = reviewJob(box, { expected: "0".repeat(40) });
    assert.equal(elsewhere.status, 4, elsewhere.stderr);
    const why = `^review: not checked: HEAD is at ${head(box).slice(0, 8)}, not at 00000000, the commit the review was started for;`;
    assert.match(elsewhere.stdout, new RegExp(why, "m"));
    assert.deepEqual(calls(box), [], "the command was not started");
    const none = reviewJob(box);
    assert.equal(none.status, 2, none.stderr);
    assert.match(none.stderr, /review job: started with words it does not understand/);
    assert.deepEqual(calls(box), []);
    const right = reviewJob(box, { expected: head(box) });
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

// ---- --after-fix ----

test("review: the refusal after two failures names review --after-fix, which runs the review and keeps the note", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail" } } });
    assert.equal((await review(box)).code, 1);
    assert.equal((await review(box)).code, 1);
    const third = await review(box);
    assert.equal(third.code, 3, third.stderr);
    assert.match(third.stderr, /hint: change the code, or run dotime-queue review --after-fix "<note>" to run it anyway/);
    assert.doesNotMatch(third.stderr, /before the --/);
    const noted = await review(box, ["--after-fix", "the reviewer was updated"]);
    assert.equal(noted.code, 1, noted.stderr);
    assert.match(noted.stderr, /--after-fix accepted: note "the reviewer was updated"/);
    assert.equal(calls(box).length, 3, "the review ran");
    assert.equal(journal(box).at(-1).afterFix, "the reviewer was updated");
    setPlan(box, { write: {} });
    const joined = await review(box, ["--after-fix=second look"]);
    assert.equal(joined.code, 0, joined.stderr);
    const empty = await review(box, ["--after-fix"]);
    assert.equal(empty.code, 2, empty.stderr);
    assert.match(empty.stderr, /option --after-fix needs a value/);
});

test("release: a review step that is refused after two failures refuses the release and says how to run it", async () => {
    const box = releaseBox({ write: { verdict: "fail" } });
    for (let i = 0; i < 2; i++) {
        const failed = await cli(box, ["release"]).done;
        assert.equal(failed.code, 5, failed.stderr);
        assert.match(failed.stderr, /review found a problem \(exit 1\)/);
    }
    const third = await cli(box, ["release"]).done;
    assert.equal(third.code, 5, third.stderr);
    assert.match(third.stderr, /review was refused \(exit 3\): it failed twice on unchanged code; change the code, or run /);
    assert.match(third.stderr, /or run dotime-queue review --after-fix "<note>" and release again; nothing was deployed/);
    assert.equal(calls(box).length, 2, "the third review did not run");
    assert.deepEqual(marks(box), []);
    assert.match(releaseLog(box).at(-1).reason, /review was refused \(exit 3\)/);
});

// ---- a hidden value ----

test("review: a command with a hidden value is never skipped and never stamps, alone and in a release", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = sandbox();
    const run = () => cli(box, ["review", "--", ...box.command, ...hidden]).done;
    const first = await run();
    assert.equal(first.code, 0, first.stderr);
    const second = await run();
    assert.equal(second.code, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /skipped:/);
    assert.equal(calls(box).length, 2, "the second review ran");
    assert.deepEqual(calls(box)[1].argv, hidden, "the command gets the value itself");
    const stamp = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(stamp.code, 1, stamp.stdout);
    const text = readText(join(box.home, "journal.jsonl"));
    assert.equal(text.includes(hidden[1]), false, "the value is not in the journal");
    assert.equal(journal(box).every((row) => row.cmd.includes("***")), true);

    const shipped = releaseBox({ write: {} });
    const raw = JSON.parse(readFileSync(join(shipped.repo, "dotime.release.json"), "utf8"));
    writeFileSync(join(shipped.repo, "dotime.release.json"), JSON.stringify({ ...raw, review: { command: [...shipped.command, ...hidden] } }));
    testGit(shipped.repo, "commit", "-q", "-am", "a review command with a hidden value");
    assert.equal((await cli(shipped, ["review"]).done).code, 0);
    const dry = await cli(shipped, ["release", "--dry-run"]).done;
    assert.match(dry.stdout, /^release: 2\. review: would run, never skipped, its command has a hidden value;/m);
    const released = await cli(shipped, ["release"]).done;
    assert.equal(released.code, 0, released.stderr);
    assert.equal(calls(shipped).length, 2, "the review of the release ran, with a pass of the same review on record");
    assert.equal(readText(join(shipped.home, "releases.jsonl")).includes(hidden[1]), false);
});

test("passed: a failing review with a hidden value still shows; only its pass is no stamp", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = sandbox();
    assert.equal((await review(box)).code, 0);
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 0, "the review without a hidden value stamps");
    setPlan(box, { write: { verdict: "fail" } });
    const failed = await cli(box, ["review", "--", ...box.command, ...hidden]).done;
    assert.equal(failed.code, 1, failed.stderr);
    const after = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(after.code, 1, after.stdout);
    assert.match(after.stdout, /newest clean run failed, "shop: review", exit 1/);
    setPlan(box, { write: {} });
    assert.equal((await cli(box, ["review", "--", ...box.command, ...hidden, "--no-skip"]).done).code, 0);
    const still = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(still.code, 1, "a pass with a hidden value does not hide the failure before it");
    assert.match(still.stdout, /newest clean run failed, "shop: review", exit 1/);
});

// ---- a result that is not the job's own ----

test("review: a job that ends with 1 and no result of its own is journalled as 4, not checked, and never trips the repeated-failure stop", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail" }, killParent: "SIGUSR2" } });
    for (let i = 0; i < 3; i++) {
        const ran = await review(box);
        assert.equal(ran.code, 4, ran.stderr);
        assert.match(ran.stderr, /review: not checked: exit 4; the review job ended with exit 1 and left no result of its own/);
    }
    assert.equal(calls(box).length, 3, "no run was refused");
    for (const row of journal(box)) {
        assert.equal(row.outcome, "ran");
        assert.equal(row.exit, 4);
        assert.deepEqual(row.reason, { class: "not-checked" });
        assert.equal(row.review.verdict, "not-checked");
    }
    assert.deepEqual(verdictFolders(box), []);
});

test("journalFields: a result counts only with the job's own summary, for the commit of the journal line", async () => {
    const { journalFields } = await import("./review.mjs");
    const sha = "a".repeat(40), other = "b".repeat(40);
    const facts = { commit: sha, base: null, failOn: "high" };
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    const pass = { exit: 0, review };
    assert.deepEqual(journalFields(pass, { exit: 0, outcome: "ran", head: sha }, facts), { review });
    const failing = { exit: 1, review: { ...review, verdict: "fail", high: 1 } };
    assert.deepEqual(journalFields(failing, { exit: 1, outcome: "ran", head: sha }, facts), { review: failing.review, reason: { class: "review" } });
    const turned = [
        [null, { exit: 1, outcome: "ran", head: sha }, /ended with exit 1 and left no result of its own/],
        [null, { exit: 0, outcome: "ran", head: sha }, /ended with exit 0 and left no result of its own/],
        [null, { exit: 4, outcome: "ran", head: sha }, /ended with exit 4 and left no result of its own/],
        [pass, { exit: 1, outcome: "ran", head: sha }, /ended with exit 1 and left no result of its own/],
        [pass, { exit: 0, outcome: "ran", head: other }, /the journal line is for commit bbbbbbbb, the review for aaaaaaaa/],
        [{ exit: 0, review: { ...review, commit: other } }, { exit: 0, outcome: "ran", head: sha }, /the review job reviewed commit bbbbbbbb, not aaaaaaaa/],
    ];
    for (const [summary, end, why] of turned) {
        const fields = journalFields(summary, end, facts);
        assert.equal(fields.exit, 4, String(why));
        assert.deepEqual(fields.reason, { class: "not-checked" });
        assert.equal(fields.review.verdict, "not-checked");
        assert.match(fields.review.reason, why);
        assert.equal(fields.review.commit, sha);
    }
    assert.deepEqual(journalFields(null, { exit: 1, outcome: "stopped", head: sha }, facts), {}, "a stopped job is no result");
    assert.deepEqual(journalFields(null, { exit: 2, outcome: "ran", head: sha }, facts), {}, "another code stays the job's own");
});

test("journalFields: a row that is not exit 0 of a job that ran never says verdict pass; the command's word is commandVerdict", async () => {
    const { journalFields } = await import("./review.mjs");
    const sha = "a".repeat(40);
    const facts = { commit: sha, base: null, failOn: "high" };
    const review = { verdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    // A summary of an earlier version, whose exit 1 kept the command's pass.
    const found = journalFields({ exit: 1, review }, { exit: 1, outcome: "ran", head: sha }, facts);
    assert.deepEqual(found, { review: { ...review, verdict: "fail", commandVerdict: "pass" }, reason: { class: "review" } });
    const ends = [
        [{ exit: 0, outcome: "stopped", head: sha }, "not-checked"], [{ exit: 1, outcome: "stopped", head: sha }, "not-checked"],
        [{ exit: 124, outcome: "timed-out", head: sha }, "not-checked"], [{ exit: 2, outcome: "ran", head: sha }, "not-checked"],
    ];
    for (const [end, word] of ends) {
        const fields = journalFields({ exit: 0, review: { ...review, high: 0 } }, end, facts);
        assert.deepEqual([fields.review.verdict, fields.review.commandVerdict], [word, "pass"], JSON.stringify(end));
    }
    const kept = journalFields({ exit: 0, review: { ...review, high: 0 } }, { exit: 0, outcome: "ran", head: sha }, facts);
    assert.deepEqual([kept.review.verdict, kept.review.commandVerdict], ["pass", undefined], "a pass that ran with exit 0 stays");
    const failed = journalFields({ exit: 1, review: { ...review, verdict: "fail" } }, { exit: 1, outcome: "stopped", head: sha }, facts);
    assert.deepEqual([failed.review.verdict, failed.review.commandVerdict], ["fail", undefined], "only a pass is turned");
    // A verdict that is no pass is kept as it is on whatever line: it does not follow the exit code of the line.
    const late = journalFields({ exit: 1, review: { ...review, verdict: "fail" } }, { exit: 143, outcome: "stopped", head: sha }, facts);
    assert.deepEqual([late.review.verdict, late.review.commandVerdict], ["fail", undefined], "a stopped job keeps the fail of its summary");
    const odd = journalFields({ exit: 1, review: { ...review, verdict: "not-checked" } }, { exit: 1, outcome: "ran", head: sha }, facts);
    assert.deepEqual([odd.review.verdict, odd.review.commandVerdict], ["not-checked", undefined], "a not-checked is kept on an exit 1 line");
});

test("summaryOf: the verdict follows the exit; the command's own word is commandVerdict where it differs", () => {
    const sha = "a".repeat(40), facts = { commit: sha, base: null, failOn: "high" };
    const verdict = (word) => ({ verdict: word, reviewer: null, findings: [], counts: { critical: 0, high: 1, medium: 0, low: 0 } });
    const atLimit = reviewRun.summaryOf({ exit: 1, verdict: verdict("pass"), reason: null }, facts);
    assert.deepEqual([atLimit.review.verdict, atLimit.review.commandVerdict], ["fail", "pass"]);
    const exited = reviewRun.summaryOf({ exit: 4, verdict: verdict("pass"), reason: "the review command exited 3 with verdict pass" }, facts);
    assert.deepEqual([exited.review.verdict, exited.review.commandVerdict], ["not-checked", "pass"]);
    const plain = reviewRun.summaryOf({ exit: 1, verdict: verdict("fail"), reason: null }, facts);
    assert.deepEqual([plain.review.verdict, plain.review.commandVerdict], ["fail", undefined]);
    const none = reviewRun.summaryOf({ exit: 4, verdict: null, reason: "no verdict file was written" }, facts);
    assert.deepEqual([none.review.verdict, none.review.commandVerdict], ["not-checked", undefined]);
});

test("review: when the result of the job cannot be worked out at all, the review is not checked, exit 4, and gives no stamp", async () => {
    const { cmdReview } = await import("./review.mjs");
    const { runCommand } = await import("./run.mjs");
    const { runDeps } = await import("./cli.mjs");
    const { loadSettings, paths } = await import("./settings.mjs");
    const box = sandbox();
    const home = { DOTIME_HOME: box.home }, said = [], say = (text) => said.push(text);
    const ctx = { settings: loadSettings(home), files: paths(home), tz: "UTC", cwd: box.repo };
    const quiet = (program, args, options) => track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "ignore", "pipe"] }), { group: true });
    const deps = { ...runDeps(ctx), spawn: quiet, say, signals: new EventEmitter() };
    const run = (args, more) => runCommand(args, more, deps);
    const words = ["review", "--", ...box.command];
    process.env.FAKE_REVIEW = box.planFile;
    try {
        const broken = await cmdReview(words, ctx, { say, cwd: () => box.repo, run, readSummary: () => { throw new Error("unreadable"); } });
        assert.equal(broken, 4, said.join("\n"));
        assert.equal(said.includes("review: not checked: exit 4; the result of the review job could not be worked out"), true, said.join("\n"));
        const [row] = journal(box);
        assert.deepEqual([row.outcome, row.exit, row.reason, row.review.verdict], ["ran", 4, { class: "not-checked" }, "not-checked"]);
        const next = await cmdReview(words, ctx, { say, cwd: () => box.repo, run });
        assert.equal(next, 0, said.join("\n"));
        assert.equal(calls(box).length, 2, "the next review ran: the one before left no stamp");
    } finally { delete process.env.FAKE_REVIEW; }
    assert.deepEqual(verdictFolders(box), []);
});

// ---- the summary ----

test("review: a summary the command plants beside the verdict folder is never read; the summary folder is made after the command", async () => {
    const plant = {
        exit: 0, review: { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: "@COMMIT@", base: null, failOn: "high", reviewer: "planted" },
    };
    const box = sandbox({ plan: { write: { findings: [{ severity: "medium", title: "long function" }] }, plant } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.deepEqual(call.beside.filter((name) => name.startsWith("summary-")), [], "no summary folder is there while the command runs");
    const [row] = journal(box);
    assert.equal(row.review.medium, 1);
    assert.equal(row.review.reviewer, undefined);
    assert.deepEqual(verdictFolders(box), []);
});

test("review job: a summary folder that is there before the command ended, or a summary that cannot be written, is not checked", () => {
    const box = sandbox({ plan: { write: {} } });
    const planted = tempDir("review-planted");
    writeFileSync(join(planted, "summary.json"), JSON.stringify({ exit: 0, review: { verdict: "pass" } }), { mode: 0o400 });
    const there = reviewJob(box, { summary: planted, expected: head(box) });
    assert.equal(there.status, 4, there.stderr);
    assert.match(there.stdout, /^review: not checked: the result could not be handed to the queue \(EEXIST\);/m);
    assert.doesNotMatch(there.stdout, /^review: pass/m);
    const nowhere = reviewJob(box, { summary: join(tempDir("review-gone"), "missing", "summary"), expected: head(box) });
    assert.equal(nowhere.status, 4, nowhere.stderr);
    assert.match(nowhere.stdout, /^review: not checked: the result could not be handed to the queue \(ENOENT\);/m);
});

test("readSummary: takes a regular file of this user only, and cleans and cuts every text in it", async () => {
    const { readSummary } = await import("./review.mjs");
    const esc = String.fromCharCode(27), rlo = String.fromCharCode(0x202e), zero = String.fromCharCode(0x200b);
    const sha = "c".repeat(40);
    const dir = tempDir("review-summary");
    const write = (raw) => writeFileSync(join(dir, "summary.json"), JSON.stringify(raw));
    write({
        exit: 4, extra: 1,
        review: {
            verdict: "not-checked", critical: -1, high: "2", medium: 3, low: 1.5, commit: sha, base: "main", failOn: "urgent",
            reviewer: `re${esc}[31mviewer${rlo}${zero}\n${"n".repeat(300)}`, reason: `why${esc}]0;t${zero}\nnext ${"y".repeat(500)}`, note: "x",
        },
    });
    const read = readSummary(dir);
    assert.equal(read.exit, 4);
    assert.deepEqual(Object.keys(read.review), ["verdict", "critical", "high", "medium", "low", "commit", "base", "failOn", "reviewer", "reason"]);
    assert.deepEqual([read.review.critical, read.review.high, read.review.medium, read.review.low], [0, 0, 3, 0]);
    assert.equal(read.review.commit, sha);
    assert.equal(read.review.base, null, "a base that is no full commit is dropped");
    assert.equal(read.review.failOn, null);
    assert.equal(read.review.reviewer, `re[31mviewer ${"n".repeat(100 - "re[31mviewer ".length)}`);
    assert.equal(read.review.reason.startsWith("why]0;t next yyy"), true, read.review.reason);
    assert.equal(read.review.reason.length, 300);
    write({ exit: 0, review: { verdict: "pass", commit: "not a commit" } });
    assert.equal(readSummary(dir).review.commit, null);
    write({ exit: 1, review: { verdict: "fail", commandVerdict: "pass" } });
    assert.equal(readSummary(dir).review.commandVerdict, "pass");
    write({ exit: 1, review: { verdict: "fail", commandVerdict: "maybe" } });
    assert.equal(Object.hasOwn(readSummary(dir).review, "commandVerdict"), false, "a word that is no verdict is dropped");
    write({ exit: 7, review: { verdict: "pass" } });
    assert.equal(readSummary(dir), null, "an exit code the job never gives");
    write({ exit: 0, review: { verdict: "maybe" } });
    assert.equal(readSummary(dir), null);
    const linked = tempDir("review-summary-link");
    spawnSync("ln", ["-s", join(dir, "summary.json"), join(linked, "summary.json")]);
    write({ exit: 0, review: { verdict: "pass", commit: sha } });
    assert.notEqual(readSummary(dir), null);
    assert.equal(readSummary(linked), null, "a link is not followed");
    assert.equal(readSummary(tempDir("review-summary-none")), null);
});

// ---- cleaning up ----

test("review: a verdict folder that cannot be removed keeps the result and gives one notice line", { skip: process.getuid?.() === 0 }, async () => {
    const box = sandbox({ plan: { write: {}, lockDir: true } });
    try {
        const ran = await review(box);
        assert.equal(ran.code, 0, ran.stderr);
        assert.match(ran.stdout, /^review: pass; /m);
        const notices = ran.stderr.split("\n").filter((line) => line.includes("could not be removed"));
        assert.equal(notices.length, 1, ran.stderr);
        assert.match(notices[0], /^dotime-queue: review: notice: the private folder .*verdict-\S+ could not be removed \(E[A-Z]+\); remove it by hand$/);
        assert.doesNotMatch(ran.stderr, /^\s+at /m, "no stack trace");
        assert.equal(journal(box)[0].exit, 0);
    } finally {
        for (const name of verdictFolders(box)) {
            try { chmodSync(join(box.home, "review", name, "locked"), 0o700); } catch { /* not that folder */ }
        }
    }
});

test("review: folders a review left behind whose process is gone are removed by the next review; those of a live one stay", async () => {
    const box = sandbox();
    const gone = spawnSync(NODE, ["-e", ""]).pid;
    const parent = join(box.home, "review");
    const left = [`verdict-${gone}-abc123`, `summary-${gone}-0123abcd`], live = `verdict-${process.pid}-def456`;
    for (const name of [...left, live]) mkdirSync(join(parent, name), { recursive: true });
    writeFileSync(join(parent, left[0], "verdict.json"), "{}");
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(verdictFolders(box), [live]);
});

test("review: folders without a pid, as an earlier version named them, are removed once older than a day; newer ones stay", async () => {
    const box = sandbox();
    const parent = join(box.home, "review");
    const old = ["verdict-a1B2c3", "summary-Z9y8x7", "verdict-123456"], fresh = ["verdict-q1w2e3", "summary-r4t5y6"];
    for (const name of [...old, ...fresh, "other-folder"]) mkdirSync(join(parent, name), { recursive: true });
    writeFileSync(join(parent, old[0], "verdict.json"), "{}");
    const twoDays = (Date.now() - 2 * 24 * 3600 * 1000) / 1000;
    for (const name of [...old, "other-folder"]) utimesSync(join(parent, name), twoDays, twoDays);
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(verdictFolders(box).sort(), [...fresh, "other-folder"].sort());
});

test("dropStale: a folder without a pid goes after a day by its own time; a link is removed, never followed", async () => {
    const { dropStale } = await import("./review.mjs");
    const parent = tempDir("review-stale"), outside = tempDir("review-stale-outside");
    writeFileSync(join(outside, "kept.txt"), "kept");
    mkdirSync(join(parent, "verdict-abc123"));
    symlinkSync(outside, join(parent, "summary-def456"));
    const now = Date.now(), day = 24 * 3600 * 1000;
    dropStale(parent, () => false, now + day - 60_000);
    assert.deepEqual(readdirSync(parent).sort(), ["summary-def456", "verdict-abc123"], "not a day old yet");
    dropStale(parent, () => false, now + day + 60_000);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(outside), ["kept.txt"], "what a link pointed at stays");
});

// ---- the text of a verdict ----

test("review: hidden characters in a title, a file and the reviewer are taken out: marks, zero-width characters and tags", async () => {
    const hidden = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202e, 0x2060, 0x2061, 0x2064, 0x2066, 0xfeff, 0xe0001, 0xe0041, 0xe007f]
        .map((code) => String.fromCodePoint(code));
    const mixed = (word) => [...word].map((ch, i) => ch + hidden[i % hidden.length]).join("") + hidden.join("");
    const findings = [{ severity: "low", title: mixed("plain title"), file: mixed("src/a.js"), line: 2 }];
    const box = sandbox({ plan: { write: { reviewer: mixed("example-reviewer"), findings } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    for (const ch of hidden) assert.equal(ran.stdout.includes(ch), false, `U+${ch.codePointAt(0).toString(16)}`);
    assert.match(ran.stdout, /^finding: low, plain title, src\/a\.js:2$/m);
    assert.match(ran.stdout, /; reviewer example-reviewer$/m);
    assert.equal(journal(box)[0].review.reviewer, "example-reviewer");
    const { cleanText } = reviewRun;
    assert.equal(cleanText(`a${hidden.join("")}b`, 10), "ab");
    assert.equal(cleanText(hidden.join("").repeat(50) + "kept", 4), "kept", "the cut counts what is left");
});

test("cleanText: variation selectors, the soft hyphen and the other format characters are taken out as well", () => {
    const { cleanText } = reviewRun;
    const gone = [0x00ad, 0x180e, 0x2065, 0x206a, 0x206c, 0x206f, 0xfe00, 0xfe0f, 0xfff9, 0xfffa, 0xfffb, 0xe0100, 0xe0123, 0xe01ef];
    for (const code of gone) assert.equal(cleanText(`a${String.fromCodePoint(code)}b`, 10), "ab", `U+${code.toString(16)}`);
    const kept = [0x00ac, 0x00ae, 0x00e9, 0x180d, 0x180f, 0xfe10, 0xfffc, 0xe01f0, 0x1f600];
    for (const code of kept) {
        const ch = String.fromCodePoint(code);
        assert.equal(cleanText(`a${ch}b`, 10), `a${ch}b`, `U+${code.toString(16)} stays`);
    }
    const all = gone.map((code) => String.fromCodePoint(code)).join("");
    assert.equal(cleanText(`${all.repeat(30)}kept`, 4), "kept", "the cut counts what is left");
});

test("parseVerdict: a key given twice anywhere is refused, and text that only looks like one is not", () => {
    const { parseVerdict } = reviewRun;
    const sha = "d".repeat(40);
    const twice = [
        [`{"commit":"${sha}","verdict":"fail","verdict":"pass"}`, /verdict is given twice/],
        [`{"commit":"${sha}","commit":"${sha}","verdict":"pass"}`, /commit is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[],"findings":[]}`, /findings is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[{"severity":"low","title":"a","title":"b"}]}`, /title is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[{"severity":"low","title":"a"},{"severity":"high","sev\\u0065rity":"low","title":"b"}]}`,
            /severity is given twice/],
    ];
    for (const [text, why] of twice) assert.match(parseVerdict(text, sha).problem, why, text);
    assert.match(parseVerdict(JSON.stringify({ commit: sha, verdict: "pass", findings: null }), sha).problem, /findings are not a list/);
    const tricky = {
        commit: sha, verdict: "pass", reviewer: "verdict",
        findings: [
            { severity: "low", title: 'a "quoted" {brace}, [x] \\ "title": end', file: "severity" },
            { severity: "low", title: "title", file: 'x","title":"y' },
        ],
    };
    for (const text of [JSON.stringify(tricky), JSON.stringify(tricky, null, 2)]) {
        const read = parseVerdict(text, sha);
        assert.equal(read.problem, undefined, read.problem);
        assert.equal(read.verdict.findings.length, 2);
    }
    assert.equal(parseVerdict(JSON.stringify({ commit: sha, verdict: "pass" }), sha).verdict.findings.length, 0, "findings may be left out");
});

// ---- release: the base, the started line and the stamp ----

test("release: a previous release whose commit is not in the repository refuses the release, and --dry-run says so", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["release"]).done).code, 0);
    const log = join(box.home, "releases.jsonl");
    writeFileSync(log, readText(log).replaceAll(head(box), "1".repeat(40)));
    newCommit(box, "next\n");
    const why = /the commit of the previous release, 11111111, is not in this repository/;
    const dry = await cli(box, ["release", "--dry-run"]).done;
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /^release: 2\. review: would be refused: the commit of the previous release, 11111111, is not in this repository/m);
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 5, ran.stderr);
    assert.match(ran.stderr, why);
    assert.doesNotMatch(ran.stderr, /names no commit|review exited 2/);
    assert.match(releaseLog(box).at(-1).reason, why);
    assert.equal(calls(box).length, 1, "the review did not run");
    assert.deepEqual(marks(box), ["build", "deploy"], "nothing was built or deployed again");
});

test("release: the started line says skipped only for a review skipped on its stamp; one that ran with no result is not checked", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["review"]).done).code, 0);
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box).length, 1, "the review of the release was skipped on the stamp");
    assert.deepEqual(releaseLog(box).find((r) => r.event === "started").review, { verdict: "pass", skipped: true });

    const { reviewLine, reviewRefusal } = await import("./release-job.mjs");
    const sha = "e".repeat(40);
    const summary = { verdict: "pass", critical: 0, high: 0, medium: 2, low: 1, commit: sha, base: null, failOn: "high" };
    assert.deepEqual(reviewLine({ exit: 0, summary: null, ran: false }), { verdict: "pass", skipped: true });
    assert.deepEqual(reviewLine({ exit: 0, summary, ran: true }), { verdict: "pass", critical: 0, high: 0, medium: 2, low: 1 });
    assert.deepEqual(reviewLine({ exit: 0, summary: null, ran: true }), { verdict: "not-checked" });
    assert.equal(reviewRefusal({ exit: 0, summary: null, ran: false }, "high", sha), null);
    assert.equal(reviewRefusal({ exit: 0, summary, ran: true }, "high", sha), null);
    const noResult = /review ran and left no result that could be read; not checked is never a pass/;
    assert.match(reviewRefusal({ exit: 0, summary: null, ran: true }, "high", sha), noResult);
    assert.match(reviewRefusal({ exit: 0, summary, ran: true }, "high", "f".repeat(40)), /review was of commit eeeeeeee, not of ffffffff/);
});

test("review: a pass of the same words that was not a review, started with run, is no stamp for a review", async () => {
    const box = sandbox();
    const out = tempDir("review-run-out"), summary = join(tempDir("review-run-summary"), "summary");
    const env = { ...box.env, [reviewRun.OUT_ENV]: out, [reviewRun.SUMMARY_ENV]: summary, [reviewRun.HEAD_ENV]: head(box) };
    const words = ["run", "--label", "shop: review", "--", NODE, REVIEW_JOB, "--fail-on=high", "--", ...box.command];
    const byRun = await cli(box, words, { env }).done;
    assert.equal(byRun.code, 0, byRun.stderr);
    assert.notEqual(journal(box)[0].kind, "review");
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.doesNotMatch(ran.stderr, /skipped:/);
    assert.equal(calls(box).length, 2, "the review ran");
});

// ---- the README ----

test("README: the minimal review command, saved as scripts/review.mjs, gives review: pass", async () => {
    const readme = readFileSync(fileURLToPath(new URL("./README.md", import.meta.url)), "utf8");
    const from = readme.indexOf("A minimal review command");
    assert.notEqual(from, -1);
    const example = /```js\n([\s\S]*?)```/.exec(readme.slice(from));
    assert.match(readme.slice(from, from + example.index), /`scripts\/review\.mjs`/, "the text names the file");
    const box = sandbox({ files: { "notes.txt": "first\n", "scripts/review.mjs": example[1] } });
    const ran = await cli(box, ["review", "--", "node", "scripts/review.mjs"]).done;
    assert.equal(ran.code, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(ran.stdout, /^review: pass; findings: critical 0, high 0, medium 0, low 0; fail-on high; /m);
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
