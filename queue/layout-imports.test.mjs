// The production modules import each other in no cycle; the cycle finder is checked on made-up graphs too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { code, SHAPED, shapedSource } from "./layout.testkit.mjs";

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
