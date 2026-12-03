// Checks on the shape of the code itself. Settings, file locations and the time zone are read in the entry points
// only (the modules that end by running main() when started as a script), and handed down from there: a library
// function that read them by itself would read config.json again on every call. Lines stay short enough to read,
// in the tests as well.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, tempDir } from "./testkit.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PRODUCTION = readdirSync(HERE)
    .filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs") && name !== "testkit.mjs");
const ALL_CODE = readdirSync(HERE).filter((name) => name.endsWith(".mjs"));
// The code of the MCP server, its tests among it, by its path from the top folder of the repository.
const MCP = fileURLToPath(new URL("../mcp/", import.meta.url));
const MCP_CODE = readdirSync(MCP).filter((name) => name.endsWith(".mjs")).map((name) => `mcp/${name}`);
const source = (name) => readFileSync(join(HERE, name), "utf8");
const isEntryPoint = (text) => text.includes("isMainModule(import.meta.url)");
// Comments may name the functions; only code counts.
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const HIDDEN_READ = /(?<![\w.])(loadSettings|paths|timeZone|homeDir)\s*\(/g;

/** The hidden reads in a module's code, as "name: call()". In an entry point only the body of main() may read; code
 *  above main() and code below its closing brace may not. */
function hiddenReads(name, text) {
    const body = code(text);
    const mainAt = isEntryPoint(body) ? body.search(/^(export )?(async )?function main\(/m) : -1;
    const mainEnd = mainAt < 0 ? -1 : body.indexOf("\n}", mainAt);
    const inMain = (at) => mainAt >= 0 && at > mainAt && at < mainEnd;
    return [...body.matchAll(HIDDEN_READ)].filter((hit) => !inMain(hit.index)).map((hit) => `${name}: ${hit[1]}()`);
}

test("layout: only an entry point's main() reads the settings, the state folder or the zone", () => {
    assert.equal(PRODUCTION.includes("settings.mjs") && PRODUCTION.includes("cli.mjs"), true);
    const found = PRODUCTION.filter((file) => file !== "settings.mjs").flatMap((name) => hiddenReads(name, source(name)));
    assert.deepEqual(found, []);
});

test("layout: a read above main(), or in a helper below it, is found", () => {
    const entry = [
        "const early = paths();",
        "async function main() {",
        "    const files = paths();",
        "    return helper(files);",
        "}",
        "function helper() { return timeZone(); }",
        "if (isMainModule(import.meta.url)) await main();",
    ].join("\n");
    assert.deepEqual(hiddenReads("entry.mjs", entry), ["entry.mjs: paths()", "entry.mjs: timeZone()"]);
    assert.deepEqual(hiddenReads("library.mjs", "export const zone = () => timeZone();"), ["library.mjs: timeZone()"]);
});

test("layout: importing every module reads no config file", () => {
    const home = tempDir("layout-home");
    mkdirSync(join(home, "config.json"));
    const imports = PRODUCTION.map((name) => `await import(${JSON.stringify(join(HERE, name))});`).join(" ");
    const options = { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 };
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", imports], options);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stderr, "");
});

test("layout: no line of code or tests is longer than 160 characters, in queue/ and in mcp/", () => {
    assert.equal(MCP_CODE.includes("mcp/tools.mjs") && MCP_CODE.includes("mcp/server.test.mjs"), true);
    const files = [...ALL_CODE.map((name) => [name, join(HERE, name)]), ...MCP_CODE.map((name) => [name, join(MCP, "..", name)])];
    const long = [];
    for (const [name, file] of files) {
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
            if (line.length > 160) long.push(`${name}:${i + 1} (${line.length})`);
        });
    }
    assert.deepEqual(long, []);
});

test("layout: no line of prose in the README is longer than 120 characters; table rows and code blocks may be", () => {
    const long = [];
    let inCode = false;
    source("README.md").split("\n").forEach((line, i) => {
        if (line.startsWith("```")) inCode = !inCode;
        else if (!inCode && !line.startsWith("|") && line.length > 120) long.push(`README.md:${i + 1} (${line.length})`);
    });
    assert.deepEqual(long, []);
});

/** The text of the newest section of a CHANGELOG: under its first "## " heading, "Unreleased" or a version, up to the
 *  next "## " heading. A CHANGELOG without such a heading throws, so the check of its lines never passes on nothing. */
