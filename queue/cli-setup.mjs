// The `setup` command: the changes to a project's agent files, the MCP settings and the health gate lines it prints.
// Its own module because it writes a project's files and never the state folder, unlike every other command.
import { blockText as gateText } from "./gate.mjs";
import { healthVerdict, readHealth } from "./health.mjs";
import { repoTop } from "./git.mjs";
import { opt } from "./args.mjs";
import { applyPlan, blockText, mcpLines, planFolder } from "./setup.mjs";
import { EXIT, roomHint } from "./run.mjs";
import { out, say } from "./cli-print.mjs";

/** The lines `setup` prints about the health gate: none while it is open, else why it is shut, that jobs wait until it
 *  opens, and the hint a waiting run prints for low memory or disk. settings: the settings in force; configFile: the
 *  file that sets them. read is the health reading; it is handed { limits, cpuSince: null }, as for `status`, and
 *  saves nothing. A reading or settings that fail give no lines. */
export function setupGateLines(settings, configFile, read = readHealth) {
    try {
        const health = healthVerdict(read({ limits: settings.health, cpuSince: null }), settings.health);
        if (health.ok) return [];
        const hint = roomHint(health.blocks, configFile);
        return [`health gate: shut now: ${gateText(health.blocks)}; jobs wait until it opens`, ...(hint ? [hint] : [])];
    } catch { return []; }
}

/** `setup`: shows, or with --write makes, the changes to the project's agent files, then with --mcp prints the MCP
 *  settings, and without it the lines of gate() about the health gate (see setupGateLines; none when gate is not
 *  given, and none when it throws). Without --cwd the project folder is the top folder of the git repository the
 *  current folder is in, or the current folder outside git. Exits 0 when done, 1 when a file cannot be read or
 *  written (nothing is written then, unless a write itself fails part way, which it names), 2 when the folder in
 *  --cwd does not exist. deps: { cwd, top, print, warn, writeFile, gate }. */
export function cmdSetup(args, {
    cwd = () => process.cwd(), top = repoTop, print = out, warn = say, writeFile, gate = () => [],
} = {}) {
    const write = args.includes("--write");
    const named = opt(args, "--cwd");
    let dir = named, where = "";
    if (dir === undefined) {
        try {
            dir = cwd();
        } catch {
            warn("the current folder was removed; run setup from a folder that exists, or name one with --cwd <dir>");
            return EXIT.usage;
        }
        const repo = top(dir);
        where = repo ? " (the top folder of the git repository)" : " (the current folder, which is not in git)";
        dir = repo ?? dir;
    }
    const plan = planFolder(dir);
    if (plan.error) {
        warn(`setup: ${plan.error}`);
        return plan.folder ? EXIT.usage : 1;
    }
    print(`setup: project folder ${plan.root}${where}`);
    const done = applyPlan(plan, { write, ...(writeFile ? { writeFile } : {}) });
    for (const line of done.lines) print(line);
    for (const line of plan.notes ?? []) print(line);
    if (done.error) {
        print(`changed: ${done.changed.join(", ") || "nothing"}`);
        warn(`setup: ${done.error}`);
        return 1;
    }
    if (write) print(`changed: ${done.changed.join(", ") || "nothing"}`);
    else {
        print("dry run: nothing was changed; add --write to make these changes. The block:");
        for (const line of blockText().split("\n")) print(line);
    }
    if (args.includes("--mcp")) for (const line of ["", ...mcpLines()]) print(line);
    else {
        let lines = [];
        try { lines = gate(); } catch { /* a gate that cannot be read says nothing */ }
        for (const line of lines) print(line);
    }
    return 0;
}
