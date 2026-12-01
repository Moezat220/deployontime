// The root README stays one screen long, and the pages it sends readers to exist and are reachable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), "utf8");

/** Every Markdown file under docs/, as paths relative to the top folder. */
function docsPages(dir = join(ROOT, "docs")) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return docsPages(path);
        return name.endsWith(".md") ? [relative(ROOT, path)] : [];
    });
}

/** The text of a Markdown file with its fenced code blocks taken out, so a link shown as code is not checked. */
function withoutCode(text) {
    let inCode = false;
    return text.split("\n").filter((line) => {
        if (line.startsWith("```")) { inCode = !inCode; return false; }
        return !inCode;
    }).join("\n");
}

/** GitHub's heading ids: lower case, punctuation dropped, spaces to "-", and "-1", "-2" for a repeated heading. */
function headingIds(text) {
    const seen = new Map();
    return withoutCode(text).split("\n").filter((line) => /^#{1,6} /.test(line)).map((line) => {
        const base = line.replace(/^#+ /, "").trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/ /g, "-");
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        return n === 0 ? base : `${base}-${n}`;
    });
}

/** The relative link targets of a Markdown file: Markdown `](target)` and HTML href="" and src="". */
function relativeLinks(text) {
    const body = withoutCode(text);
    const targets = [...body.matchAll(/\]\(([^)\s]+)\)/g), ...body.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    return targets.filter((t) => !/^(https?:|mailto:)/.test(t));
}

/** The links of one file that lead to no file, or to no heading of the Markdown file they name. */
function brokenLinks(file, text = read(file)) {
    const broken = [];
    for (const target of relativeLinks(text)) {
        const [path, fragment] = target.split("#");
        const into = path === "" ? join(ROOT, file) : join(ROOT, dirname(file), path);
        if (!existsSync(into)) { broken.push(`${file}: ${target} (no such file)`); continue; }
        if (fragment !== undefined && into.endsWith(".md") && !headingIds(readFileSync(into, "utf8")).includes(fragment)) {
            broken.push(`${file}: ${target} (no such heading)`);
        }
    }
    return broken;
}

test("readme: the root README has 200 lines or fewer", () => {
    const lines = read("README.md").replace(/\n$/, "").split("\n").length;
    assert.ok(lines <= 200, `README.md has ${lines} lines`);
});

test("readme: every relative link in the README and in docs/ reaches a file, and a #fragment a heading of it", () => {
    const files = ["README.md", ...docsPages()];
    assert.ok(files.length > 1, "docs/ holds Markdown pages");
    assert.deepEqual(files.flatMap((file) => brokenLinks(file)), []);
});

test("readme: the link check finds a missing file and a missing heading", () => {
    assert.deepEqual(headingIds("# Use with an MCP client\n## What it does not do (yet)\n## The benchmark on GitHub's runner\n"
        + "### `cancel`\n## Tests\n## Tests\n```\n# not a heading\n```\n"),
        ["use-with-an-mcp-client", "what-it-does-not-do-yet", "the-benchmark-on-githubs-runner", "cancel", "tests", "tests-1"]);
    assert.deepEqual(relativeLinks('[a](docs/x.md#y) <a href="#z">z</a> <img src="b.svg"> [w](https://example.com)\n```\n[c](d.md)\n```\n'),
        ["docs/x.md#y", "#z", "b.svg"]);
    assert.deepEqual(brokenLinks("README.md", "[a](docs/faq.md#faq) [b](docs/no-such-page.md) [c](docs/faq.md#no-such-heading) "
        + '<a href="#no-such-section">d</a> [e](queue/README.md#cancel)'),
        ["README.md: docs/no-such-page.md (no such file)", "README.md: docs/faq.md#no-such-heading (no such heading)",
            "README.md: #no-such-section (no such heading)"]);
});

test("readme: the code block under ## Demo holds only lines of docs/demo/demo.txt, apart from one ... line", () => {
    const readme = read("README.md");
    const demo = readme.split("\n## Demo\n")[1];
    assert.ok(demo, "the README has a ## Demo section");
    const block = demo.split("\n## ")[0].match(/^```[^\n]*\n([\s\S]*?)\n```$/m);
    assert.ok(block, "the Demo section has a code block");
    const recorded = new Set(read("docs/demo/demo.txt").split("\n"));
    const lines = block[1].split("\n");
    assert.equal(lines.filter((line) => line === "...").length, 1, "one ... line");
    assert.deepEqual(lines.filter((line) => line !== "..." && !recorded.has(line)), []);
    assert.ok(lines.some((line) => line.startsWith("$ dotime-queue status")), "the block shows the status");
});

test("readme: the pages that hold the moved sections, and the two about the design, exist and the README links to each", () => {
    const readme = read("README.md");
    const pages = ["docs/mcp.md", "docs/faq.md", "docs/install.md", "docs/how-it-works.md", "docs/ARCHITECTURE.md", "docs/HOW-THIS-WAS-BUILT.md"];
    for (const page of pages) {
        assert.equal(existsSync(join(ROOT, page)), true, page);
        assert.ok(readme.includes(`](${page})`) || readme.includes(`href="${page}"`), `README.md links to ${page}`);
    }
});

