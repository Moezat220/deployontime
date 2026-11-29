// The Linux readers run here on sample text, so they are tested on every machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tempDir } from "./testkit.mjs";
import {
    BOOT_ID_FILE, bootId, CGROUP_CPU_FILES, cgroupCpuLimit, parseCfsLimit, parseCpuMax, readCgroupFile,
    meminfoFreePct, meminfoSwapPct, parseBootId, parseMeminfo, parseStartTicks, POWER_SUPPLY_DIR, readBootId,
    readPowerSupplies, readText, startMarks, startTicks, supplyBattery,
} from "./linux.mjs";

const MEMINFO = [
    "MemTotal:       16303428 kB",
    "MemFree:          912004 kB",
    "MemAvailable:    4075857 kB",
    "Buffers:          402116 kB",
    "Cached:          3998120 kB",
    "SwapTotal:       4194300 kB",
    "SwapFree:        3145725 kB",
    "HugePages_Total:       0",
    "",
].join("\n");

test("readText: the file's text, and empty text for a file that is missing or is a folder", () => {
    const dir = tempDir("linux-read"), file = join(dir, "meminfo");
    writeFileSync(file, "MemTotal: 1 kB\n");
    assert.equal(readText(file), "MemTotal: 1 kB\n");
    assert.equal(readText(join(dir, "absent")), "");
    assert.equal(readText(dir), "");
});

test("parseMeminfo: one entry per field in kB, also for fields without a unit", () => {
    const fields = parseMeminfo(MEMINFO);
    assert.equal(fields.get("MemTotal"), 16_303_428);
    assert.equal(fields.get("MemAvailable"), 4_075_857);
    assert.equal(fields.get("HugePages_Total"), 0);
    assert.equal(parseMeminfo("").size, 0);
    assert.equal(parseMeminfo(undefined).size, 0);
    assert.equal(parseMeminfo("MemTotal: lots\n").size, 0);
});

test("meminfoFreePct: the available share as a whole percent, null without the two lines", () => {
    assert.equal(meminfoFreePct(parseMeminfo(MEMINFO)), 25);
    assert.equal(meminfoFreePct(parseMeminfo("MemTotal: 1000 kB\nMemAvailable: 0 kB\n")), 0);
    const oldKernel = parseMeminfo("MemTotal: 1000 kB\nMemFree: 500 kB\n");
    assert.equal(meminfoFreePct(oldKernel), null, "an old kernel without MemAvailable");
    assert.equal(meminfoFreePct(parseMeminfo("MemTotal: 0 kB\nMemAvailable: 0 kB\n")), null);
    assert.equal(meminfoFreePct(parseMeminfo("")), null);
    assert.equal(meminfoFreePct(parseMeminfo("MemTotal: 1000 kB\nMemAvailable: 1200 kB\n")), 100, "never above 100");
});

test("meminfoSwapPct: the share of swap in use, 0 without swap or without the lines", () => {
    assert.equal(meminfoSwapPct(parseMeminfo(MEMINFO)), 25);
    assert.equal(meminfoSwapPct(parseMeminfo("SwapTotal: 0 kB\nSwapFree: 0 kB\n")), 0);
    assert.equal(meminfoSwapPct(parseMeminfo("")), 0);
});

/** A made-up /sys/class/power_supply folder: { name: { file: text } }. */
function supplyDir(supplies) {
    const dir = tempDir("power-supply");
    for (const [name, files] of Object.entries(supplies)) {
        mkdirSync(join(dir, name));
        for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, name, file), `${text}\n`);
    }
    return dir;
}
const supply = (name, type, more = {}) => ({ name, type, scope: "", online: "", capacity: "", status: "", ...more });

