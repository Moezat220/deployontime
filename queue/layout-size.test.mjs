// Size limits: no file of code or tests over MAX_FILE_LINES and no production function over 100 lines, except
// the listed ones, which may only shrink. The lists and their check live here, in one place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { SHAPED, shapedSource, TOP } from "./layout.testkit.mjs";

/** The lines of a text: a line break ends a line, and a last line without a line break counts as a line too. */
const lineCount = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

/** What is listed over a ceiling: a file or function longer than its ceiling, longer than the default without a
 *  listing, or listed though it now fits the default (it must then be taken off the list). */
function overCeilings(lengths, listed, limit) {
    const found = [];
    for (const [key, length] of Object.entries(lengths)) {
        const ceiling = listed[key] ?? limit;
        if (length > ceiling) found.push(`${key}: ${length} lines, more than ${ceiling}`);
    }
    for (const [key, ceiling] of Object.entries(listed)) {
        const length = lengths[key];
        if (length === undefined || length <= limit) {
            found.push(`${key}: ${length ?? "no longer"} found, ${limit} or fewer lines now; take it off the list (was ${ceiling})`);
        }
    }
    return found;
}

// Most lines one file of code or tests may have, so that a new reader, person or agent, can take in one file at a
// time. Tests count too: the MCP server tests reached 2,514 lines while only production modules were checked.
const MAX_FILE_LINES = 300;
// Files over it when the limit was set, each with its line count then: they may only shrink, and come off the list
// once they fit. Split by topic, never by cutting at a line number.
const LONG_FILES = {
    "mcp/server.test.mjs": 2514,
    "mcp/tools.mjs": 1091,
    "queue/cancel.test.mjs": 455,
    "queue/cli.mjs": 419,
    "queue/cli.test.mjs": 1234,
    "queue/health.test.mjs": 415,
    "queue/integrate.test.mjs": 528,
    "queue/job-wrapper.test.mjs": 387,
    "queue/journal.test.mjs": 348,
    "queue/lost.test.mjs": 449,
    "queue/reaper.test.mjs": 372,
    "queue/release-job.mjs": 573,
    "queue/release.mjs": 520,
    "queue/release.test.mjs": 1560,
    "queue/review.test.mjs": 1182,
    "queue/run.mjs": 1003,
    "queue/run.test.mjs": 2055,
    "queue/security-scan.mjs": 873,
    "queue/security-scan.test.mjs": 1404,
    "queue/security.test.mjs": 463,
    "queue/settings.test.mjs": 426,
    "queue/setup.test.mjs": 583,
    "queue/slots.test.mjs": 439,
    "queue/testkit.mjs": 324,
    "queue/tick.mjs": 347,
    "queue/tick.test.mjs": 672,
    "queue/worktree.mjs": 420,
    "queue/worktree.test.mjs": 324,
};
// Every file of code or tests in the folders that hold code, by its path from the top folder of the repository.
const CODE_FOLDERS = ["queue", "mcp", "bench"];
const ALL_FILES = CODE_FOLDERS.flatMap((folder) =>
    readdirSync(join(TOP, folder)).filter((name) => /\.m?js$/.test(name)).map((name) => `${folder}/${name}`));

test(`layout: no file of code or tests is longer than ${MAX_FILE_LINES} lines, except the listed ones, each up to its ceiling`, () => {
    assert.equal(ALL_FILES.includes("mcp/server.test.mjs") && ALL_FILES.includes("bench/run.mjs"), true);
    const lengths = Object.fromEntries(ALL_FILES.map((path) => [path, lineCount(shapedSource(path))]));
    assert.deepEqual(overCeilings(lengths, LONG_FILES, MAX_FILE_LINES), []);
});
test("layout: a file over its ceiling, or a listed file that fits, fails the length check", () => {
    assert.equal(lineCount("a\nb\n"), 2);
    assert.equal(lineCount("a\nb"), 2);
    assert.deepEqual(overCeilings({ "a.mjs": 12, "b.mjs": 9, "c.mjs": 11 }, { "a.mjs": 11, "b.mjs": 15, "d.mjs": 20 }, 10), [
        "a.mjs: 12 lines, more than 11",
        "c.mjs: 11 lines, more than 10",
        "b.mjs: 9 found, 10 or fewer lines now; take it off the list (was 15)",
        "d.mjs: no longer found, 10 or fewer lines now; take it off the list (was 20)",
    ]);
});

/** The text with the inside of every string, template, regular expression and comment set to spaces, line breaks
 *  kept, so that only braces and parentheses of the code are left to count. Code inside `${ }` stays code. */
