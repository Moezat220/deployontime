// What a release prints: secrets in commands, URLs and headers are hidden, and the job's stderr lines are printable.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./release.testkit.mjs";

const { REDACTED, redactArgs, redactedCommand } = await import("./redact.mjs");
const { say: releaseSay } = await import("./release-job.mjs");

/** A user and password pair, and an Authorization value, built at run time so no file holds a credential shape. */
const userinfo = (...parts) => parts.join(":"), bearer = (value) => ["Bearer", value].join(" ");

test("redaction: values after token, key, secret, password and auth flags, in both spellings, and NAME=value words", () => {
    const words = ["deploy", "--token", "t1", "--api-key=k1", "--Secret", "s1", "--password=p1", "--auth", "a1", "DEPLOY_TOKEN=t2", "--name", "web", "x=1"];
    assert.deepEqual(redactArgs(words), [
        "deploy", "--token", REDACTED, `--api-key=${REDACTED}`, "--Secret", REDACTED, `--password=${REDACTED}`, "--auth", REDACTED,
        `DEPLOY_TOKEN=${REDACTED}`, "--name", "web", "x=1",
    ]);
    assert.equal(redactedCommand(["npm", "run", "deploy"]), "npm run deploy");
    assert.equal(redactedCommand(["d", "--token"]), "d --token");
});

test("redaction: URL user info, Authorization and Cookie headers, Bearer, -t, the wider names, and each part of a shell string", () => {
    const cases = [
        [["curl", `https://${userinfo("deployer", "pw1")}@example.test/hook`], ["curl", `https://${REDACTED}@example.test/hook`]],
        [["curl", "-H", `Authorization: ${bearer("abc1")}`], ["curl", "-H", `Authorization: ${REDACTED}`]],
        [["curl", "-H", "Cookie: sid=abc2; theme=dark"], ["curl", "-H", `Cookie: ${REDACTED}`]],
        [["curl", "-H", "Authorization:", "Basic abc3"], ["curl", "-H", "Authorization:", REDACTED]],
        [["tool", "Bearer", "abc4"], ["tool", "Bearer", REDACTED]],
        [["tool", "-t", "abc5", "--name", "web"], ["tool", "-t", REDACTED, "--name", "web"]],
        [["tool", "--pass", "p", "--bearer=b", "--credential", "c", "--cookie", "k", "--session=s", "SESSION_ID=i"],
            ["tool", "--pass", REDACTED, `--bearer=${REDACTED}`, "--credential", REDACTED, "--cookie", REDACTED, `--session=${REDACTED}`,
                `SESSION_ID=${REDACTED}`]],
        [["sh", "-c", "deploy --token abc6 --region eu"], ["sh", "-c", `deploy --token ${REDACTED} --region eu`]],
        [["sh", "-c", "DEPLOY_KEY=abc7 deploy --api-key=abc8"], ["sh", "-c", `DEPLOY_KEY=${REDACTED} deploy --api-key=${REDACTED}`]],
        [["sh", "-c", `curl -H 'Authorization: ${bearer("abc9")}' https://${userinfo("u", "abc10")}@example.test`],
            ["sh", "-c", `curl -H 'Authorization: ${REDACTED}' https://${REDACTED}@example.test`]],
    ];
    for (const [words, want] of cases) assert.deepEqual(redactArgs(words), want, words.join(" "));
    assert.equal(redactedCommand(["npm", "run", "deploy", "--", "--region", "eu"]), "npm run deploy -- --region eu");
});

test("redaction: -u and --user hide the password, -p and --password the value, and headers named like a key, token, secret or auth", () => {
    const cases = [
        [["curl", "-u", userinfo("deployer", "pw1"), "https://example.test"], ["curl", "-u", userinfo("deployer", REDACTED), "https://example.test"]],
        [["curl", "--user", userinfo("deployer", "pw2")], ["curl", "--user", userinfo("deployer", REDACTED)]],
        [["curl", `--user=${userinfo("deployer", "pw3")}`], ["curl", `--user=${userinfo("deployer", REDACTED)}`]],
        [["curl", "--user", "deployer"], ["curl", "--user", "deployer"]],
        [["db", "-p", "pw4", "--name", "web"], ["db", "-p", REDACTED, "--name", "web"]],
        [["db", "--password", "pw5"], ["db", "--password", REDACTED]],
        [["db", "--password=pw6"], ["db", `--password=${REDACTED}`]],
        [["curl", "-H", "X-Api-Key: k1"], ["curl", "-H", `X-Api-Key: ${REDACTED}`]],
        [["curl", "-H", "x-auth-token:k2"], ["curl", "-H", `x-auth-token:${REDACTED}`]],
        [["curl", "-H", "X-Client-Secret: k3"], ["curl", "-H", `X-Client-Secret: ${REDACTED}`]],
        [["curl", "-H", "X-Upstream-Auth: k4"], ["curl", "-H", `X-Upstream-Auth: ${REDACTED}`]],
        [["curl", "-H", "X-Api-Key:", "k5"], ["curl", "-H", "X-Api-Key:", REDACTED]],
        [["sh", "-c", `curl -u ${userinfo("ops", "pw7")} -H 'X-Api-Key: k6' https://example.test`],
            ["sh", "-c", `curl -u ${userinfo("ops", REDACTED)} -H 'X-Api-Key: ${REDACTED}' https://example.test`]],
    ];
    for (const [words, want] of cases) assert.deepEqual(redactArgs(words), want, words.join(" "));
    assert.equal(redactedCommand(["curl", "-H", "Accept: application/json", "https://example.test"]),
        "curl -H \"Accept: application/json\" https://example.test");
});

test("release job: its stderr lines go through printable(), so a check label cannot move the cursor or set a title", () => {
    const written = [];
    const write = process.stderr.write;
    process.stderr.write = (text) => written.push(String(text));
    try {
        releaseSay('release: check "shop: tests\u001b[2J\u001b]0;owned\u0007\u202e": npm test');
    } finally {
        process.stderr.write = write;
    }
    assert.deepEqual(written, ['dotime-queue: release: check "shop: tests[2J]0;owned": npm test\n']);
});
