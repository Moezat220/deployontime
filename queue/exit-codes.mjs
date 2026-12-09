// The two exit codes of dotime-queue that can be chosen: a check refused because it failed twice on unchanged code, and a
// job taken out by `dotime-queue cancel`. Its own module because the run, the cancel, the release, the MCP tool texts and
// the setup block must all name the same two codes.

/** The environment variable that picks the set of codes; only the value "rare" picks the rare set. */
export const EXIT_CODES_ENV = "DOTIME_EXIT_CODES";

/** The two sets. classic: small codes, which other programs use for their own errors too (a test runner may exit 3 on
 *  an internal error). rare: codes outside 1 to 5, outside 64 to 78, whose meanings sysexits.h fixes, and below 125,
 *  where the shell's own codes and the signals begin. */
export const EXIT_CODE_SETS = Object.freeze({
    classic: Object.freeze({ refused: 3, cancelled: 8 }),
    rare: Object.freeze({ refused: 111, cancelled: 112 }),
});

/** The set in force for an environment: the rare one when DOTIME_EXIT_CODES is "rare", the classic one for any other
 *  value and when it is not set. */
export function exitCodes(env = process.env) {
    return env[EXIT_CODES_ENV] === "rare" ? EXIT_CODE_SETS.rare : EXIT_CODE_SETS.classic;
}

/** The codes in force for this process, read once when it starts. */
export const { refused: REFUSED_EXIT, cancelled: CANCEL_EXIT } = exitCodes();