function newestOf(text) {
    const newest = text.split(/^## /m).slice(1)[0];
    if (newest === undefined) throw new Error("CHANGELOG.md has no \"## \" heading; add one above its entries");
    return newest;
}

test("layout: no line of prose in the newest section of the CHANGELOG is longer than 120 characters", () => {
    const newest = newestOf(readFileSync(join(HERE, "..", "CHANGELOG.md"), "utf8"));
    const long = newest.split("\n").filter((line) => !line.startsWith("|") && line.length > 120).map((line) => line.length);
    assert.deepEqual(long, []);
});

test("layout: a CHANGELOG without a section heading fails the CHANGELOG check with a message that says so", () => {
    assert.throws(() => newestOf("# Changelog\n\n- A line.\n"), {
        message: "CHANGELOG.md has no \"## \" heading; add one above its entries",
    });
    assert.equal(newestOf("# Changelog\n\n## Unreleased\n\n- New.\n\n## 1.2.0\n\n- Old.\n"), "Unreleased\n\n- New.\n\n");
    assert.equal(newestOf("# Changelog\n\n## 1.3.0\n\n- New.\n\n## 1.2.0\n\n- Old.\n"), "1.3.0\n\n- New.\n\n");
});

test("layout: no file has two blank lines in a row", () => {
    const doubled = ALL_CODE.filter((name) => /\n\s*\n\s*\n/.test(source(name).replace(/[ \t]+\n/g, "\n")));
    assert.deepEqual(doubled, []);
});

test("layout: the code layout table in the README has one row per module, and no other", () => {
    const rows = [...source("README.md").matchAll(/^\| `([\w-]+\.mjs)` \|/gm)].map((m) => m[1]).sort();
    assert.deepEqual(rows, [...PRODUCTION, "testkit.mjs"].sort());
});

// The production modules of queue/ and mcp/, by their path from the top folder of the repository.
const TOP = join(HERE, "..");
const SHAPED = [
    ...PRODUCTION.map((name) => `queue/${name}`),
    ...MCP_CODE.filter((name) => !name.endsWith(".test.mjs") && !name.endsWith("/testkit.mjs")),
].sort();
const shapedSource = (path) => readFileSync(join(TOP, path), "utf8");
const STATIC_IMPORT = /^(?:import|export)\b[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|^import\s*["'](\.{1,2}\/[^"']+)["']/gm;

/** The modules a module imports with a static relative import or re-export, by their path from the top folder. */
function staticImports(path, text) {
    const folder = path.split("/").slice(0, -1);
    return [...code(text).matchAll(STATIC_IMPORT)].map((hit) => {
        const parts = [...folder];
        for (const part of (hit[1] ?? hit[2]).split("/")) {
            if (part === "..") parts.pop();
            else if (part !== ".") parts.push(part);
        }
        return parts.join("/");
    });
}

/** One import cycle of the graph ({ module: [modules it imports] }), as "a.mjs → b.mjs → a.mjs", or null when there
 *  is none. Modules and imports are walked in sorted order, so the same graph always names the same cycle. */
function findCycle(graph) {
    const done = new Set();
    const walk = (node, trail) => {
        if (trail.includes(node)) return [...trail.slice(trail.indexOf(node)), node].join(" → ");
        if (done.has(node)) return null;
        for (const next of [...(graph[node] ?? [])].sort()) {
            const cycle = walk(next, [...trail, node]);
            if (cycle) return cycle;
        }
        done.add(node);
        return null;
    };
    for (const node of Object.keys(graph).sort()) {
        const cycle = walk(node, []);
        if (cycle) return cycle;
    }
    return null;
}

test("layout: the production modules of queue/ and mcp/ import each other in no cycle", () => {
    assert.equal(SHAPED.includes("queue/run.mjs") && SHAPED.includes("mcp/tools.mjs"), true);
    assert.equal(SHAPED.some((path) => path.endsWith(".test.mjs") || path.endsWith("testkit.mjs")), false);
    const graph = Object.fromEntries(SHAPED.map((path) => [path, staticImports(path, shapedSource(path))]));
    assert.deepEqual(graph["mcp/tasks.mjs"], ["mcp/tools.mjs"]);
    const cycle = findCycle(graph);
    assert.equal(cycle, null, `import cycle: ${cycle}`);
});

test("layout: the cycle check finds a made-up cycle, and none in a graph without one", () => {
    const text = 'import { a } from "./a.mjs";\nimport {\n    b,\n} from "../queue/b.mjs";\nimport "./c.mjs";\n'
        + '// import { d } from "./d.mjs";\nconst e = await import("./e.mjs");\n';
    assert.deepEqual(staticImports("mcp/x.mjs", text), ["mcp/a.mjs", "queue/b.mjs", "mcp/c.mjs"]);
    assert.equal(findCycle({ "a.mjs": ["b.mjs"], "b.mjs": ["c.mjs"], "c.mjs": ["a.mjs"], "d.mjs": ["a.mjs"] }),
        "a.mjs → b.mjs → c.mjs → a.mjs");
    assert.equal(findCycle({ "a.mjs": ["b.mjs"], "b.mjs": ["a.mjs"] }), "a.mjs → b.mjs → a.mjs");
    assert.equal(findCycle({ "a.mjs": ["b.mjs", "c.mjs"], "b.mjs": ["c.mjs"], "c.mjs": [], "d.mjs": ["a.mjs"] }), null);
});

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
    "queue/layout.test.mjs": 402,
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