test("readPowerSupplies: each supply with its files trimmed, missing files empty, in name order", () => {
    const dir = supplyDir({
        BAT0: { type: "Battery", capacity: "57", status: "Discharging" },
        AC: { type: "Mains", online: "0" },
        "hidpp_battery_0": { type: "Battery", scope: "Device", capacity: "80", status: "Discharging" },
    });
    assert.deepEqual(readPowerSupplies(dir), [
        supply("AC", "Mains", { online: "0" }),
        supply("BAT0", "Battery", { capacity: "57", status: "Discharging" }),
        supply("hidpp_battery_0", "Battery", { scope: "Device", capacity: "80", status: "Discharging" }),
    ]);
    assert.equal(POWER_SUPPLY_DIR, "/sys/class/power_supply");
});

test("readPowerSupplies: an empty list when the folder is missing or cannot be listed", () => {
    assert.deepEqual(readPowerSupplies(join(tempDir("power-supply"), "absent")), []);
    assert.deepEqual(readPowerSupplies("/sys/class/power_supply", { list: () => { throw new Error("EACCES"); } }), []);
});

test("supplyBattery: unplugged, charging, full, and plugged in but still draining", () => {
    const mains = (online) => supply("AC", "Mains", { online });
    const battery = (capacity, status) => supply("BAT0", "Battery", { capacity, status });
    const read = (online, capacity, status) => supplyBattery([mains(online), battery(capacity, status)]);
    assert.deepEqual(read("0", "37", "Discharging"), { onBattery: true, pct: 37, plugged: false });
    assert.deepEqual(read("1", "91", "Charging"), { onBattery: false, pct: 91, plugged: true });
    assert.deepEqual(read("1", "100", "Full"), { onBattery: false, pct: 100, plugged: true });
    assert.deepEqual(read("1", "80", "Not charging"), { onBattery: false, pct: 80, plugged: true });
    assert.deepEqual(read("1", "58", "Discharging"), { onBattery: true, pct: 58, plugged: true });
    assert.deepEqual(read("1", "70", "Unknown"), { onBattery: false, pct: 70, plugged: true });
    assert.deepEqual(read("0", "70", "Unknown"), { onBattery: true, pct: 70, plugged: false });
});

test("supplyBattery: without a charger folder the battery state alone decides", () => {
    const battery = (status) => supply("BAT1", "Battery", { capacity: "44", status });
    assert.deepEqual(supplyBattery([battery("Discharging")]), { onBattery: true, pct: 44, plugged: false });
    assert.deepEqual(supplyBattery([battery("Charging")]), { onBattery: false, pct: 44, plugged: true });
    assert.equal(supplyBattery([battery("Unknown")]), null, "a state that says nothing is unknown");
    assert.equal(supplyBattery([battery("")]), null);
});

test("supplyBattery: two batteries count as one, and a mouse or phone battery does not count", () => {
    const both = [
        supply("AC", "Mains", { online: "0" }),
        supply("BAT0", "Battery", { capacity: "20", status: "Unknown" }),
        supply("BAT1", "Battery", { capacity: "61", status: "Discharging" }),
    ];
    assert.deepEqual(supplyBattery(both), { onBattery: true, pct: 41, plugged: false });
    const mouse = supply("hidpp_battery_0", "Battery", { scope: "Device", capacity: "5", status: "Discharging" });
    assert.equal(supplyBattery([mouse]), null);
    assert.deepEqual(supplyBattery([supply("AC", "Mains", { online: "1" }), mouse]), null);
});

test("supplyBattery: null on a server or desktop without a battery, or with unreadable files", () => {
    assert.equal(supplyBattery([]), null);
    assert.equal(supplyBattery([supply("AC", "Mains", { online: "1" })]), null);
    assert.equal(supplyBattery([supply("BAT0", "Battery", { status: "Discharging" })]), null, "no charge level");
    assert.equal(supplyBattery([supply("BAT0", "Battery", { capacity: "lots", status: "Discharging" })]), null);
});

