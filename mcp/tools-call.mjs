// What every MCP queue tool shares at its edges: the check of its arguments and its folder, its two kinds of error,
// the patterns a label must fit, and the printable shape of its result.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { oneLine, printable } from "../queue/redact.mjs";

// A usage error is the one end of dotime-queue run that writes no journal line (see queue/README.md, Exit codes).
export const USAGE_EXIT = 2;
export const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// "<project>: <task>": the project part is what the queue reads as the project, up to 40 characters before the colon.
export const LABEL_RE = /^[^:\s][^:]{0,39}:\s*\S/;

export const isPlain = (x) => !!x && typeof x === "object" && !Array.isArray(x);

const TYPES = {
    string: (v) => typeof v === "string",
    integer: (v) => Number.isInteger(v),
    number: (v) => typeof v === "number" && Number.isFinite(v),
    boolean: (v) => typeof v === "boolean",
    array: Array.isArray,
};

/** The problems of one value against a schema of the small subset the tools use, each a short sentence. */
function problemsOf(name, value, schema) {
    if (!TYPES[schema.type](value)) {
        const a = schema.type === "array" ? "an array" : schema.type === "integer" ? "a whole number" : `a ${schema.type}`;
        return [`${name} must be ${a}${schema.type === "array" && schema.items ? ` of ${schema.items.type}s` : ""}`];
    }
    const out = [];
    if (schema.enum && !schema.enum.includes(value)) out.push(`${name} must be one of ${schema.enum.join(", ")}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) {
        out.push(schema.minLength === 1 ? `${name} must not be empty` : `${name} must have at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${name} must have at most ${schema.maxLength} characters`);
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${name} must be at least ${schema.minimum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) out.push(`${name} must be above ${schema.exclusiveMinimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${name} must be at most ${schema.maximum}`);
    if (schema.type === "array") {
        if (value.length < (schema.minItems ?? 0)) out.push(`${name} must have at least ${schema.minItems} item${schema.minItems > 1 ? "s" : ""}`);
        if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${name} must have at most ${schema.maxItems} items`);
        if (schema.items) {
            const bad = value.findIndex((item) => problemsOf("", item, schema.items).length);
            if (bad >= 0) out.push(`${name}[${bad}]: ${problemsOf("item", value[bad], schema.items).join("; ")}`);
        }
    }
    return out;
}

/** The problems of a tool's arguments against its input schema: unknown names, missing ones, and values that do not
 *  fit. An empty list means they fit. */
export function argumentProblems(args, schema) {
    const out = [];
    for (const name of Object.keys(args)) if (!Object.hasOwn(schema.properties, name)) out.push(`unknown argument ${JSON.stringify(name)}`);
    for (const name of schema.required ?? []) if (args[name] === undefined) out.push(`${name} is required`);
    for (const [name, property] of Object.entries(schema.properties)) {
        if (args[name] !== undefined) out.push(...problemsOf(name, args[name], property));
    }
    return out;
}

export class ArgumentError extends Error {}
export class Refusal extends Error {}
export const fail = (message) => { throw new ArgumentError(message); };
export const refuse = (message) => { throw new Refusal(message); };

/** The folder a tool works in: an absolute path to an existing folder, given as its real path, or the server's own
 *  folder when none is given. */
export function folderOf(given, ctx) {
    if (given === undefined) {
        try { return realpathSync(ctx.cwd()); } catch { fail("the server's own folder was removed; give cwd"); }
    }
    if (given.includes("\u0000")) fail("cwd must not contain a NUL character");
    if (!isAbsolute(given)) fail(`cwd must be an absolute path, got ${JSON.stringify(given)}`);
    let stat;
    try { stat = statSync(given); } catch { fail(`cwd does not exist: ${given}`); }
    if (!stat.isDirectory()) fail(`cwd is not a folder: ${given}`);
    return realpathSync(given);
}

// Every string of a result, its text and each string in its structured part, as printable() leaves it: a job's
// output and a label may hold control characters, which must not reach the agent that reads the result.
// A label, and each line of a report built from stored rows, is also made one line with oneLine(): a label with a line
// break in an old journal row or slot file must not show a line that looks like the queue's own.
const ONE_LINE_KEYS = new Set(["label", "lines", "text", "warning"]);
const printableDeep = (value, key = null) => {
    if (typeof value === "string") return ONE_LINE_KEYS.has(key) ? oneLine(value) : printable(value);
    if (Array.isArray(value)) return value.map((item) => printableDeep(item, key === "lines" ? key : null));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, printableDeep(inner, name)]));
    return value;
};
export const oneLines = (lines) => lines.map(oneLine);
export const result = (lines, structured) => ({ text: printable(lines.join("\n")), structured: printableDeep(structured) });
