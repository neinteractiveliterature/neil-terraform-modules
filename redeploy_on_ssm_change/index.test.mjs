// Run from the repository root with: node --test
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { appJwt, findTarget, redeploy } from "./index.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" }, // the format GitHub issues
  publicKeyEncoding: { type: "spki", format: "pem" },
});

test("signs a JWT that GitHub can verify", () => {
  const [header, payload, signature] = appJwt("abc", privateKey, 1_000_000_000).split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url"));
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "abc" });
});

test("matches a parameter to the app that owns its path", () => {
  const targets = { "/rotator/production/": "rotator" };
  assert.equal(findTarget(targets, "/rotator/production/DATABASE_URL"), "rotator");
  assert.equal(findTarget(targets, "/rotator/staging/DATABASE_URL"), undefined);
});

function fakeGitHub(replies) {
  const requests = [];
  const fetch = async (url, { method, body }) => {
    const path = new URL(url).pathname;
    requests.push({ method, path, body: body && JSON.parse(body) });
    const [status, reply] = replies[path] ?? [404, { message: "Not Found" }];
    return new Response(reply && JSON.stringify(reply), { status });
  };
  return { fetch, requests };
}

const replies = {
  "/repos/org/app/installation": [200, { id: 7 }],
  "/app/installations/7/access_tokens": [201, { token: "t" }],
  "/repos/org/app/releases/latest": [200, { tag_name: "v1.2.3" }],
  "/repos/org/app/actions/workflows/release.yml/dispatches": [204, null],
};
const options = { appId: "abc", privateKey, repository: "org/app", workflow: "release.yml" };

test("runs the workflow on the latest release", async () => {
  const { fetch, requests } = fakeGitHub(replies);
  assert.equal(await redeploy({ ...options, fetch }), "v1.2.3");
  assert.deepEqual(requests.at(-1).body, { ref: "v1.2.3" });
});

test("runs the workflow on a fixed ref with inputs, without needing a release", async () => {
  const { fetch, requests } = fakeGitHub(replies);
  const inputs = { stage: "production" };
  assert.equal(await redeploy({ ...options, fetch, ref: "deployed-production", inputs }), "deployed-production");
  assert.deepEqual(requests.at(-1).body, { ref: "deployed-production", inputs });
  assert.ok(!requests.some((request) => request.path.endsWith("/releases/latest")));
});

test("fails loudly when there is no release to deploy", async () => {
  const { fetch } = fakeGitHub({ ...replies, "/repos/org/app/releases/latest": [404, { message: "Not Found" }] });
  await assert.rejects(redeploy({ ...options, fetch }), /releases\/latest failed with 404/);
});