// A /proc/<pid>/stat line: pid, (name), state, then the numbers; field 22, starttime, is 98765 here.
const STAT_REST = "S 1 4101 4101 0 -1 4194560 2000 0 0 0 10 5 0 0 20 0 11 0 98765 1234567 2345 18446744073709551615";

test("parseStartTicks: field 22 counted from after the last parenthesis, whatever the program name holds", () => {
    assert.equal(parseStartTicks(`4101 (node) ${STAT_REST}\n`), 98765);
    assert.equal(parseStartTicks(`4102 (my tool) (v2) ${STAT_REST}`), 98765, "a name with spaces and \") (\"");
    assert.equal(parseStartTicks(`4103 (a)b) ${STAT_REST}`), 98765, "a name with a lone \")\"");
    assert.equal(parseStartTicks(""), null);
    assert.equal(parseStartTicks("4104 (node) S 1 4104"), null, "a line cut short");
    assert.equal(parseStartTicks(`4105 node ${STAT_REST}`), null, "no parenthesis");
    assert.equal(parseStartTicks(`4106 (node) ${STAT_REST.replace("98765", "-5")}`), null, "not a whole number");
});

test("startTicks: reads /proc/<pid>/stat on Linux only, and never for a pid that is not a whole number above 1", () => {
    const asked = [];
    const read = (file) => { asked.push(file); return `4101 (node) ${STAT_REST}`; };
    assert.equal(startTicks(4101, { platform: "linux", read }), 98765);
    assert.deepEqual(asked, ["/proc/4101/stat"]);
    assert.equal(startTicks(4101, { platform: "darwin", read }), null);
    for (const pid of [0, 1, -4101, 4.5, "4101", undefined]) assert.equal(startTicks(pid, { platform: "linux", read }), null, String(pid));
    assert.equal(startTicks(4101, { platform: "linux", read: () => "" }), null, "a pid that is gone");
    assert.equal(asked.length, 1);
});

test("startTicks: this process has a start in clock ticks that stays the same", { skip: process.platform !== "linux" && "/proc is Linux only" }, () => {
    const first = startTicks(process.pid);
    assert.equal(Number.isInteger(first) && first > 0, true, String(first));
    assert.equal(startTicks(process.pid), first);
});

const BOOT = "5f0c2a1e-7b3d-4e9a-8c61-2d4f6a8b0c1e";
test("parseBootId, readBootId: the boot id from /proc on Linux only, trimmed; anything else is none", () => {
    assert.equal(parseBootId(`${BOOT}\n`), BOOT);
    assert.equal(parseBootId(BOOT.toUpperCase()), BOOT);
    for (const text of ["", "\n", "not a boot id", undefined]) assert.equal(parseBootId(text), null, String(text));
    const asked = [];
    const read = (file) => { asked.push(file); return `${BOOT}\n`; };
    assert.equal(readBootId({ platform: "linux", read }), BOOT);
    assert.deepEqual(asked, [BOOT_ID_FILE]);
    assert.equal(readBootId({ platform: "darwin", read }), null);
    assert.equal(readBootId({ platform: "linux", read: () => "" }), null, "unreadable");
});

test("startMarks: ticks and the boot together, the boot left out when unread, nothing without ticks", () => {
    assert.deepEqual(startMarks(4101, { readTicks: () => 98_765, readBoot: () => BOOT }), { ticks: 98_765, boot: BOOT });
    assert.deepEqual(startMarks(4101, { readTicks: () => 98_765, readBoot: () => null }), { ticks: 98_765 });
    assert.deepEqual(startMarks(4101, { readTicks: () => null, readBoot: () => BOOT }), {}, "macOS: no ticks, so no boot either");
});

test("bootId: read once per process and the same every time; on Linux a real id", () => {
    const first = bootId();
    assert.equal(bootId(), first);
    if (process.platform === "linux") assert.match(String(first), /^[0-9a-f-]{36}$/);
    else assert.equal(first, null);
});

