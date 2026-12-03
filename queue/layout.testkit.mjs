// What the layout checks share: the modules of queue/ and mcp/ by kind, their text, and their code with the comments
// taken out. Test helpers (this file, testkit.mjs and any other *testkit.mjs) are no production modules.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = fileURLToPath(new URL(".", import.meta.url));
export const PRODUCTION = readdirSync(HERE)
    .filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs") && !name.endsWith("testkit.mjs"));

// The code of the MCP server, its tests among it, by its path from the top folder of the repository.
export const MCP = fileURLToPath(new URL("../mcp/", import.meta.url));
export const MCP_CODE = readdirSync(MCP).filter((name) => name.endsWith(".mjs")).map((name) => `mcp/${name}`);
export const source = (name) => readFileSync(join(HERE, name), "utf8");

// Comments may name the functions; only code counts.
export const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

// The production modules of queue/ and mcp/, by their path from the top folder of the repository.
export const TOP = join(HERE, "..");
export const SHAPED = [
    ...PRODUCTION.map((name) => `queue/${name}`),
    ...MCP_CODE.filter((name) => !name.endsWith(".test.mjs") && !name.endsWith("testkit.mjs")),
].sort();
export const shapedSource = (path) => readFileSync(join(TOP, path), "utf8");