function codeOnly(text) {
    const out = [...text];
    const blank = (from, to) => {
        for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
    };
    const templates = [];
    let depth = 0;
    let last = "";
    let i = 0;
    const template = () => {
        const start = i;
        while (i < text.length && text[i] !== "`" && !(text[i] === "$" && text[i + 1] === "{")) i += text[i] === "\\" ? 2 : 1;
        blank(start, i);
        if (text[i] === "`") i++;
        else {
            templates.push(depth);
            i += 2;
        }
        last = "`";
    };
    while (i < text.length) {
        const c = text[i];
        if (c === "/" && text[i + 1] === "/") {
            const end = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
            blank(i, end);
            i = end;
        } else if (c === "/" && text[i + 1] === "*") {
            const end = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 2;
            blank(i, end);
            i = end;
        } else if (c === '"' || c === "'") {
            const start = ++i;
            while (i < text.length && text[i] !== c && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
            blank(start, i);
            i++;
            last = c;
        } else if (c === "`") {
            i++;
            template();
        } else if (c === "/" && (last === "" || "(,=:[!&|?{};+-*%<>~^".includes(last) || /\breturn$/.test(text.slice(0, i).trimEnd()))) {
            const start = ++i;
            let inClass = false;
            while (i < text.length && text[i] !== "\n" && (inClass || text[i] !== "/")) {
                if (text[i] === "[") inClass = true;
                else if (text[i] === "]") inClass = false;
                i += text[i] === "\\" ? 2 : 1;
            }
            blank(start, i);
            i++;
            last = "/";
        } else {
            if (c === "{") depth++;
            else if (c === "}") {
                if (templates.length > 0 && templates.at(-1) === depth) {
                    templates.pop();
                    i++;
                    template();
                    continue;
                }
                depth--;
            }
            if (!/\s/.test(c)) last = c;
            i++;
        }
    }
    return out.join("");
}

// A rough measure, the same on every computer: a function starts at a line that declares it ("function name(", with
// or without export and async, or "const name = (...) => {" at the end of a line) and ends at the line where the
// first brace opened outside its parentheses is closed again. Strings, templates, regular expressions and comments
// are set aside before braces are counted. Other forms (methods, arrows inside a call) are not measured.
const DECLARES = /^\s*(?:export\s+)?(?:async\s+)?function\*?\s*(\w+)\s*\(|^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>\s*\{\s*$/;

/** The length in lines of every function the text declares, as [[name, lines]], in the order they start. */
function functionLengths(text) {
    const lines = codeOnly(text).split("\n");
    const found = [];
    lines.forEach((line, start) => {
        const hit = DECLARES.exec(line);
        if (!hit) return;
        let parens = 0;
        let braces = 0;
        for (let at = start; at < lines.length; at++) {
            for (const c of lines[at].slice(at === start ? hit.index : 0)) {
                if (c === "(") parens++;
                else if (c === ")") parens--;
                else if (c === "{" && (braces > 0 || parens === 0)) braces++;
                else if (c === "}" && braces > 0 && --braces === 0) {
                    found.push([hit[1] ?? hit[2], at - start + 1]);
                    return;
                }
            }
        }
    });
    return found;
}

// The size of these functions is known and may only go down: each ceiling is its length when the list was made.
const LONG_FUNCTIONS = {
    "mcp/server.mjs:createServer": 104,
    "queue/integrate.mjs:cmdIntegrate": 155,
    "queue/release-job.mjs:releaseSteps": 152,
    "queue/review.mjs:cmdReview": 106,
    "queue/run.mjs:runCommand": 150,
    "queue/run.mjs:runJob": 206,
};

test("layout: no function of a production module is longer than 100 lines, except the listed ones", () => {
    const lengths = {};
    for (const path of SHAPED) {
        for (const [name, length] of functionLengths(shapedSource(path))) {
            const key = `${path}:${name}`;
            lengths[key] = Math.max(lengths[key] ?? 0, length);
        }
    }
    assert.equal(lengths["queue/commands.mjs:cmdString"], 3);
    assert.deepEqual(overCeilings(lengths, LONG_FUNCTIONS, 100), []);
});

test("layout: the function counter measures made-up functions, braces in strings and comments set aside", () => {
    const text = [
        "export async function first({ a = 1 } = {}) {", // 1
        '    const open = "{ { {";',
        "    // } } }",
        "    if (a) {",
        "        return `${a}}`;",
        "    }",
        "    return /[{]/.test(open);",
        "}", // 8 lines
        "const second = (b) => {",
        "    /* { */ return b;",
        "};", // 3 lines
        "function third() { return '}'; }", // 1 line
        "function\tfourth(",
        "    c = () => {},",
        ") {",
        "    return c;",
        "}", // 5 lines
    ].join("\n");
    assert.deepEqual(functionLengths(text), [["first", 8], ["second", 3], ["third", 1], ["fourth", 5]]);
});
