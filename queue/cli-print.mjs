// How the dotime-queue commands print: one line to stderr with the command's name, or one line to stdout. Its own
// module because every command module prints through the same two functions.
import { printable } from "./redact.mjs";

// Everything the commands print goes through printable(): a label, a command or a job's line may hold another
// program's words, and their control characters must not reach the terminal of the agent that reads them. A report
// line built from stored rows (status, passed, history, flaky, reasons) also goes through oneLine(), so a label with a
// line break in an old journal row or slot file stays on the one line it belongs to.
export const say = (text) => process.stderr.write(`dotime-queue: ${printable(text)}\n`);
export const out = (text = "") => console.log(printable(text));