/** The text of one `## ` section of a Markdown file, up to the next `## ` heading. */
function section(text, heading) {
    const body = text.split(`\n## ${heading}\n`)[1];
    assert.ok(body, `a ## ${heading} section`);
    return body.split("\n## ")[0];
}

test("readme: after the example project's first commit, every command of record.sh is shown in demo.txt, as the note says", () => {
    const note = section(read("README.md"), "Demo").split("\n```\n").at(-1).replace(/\n/g, " ");
    assert.match(note, /first makes that project; from there on every command it runs, apart from waits that print nothing, is in \[demo\.txt\]/);
    const script = read("docs/demo/record.sh").split("\n");
    const start = script.findIndex((line) => line.includes('git commit -q -m "Start the shop app"'));
    assert.ok(start > 0, "record.sh makes the first commit of the example project");
    // After that commit a line is a comment, a helper's definition, a silent wait, or a command handed to show().
    const silent = /^(#.*|show\(\) \{.*|seen\(\) \{.*|seen "[^"]+"|wait|)$/;
    const shown = [];
    for (const line of script.slice(start + 1)) {
        const m = line.match(/^show (['"])(.*)\1$/);
        if (m) shown.push(m[2]);
        else assert.match(line, silent, `record.sh runs this outside show(): ${line}`);
    }
    const demo = read("docs/demo/demo.txt").split("\n");
    const at = shown.map((command) => demo.indexOf(`$ ${command}`));
    assert.ok(shown.length >= 8 && at.every((n) => n >= 0), "demo.txt shows every command handed to show()");
    assert.deepEqual(at, [...at].sort((x, y) => x - y), "in the order record.sh runs them");
    // The change that breaks the test and its commit come before the failing run.
    const edit = demo.findIndex((line) => line.startsWith("$ sed ") && line.endsWith("test/cart.test.mjs"));
    const commit = demo.findIndex((line) => line.startsWith("$ git commit "));
    const failed = demo.indexOf("exit code: 1");
    assert.ok(edit > 0 && edit < commit && commit < failed, "the edit, its commit, then the failing run");
});

test("readme: moved text points to the README for what it once found above it", () => {
    const howItWorks = read("docs/how-it-works.md").replace(/\s+/g, " ");
    const faq = read("docs/faq.md").replace(/\s+/g, " ");
    assert.equal(howItWorks.includes("run it on"), false);
    assert.equal(howItWorks.includes("Mac above"), false);
    assert.ok(howItWorks.includes("run [the benchmark](../README.md#measured) on GitHub's macOS runner"));
    assert.ok(howItWorks.includes("the Mac of [Measured](../README.md#measured)"));
    assert.equal(faq.includes("instruction above"), false);
    assert.ok(faq.includes("the instruction in [Install](../README.md#install)"));
});

test("readme: what the manual and AGENTS.md send to the README's MCP section is named there", () => {
    const mcp = section(read("README.md"), "Use with an MCP client");
    assert.ok(mcp.includes("](docs/mcp.md)"), "the section links to the MCP page");
    // The term written just before each pointer: "`queue_cancel` (see "Use with an MCP client" in the README)".
    const pointer = /`([^`]+)`[^`]*?\bsee\s+"Use with an MCP client" in (?:the README|README\.md)/g;
    const named = ["queue/README.md", "AGENTS.md"].flatMap((file) => [...read(file).matchAll(pointer)].map((m) => m[1]));
    assert.ok(named.includes("rerunIfLost") && named.includes("queue_cancel"), `pointer lines found: ${named}`);
    assert.deepEqual(named.filter((term) => !mcp.includes(`\`${term}\``)), []);
});

/** The one paragraph of a Markdown file (text between blank lines) that holds marker, with its whitespace made single. */
function paragraphWith(file, marker) {
    const found = read(file).split(/\n[ \t]*\n/).map((p) => p.replace(/\s+/g, " ")).filter((p) => p.includes(marker));
    assert.equal(found.length, 1, `${file}: one paragraph holds ${marker}`);
    return found[0];
}

test("readme: each page that says what the queue does in your repository also names setup --write", () => {
    const claims = [
        ["queue/README.md", "**Your repository.**"],
        ["docs/faq.md", "Its own state (slots, journal, settings) lives in `~/.dotime`."],
        ["docs/how-it-works.md", "it keeps its state in `~/.dotime`."],
    ];
    for (const [file, marker] of claims) {
        assert.ok(paragraphWith(file, marker).includes("`setup --write`"), `${file}: the paragraph names setup --write`);
    }
    for (const file of ["README.md", "queue/README.md", ...docsPages()]) {
        const says = read(file).replace(/\s+/g, " ").includes("never edits your repository");
        assert.equal(says, false, `${file} says the queue never edits your repository`);
    }
});
