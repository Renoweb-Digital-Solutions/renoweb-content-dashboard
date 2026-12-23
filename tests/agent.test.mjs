import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentError,
  authenticateAgent,
  generateKey,
  hashKey,
  idempotencyKey,
  inlineImageUrls,
  readJson,
  sanitizeContent,
  structuredData,
  submissionId,
  validateSubmission,
} from "../lib/agent/core.mjs";

const authors = {
  "gourab-majumder": { id: "gourab-majumder", name: "Gourab Majumder" },
  "adittya-sen-gupta": { id: "adittya-sen-gupta", name: "Adittya Sen Gupta" },
};
const body = {
  title: "Ten Technical SEO Fixes",
  category: "SEO",
  excerpt: "Short summary.",
  content: `<p>${"Real words here. ".repeat(10)}</p>`,
  authorId: "gourab-majumder",
  coAuthorId: "adittya-sen-gupta",
  publishDate: "2026-12-24",
  tags: ["seo", "seo", "web"],
};

async function rejects(promise, status, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AgentError, error);
    assert.equal(error.status, status);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}
const throws = (fn, status, pattern) => rejects(Promise.resolve().then(fn), status, pattern);

test("keys: generated keys authenticate; wrong, unknown and revoked keys do not", async () => {
  const { keyId, key, hash } = generateKey();
  assert.match(key, /^rwa_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.equal(hash, hashKey(key));
  const record = { name: "seo-agent", hash, active: true, scopes: ["blogs:submit"], modules: ["renoweb"] };
  const loadKey = async (id) => (id === keyId ? record : null);

  const agent = await authenticateAgent({ header: `Bearer ${key}`, loadKey, scope: "blogs:submit", moduleId: "renoweb" });
  assert.deepEqual(agent, { keyId, name: "seo-agent", scopes: ["blogs:submit"], modules: ["renoweb"] });

  const forged = key.slice(0, -1) + (key.endsWith("A") ? "B" : "A");
  await rejects(authenticateAgent({ header: `Bearer ${forged}`, loadKey }), 401);
  await rejects(authenticateAgent({ header: `Bearer ${generateKey().key}`, loadKey }), 401);
  await rejects(authenticateAgent({ header: key, loadKey }), 401, /Bearer/);
  await rejects(authenticateAgent({ header: null, loadKey }), 401);
  await rejects(authenticateAgent({ header: `Bearer ${key}`, loadKey: async () => ({ ...record, active: false }) }), 401);
  await rejects(authenticateAgent({ header: `Bearer ${key}`, loadKey, moduleId: "flawdits" }), 403, /flawdits/);
  await rejects(authenticateAgent({ header: `Bearer ${key}`, loadKey, scope: "blogs:publish" }), 403);
});

test("validation: a good submission is normalised", () => {
  const { slug, post } = validateSubmission(body, { authors });
  assert.equal(slug, "ten-technical-seo-fixes");
  assert.equal(post.author.name, "Gourab Majumder");
  assert.equal(post.coAuthor.name, "Adittya Sen Gupta");
  assert.deepEqual(post.tags, ["seo", "web"]);
  assert.equal(post.readTime, "1 min read");
  assert.equal(post.featured, false);
  assert.equal(submissionId("renoweb", slug), "renoweb__ten-technical-seo-fixes");
});

test("validation: bad input is refused with a message the agent can act on", async () => {
  await throws(() => validateSubmission({ ...body, authorId: "nobody" }, { authors }), 422, /meta/);
  await throws(() => validateSubmission({ ...body, coAuthorId: body.authorId }, { authors }), 422, /differ/);
  await throws(() => validateSubmission({ ...body, category: "Cooking" }, { authors }), 422, /one of/);
  await throws(() => validateSubmission({ ...body, content: "<p>too short</p>" }, { authors }), 422);
  await throws(() => validateSubmission({ ...body, publishDate: "2026-02-30" }, { authors }), 422, /YYYY-MM-DD/);
  await throws(() => validateSubmission({ ...body, featured: true }, { authors }), 422, /Unknown field/);
  await throws(() => validateSubmission({ ...body, bannerImageUrl: "http://x.test/a.png" }, { authors }), 422, /https/);
  await throws(() => validateSubmission({ ...body, title: "a\nb" }, { authors }), 422);
});

test("validation: PATCH keeps omitted fields and the fixed slug", () => {
  const { post: current } = validateSubmission(body, { authors });
  const { slug, post } = validateSubmission(
    { title: "New title", coAuthorId: null },
    { authors, current, slug: "ten-technical-seo-fixes" },
  );
  assert.equal(slug, "ten-technical-seo-fixes");
  assert.equal(post.title, "New title");
  assert.equal(post.excerpt, current.excerpt);
  assert.equal(post.coAuthor, null);
  assert.equal(post.author.id, "gourab-majumder");
});

test("sanitising: scripts, handlers and unsafe links are removed", () => {
  const html = sanitizeContent(
    '<h1>T</h1><p onclick="x()">Hi<script>alert(1)</script></p><a href="javascript:alert(1)">x</a>' +
      '<a href="https://ok.test" target="_blank">ok</a><img src="http://insecure.test/a.png"><img src="https://cdn.test/b.png" onerror="x()">' +
      '<iframe src="https://evil.test"></iframe><p style="color:red">s</p>',
  );
  assert.doesNotMatch(html, /script|onclick|onerror|javascript:|iframe|style=|<h1/);
  assert.match(html, /<h2>T<\/h2>/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.deepEqual(inlineImageUrls(html), ["https://cdn.test/b.png"]);
});

test("structured data: must be JSON and cannot break out of a script tag", async () => {
  const text = structuredData('{"@type":"Article","name":"</script><script>alert(1)</script>"}');
  assert.doesNotMatch(text, /<\/script>/);
  assert.equal(JSON.parse(text).name, "</script><script>alert(1)</script>");
  await throws(() => structuredData("{not json"), 422);
});

test("http helpers: body type, size and idempotency key", async () => {
  const post = (data, headers = {}) =>
    new Request("http://localhost/x", { method: "POST", body: data, headers: { "content-type": "application/json", ...headers } });
  assert.deepEqual(await readJson(post('{"a":1}')), { a: 1 });
  await rejects(readJson(post("{", {})), 400);
  await rejects(readJson(post("x".repeat(50), {}), 10), 413);
  await rejects(readJson(new Request("http://localhost/x", { method: "POST", body: "{}", headers: { "content-type": "text/plain" } })), 415);
  assert.equal(idempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "post-123456" } })), "post-123456");
  assert.equal(idempotencyKey(new Request("http://localhost")), null);
  await throws(() => idempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "bad key" } })), 400);
});