test("parseCpuMax: the CPUs of a cgroup version 2 cpu.max line; no limit, or text that is not one, is null", () => {
    assert.equal(parseCpuMax("150000 100000\n"), 1.5);
    assert.equal(parseCpuMax("200000 100000"), 2);
    assert.equal(parseCpuMax("50000 100000\n"), 0.5);
    assert.equal(parseCpuMax("max 100000\n"), null, "no limit");
    for (const text of ["", "\n", "150000", "150000 0", "150000 -100000", "-1 100000", "0 100000", "1.5 1", "abc 100000",
        "150000 100000 7", undefined]) {
        assert.equal(parseCpuMax(text), null, JSON.stringify(text));
    }
});

test("parseCfsLimit: the CPUs of cgroup version 1 quota and period files; quota -1, or text that is not one, is null", () => {
    assert.equal(parseCfsLimit("150000\n", "100000\n"), 1.5);
    assert.equal(parseCfsLimit("50000", "100000"), 0.5);
    assert.equal(parseCfsLimit("-1\n", "100000\n"), null, "no limit");
    for (const [quota, period] of [["150000", "0"], ["150000", "-100000"], ["150000", ""], ["", "100000"], ["x", "100000"],
        ["0", "100000"], ["150000", "1e5"]]) {
        assert.equal(parseCfsLimit(quota, period), null, `${quota} ${period}`);
    }
});

test("cgroupCpuLimit: the version 2 file first, else the version 1 files, on Linux only; anything unknown is no limit", () => {
    const { v2, v1Quota, v1Period } = CGROUP_CPU_FILES;
    assert.deepEqual([v2, v1Quota, v1Period],
        ["/sys/fs/cgroup/cpu.max", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "/sys/fs/cgroup/cpu/cpu.cfs_period_us"]);
    const reader = (files) => {
        const asked = [];
        return { asked, read: (file) => { asked.push(file); return files[file] ?? ""; } };
    };
    const limit = (files, platform = "linux") => {
        const r = reader(files);
        return { cpus: cgroupCpuLimit({ platform, read: r.read }), asked: r.asked };
    };
    assert.deepEqual(limit({ [v2]: "150000 100000\n" }), { cpus: 1.5, asked: [v2] });
    assert.deepEqual(limit({ [v2]: "max 100000\n", [v1Quota]: "50000", [v1Period]: "100000" }).cpus, null,
        "version 2 says no limit");
    assert.deepEqual(limit({ [v1Quota]: "150000\n", [v1Period]: "100000\n" }), { cpus: 1.5, asked: [v2, v1Quota, v1Period] });
    assert.equal(limit({ [v1Quota]: "-1\n", [v1Period]: "100000\n" }).cpus, null, "quota -1");
    assert.equal(limit({ [v2]: "not a limit" }).cpus, null, "malformed");
    assert.equal(limit({}).cpus, null, "no files");
    assert.deepEqual(limit({ [v2]: "50000 100000" }, "darwin"), { cpus: null, asked: [] }, "another platform reads nothing");
    assert.equal(cgroupCpuLimit({ platform: "linux", read: () => { throw new Error("EIO"); } }), null, "a reader that throws");
});

test("readCgroupFile: the text of a small regular file of any owner; a folder, a link, a large or missing file is empty", () => {
    const dir = tempDir("cgroup");
    writeFileSync(join(dir, "cpu.max"), "150000 100000\n");
    assert.equal(readCgroupFile(join(dir, "cpu.max")), "150000 100000\n");
    assert.equal(readCgroupFile(join(dir, "cpu.max"), { uid: 4_000_000 }), "150000 100000\n", "another user's file is read");
    writeFileSync(join(dir, "big"), "1".repeat(5000));
    mkdirSync(join(dir, "folder"));
    symlinkSync(join(dir, "cpu.max"), join(dir, "link"));
    for (const name of ["big", "folder", "link", "missing"]) assert.equal(readCgroupFile(join(dir, name)), "", name);
});
