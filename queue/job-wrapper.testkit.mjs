// What the job wrapper tests share: a state folder of their own and the path of the real wrapper script.
import { fileURLToPath } from "node:url";
import { isolateProcess } from "./testkit.mjs";

export const HOME = isolateProcess("job-wrapper");
export const WRAPPER = fileURLToPath(new URL("./job-wrapper.mjs", import.meta.url));
