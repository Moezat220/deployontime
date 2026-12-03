// The review line: the changed files whose path names a sign-in, payment, upload or secrets word, and how a path
// is split into parts. It never changes the exit code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeKey, leak, scan } from "./security-scan.testkit.mjs";

const { REVIEW_CAP, reviewPath } = await import("./security-scan.mjs");

test("scan: a review line names the changed files with a sign-in, payment, upload or secrets word, up to 10", () => {
    const base = "a".repeat(40);
    const files = { base: ["src/auth/guard.js", "README.md"], staged: ["web/sign-in.tsx"], untracked: ["api/upload_handler.py"] };
    const got = scan([`--base=${base}`], { files });
    assert.ok(got.lines.includes("review: 3 changed files touch sign-in, payment, upload or secrets code: api/upload_handler.py, "
        + "src/auth/guard.js, web/sign-in.tsx"), got.lines.join("\n"));
    assert.equal(got.summary.security.review, 3);
    assert.equal(got.exit, 0);
    const one = scan([], { files: { unstaged: ["lib/Billing.rb"] } });
    assert.ok(one.lines.includes("review: 1 changed file touches sign-in, payment, upload or secrets code: lib/Billing.rb"));
    const many = Array.from({ length: REVIEW_CAP + 3 }, (_, i) => `hooks/webhook-${String(i).padStart(2, "0")}.js`);
    const capped = scan([`--base=${base}`], { files: { base: many } }).lines.find((l) => l.startsWith("review:"));
    assert.equal(capped, `review: 13 changed files touch sign-in, payment, upload or secrets code: ${many.slice(0, REVIEW_CAP).join(", ")}, and 3 more`);
    // None: no line and nothing in the journal.
    const none = scan([`--base=${base}`], { files: { base: ["src/app.js"] } });
    assert.equal(none.lines.some((l) => l.startsWith("review:")), false);
    assert.equal(none.summary.security.review, undefined);
});

test("reviewPath: whole path parts split at / . _ -, any case, a plural s, and two parts joined", () => {
    const yes = [
        "src/auth/x.js", "Login.tsx", "web/sign-in/page.tsx", "log_in.py", "SignIn.vue", "app/session.go", "password-reset.md",
        "etc/passwd", "tokens.json", "OAuth/cb.ts", "jwt.rs", "crypto/aes.c", "secrets.yaml", "credentials.ts", "permissions.py",
        "roles.sql", "admin/index.html", "Payments/Card.ts", "billing.rb", "checkout.js", "stripe_client.py", "invoice.pdf.tmpl",
        "uploads/a.txt", "webhook.go",
    ];
    const no = ["author.txt", "README.md", "rolex.txt", "src/authority.js", "tokenizer.c", "uploader.js", "signal/in.txt", "a/sign/x/in"];
    for (const path of yes) assert.equal(reviewPath(path), true, path);
    for (const path of no) assert.equal(reviewPath(path), false, path);
});

test("scan: the review line never changes the exit code", () => {
    const files = { untracked: ["auth/keys.txt", "payment.js"] };
    assert.equal(scan([], { files }).exit, 0);
    assert.equal(scan([], { files, tools: { gitleaks: { history: [leak(fakeKey())] } } }).exit, 1);
    assert.equal(scan([], { files, tools: { gitleaks: false } }).exit, 4);
    assert.ok(scan([], { files }).lines.some((l) => l.startsWith("review: 2 changed files")));
});

test("reviewPath: a capital letter starts a new part, so camelCase and PascalCase names match", () => {
    for (const path of ["src/authService.js", "web/PaymentForm.tsx", "OAuthClient.ts", "lib/userSessions.go", "api/fileUpload.ts", "SignInPage.tsx"]) {
        assert.equal(reviewPath(path), true, path);
    }
    for (const path of ["src/AuthorList.tsx", "tokenizerCore.c", "RolexWatch.ts", "uploaderQueue.js"]) assert.equal(reviewPath(path), false, path);
});
