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

test("readme: the pages that hold the moved sections exist and the README links to each", () => {
    const readme = read("README.md");
    for (const page of ["docs/mcp.md", "docs/faq.md", "docs/install.md", "docs/how-it-works.md"]) {
        assert.equal(existsSync(join(ROOT, page)), true, page);
        assert.ok(readme.includes(`](${page})`) || readme.includes(`href="${page}"`), `README.md links to ${page}`);
    }
});
