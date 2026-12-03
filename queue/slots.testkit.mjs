// What the slots tests share: a state folder of their own, fresh slot and ticket folders, a reader of a slot or
// ticket file, and a check that takes every pid as alive.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isolateProcess, tempDir } from "./testkit.mjs";

isolateProcess("slots");

export const MINUTE = 60_000;
export const newDirs = () => { const home = tempDir("slots"); return { slots: join(home, "slots"), waitingLine: join(home, "line") }; };
export const allAlive = () => true;
export const read = (file) => JSON.parse(readFileSync(file, "utf8"));
