// queue_status: the status lines with their counts, and the slot counts from the settings file and the CPU budget.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asCores, asPlatform } from "../queue/testkit.mjs";
import { MODERN_META, sandbox, startServer } from "./server.testkit.mjs";

const { createServer } = await import("./server.mjs");
const { realToolDeps } = await import("./tools.mjs");
const { capacityOf, loadSettings, paths } = await import("../queue/settings.mjs");

// ---- the tools ----

test("queue_status: the status lines, with the counts as fields", async () => {
    const box = sandbox({ slots: 2 });
    const server = startServer(box);
    const status = await server.call("queue_status", {});
    assert.equal(status.isError, false);
    const lines = ["slots: 0 of 2 taken, 0 waiting; 2, set in settings", "gate: open"];
    assert.equal(status.content[0].text, lines.join("\n"));
    assert.deepEqual(status.structuredContent, {
        slots: 2, base: 2, max: 2, source: "slots", taken: 0, waiting: 0, gateOpen: true, gate: null, running: [], line: [], lines,
    });
    await server.close();
});

test("queue_status: base, max and source follow the settings file, and the CPU budget when it sets neither", async () => {
    // The server is started as a computer with a set core count and no control group, so the answers do not depend
    // on the one that runs the test.
    const under2 = "1, the CPU budget is 1 CPU, under 2; set slots in config.json for more";
    const cases = [
        [{ slots: 3, maxSlots: 6 }, 8, { base: 3, max: 6, source: "maxSlots" }, "up to 6 while the CPU has room (maxSlots set in settings)"],
        [{ slots: 3, maxSlots: 6 }, 1, { base: 3, max: 6, source: "maxSlots" }, "up to 6 while the CPU has room (maxSlots set in settings)"],
        [{}, 8, { base: 2, max: 4, source: "cores" }, "up to 4 while the CPU has room (half of 8 cores)"],
        [{}, 4, { base: 2, max: 2, source: "cores" }, "2, this computer has 4 cores"],
        [{}, 1, { base: 1, max: 1, source: "cores" }, under2],
        [{ slots: 2 }, 1, { base: 2, max: 2, source: "slots" }, "2, set in settings"],
        [{ maxSlots: 1 }, 1, { base: 1, max: 1, source: "maxSlots" }, "1, set in settings"],
        [{ maxSlots: 3 }, 1, { base: 1, max: 3, source: "maxSlots" }, "up to 3 while the CPU has room (maxSlots set in settings)"],
    ];
    for (const [config, cores, fields, reason] of cases) {
        const box = sandbox(config);
        const server = startServer(box, { nodeArgs: [...asPlatform("darwin"), ...asCores(cores)] });
        const { structuredContent: got } = await server.call("queue_status", {});
        const name = `${JSON.stringify(config)} on ${cores} cores`;
        assert.deepEqual({ slots: got.slots, base: got.base, max: got.max, source: got.source }, { slots: fields.base, ...fields }, name);
        assert.equal(got.lines[0], `slots: 0 of ${fields.base} taken, 0 waiting; ${reason}`, name);
        await server.close();
        assert.equal(server.stderr(), "", name);
    }
});

test("queue_status: a CPU limit of the control group under 2 CPUs gives the 1 slot, whatever the cores", () => {
    const box = sandbox();
    const settings = loadSettings(box.env, { warn: assert.fail });
    const status = (cores, cpuLimit) => {
        const context = () => ({
            settings, files: paths(box.env), tz: "UTC", ...realToolDeps(box.env), capacity: capacityOf(settings, cores, cpuLimit),
        });
        const reply = createServer({ context }).handleLine(JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "queue_status", arguments: {}, _meta: MODERN_META },
        }));
        const got = reply.result.structuredContent;
        return [{ slots: got.slots, base: got.base, max: got.max, source: got.source }, got.lines[0], reply.result.content[0].text.split("\n")[0]];
    };
    const small = "slots: 0 of 1 taken, 0 waiting; 1, the CPU budget is 1.5 CPUs, under 2; set slots in config.json for more";
    assert.deepEqual(status(64, 1.5), [{ slots: 1, base: 1, max: 1, source: "cores" }, small, small]);
    const usual = "slots: 0 of 2 taken, 0 waiting; up to 32 while the CPU has room (half of 64 cores)";
    assert.deepEqual(status(64, 2), [{ slots: 2, base: 2, max: 32, source: "cores" }, usual, usual]);
    assert.deepEqual(status(64, null), [{ slots: 2, base: 2, max: 32, source: "cores" }, usual, usual]);
});
