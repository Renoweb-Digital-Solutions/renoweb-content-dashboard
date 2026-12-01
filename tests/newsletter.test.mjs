import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorizeNewsletterUser,
  digest,
  emailAddress,
  equalSecret,
  identifier,
  readBody,
  requireOrigin,
  signToken,
  trustedUrl,
  verifyToken,
} from "../lib/newsletter/security.mjs";
import { createNewsletterService } from "../lib/newsletter/service.mjs";
import { memoryDatabase } from "./newsletter-memory-db.mjs";

const KEY = "test-only-newsletter-secret-at-least-32-characters";
const TIME = Date.parse("2026-12-01T00:00:00Z");
const types = ["blogs", "projects", "case_studies", "research_hub"];
const record = {
  name: "Reader",
  email: "reader@example.com",
  company: "",
  phone: "",
  subscribedAt: "2026-01-01",
};
const signup = { ...record, name: "New Reader", moduleId: "renoweb" };
const content = {
  title: "Saved title",
  excerpt: "Saved excerpt",
  about_client: "Client",
  abstract: "Research",
  publishDate: "2026-01-01",
};
const batch = {
  moduleId: "renoweb",
  contentType: "blogs",
  contentId: "saved-post",
};

test("slow chunked uploads time out and cancel the body stream", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://cms.example.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  });
  await assert.rejects(readBody(request, "json", { timeoutMs: 5 }), {
    status: 408,
  });
  assert.equal(cancelled, true);
});

function fixture(seed = {}, overrides = {}) {
  const db = memoryDatabase(seed);
  let time = TIME;
  const mail = [];
  const options = {
    db,
    modules: {
      renoweb: { submodules: types },
      flawdits: { submodules: ["blogs", "case_studies"] },
    },
    config: {
      tokenSecret: KEY,
      cmsUrl: "https://cms.example.com",
      portfolioUrls: {
        renoweb: "https://www.example.com",
        flawdits: "https://flawdits.example.com",
      },
    },
    now: () => time,
    sendMail: async (message) => {
      mail.push(message);
    },
    loadContent: async () => content,
    ...overrides,
  };
  return {
    db,
    mail,
    service: createNewsletterService(options),
    advance: (ms) => {
      time += ms;
    },
  };
}

function tokenFrom(message, purpose) {
  const url = message.text.match(
    new RegExp(
      "https://[^\\s]+/api/newsletter/" + purpose + "\\?token=[^\\s]+",
    ),
  )[0];
  return new URL(url).searchParams.get("token");
}

test("validation rejects mailbox/header injection, path traversal, and untrusted URLs", () => {
  assert.equal(emailAddress("  READER@Example.COM  "), "reader@example.com");
  for (const value of [
    "a@example.com,b@example.com",
    "a@example.com\r\nBcc:b@example.com",
    {},
    "a..b@example.com",
    "a@localhost",
  ]) {
    assert.throws(() => emailAddress(value));
  }
  for (const value of ["../users", "users/admin", "a.b", [], "a?b", "a#b"])
    assert.throws(() => identifier(value));
  for (const value of [
    "javascript:alert(1)",
    "http://example.com",
    "https://x:y@example.com",
    "https://example.com/path",
    "https://example.com?x=1",
  ])
    assert.throws(() => trustedUrl(value));
  assert.equal(trustedUrl("http://localhost:3000"), "http://localhost:3000");
});

test("tokens reject tampering, wrong purpose, expiry, malformed input, and weak keys", () => {
  const token = signToken(
    { purpose: "confirm", exp: TIME + 1000, id: "reader" },
    KEY,
  );
  assert.equal(verifyToken(token, "confirm", KEY, TIME).id, "reader");
  for (const value of [
    token + ".extra",
    "invalid",
    token.replace(/.$/, "!"),
    token.split(".")[0] + ".fake",
  ]) {
    assert.throws(() => verifyToken(value, "confirm", KEY, TIME));
  }
  assert.throws(() => verifyToken(token, "unsubscribe", KEY, TIME));
  assert.throws(() => verifyToken(token, "confirm", KEY, TIME + 1000));
  assert.throws(() => signToken({}, "short"));
  assert.equal(equalSecret(undefined, KEY), false);
  assert.equal(equalSecret(KEY, KEY), true);
});

test("origin checks block missing, sibling-domain, and cross-site mutations", () => {
  for (const headers of [
    {},
    { origin: "https://evil.example.com" },
    { origin: "https://cms.example.com", "sec-fetch-site": "cross-site" },
  ]) {
    assert.throws(() =>
      requireOrigin(
        new Request("https://cms.example.com", { headers }),
        "https://cms.example.com",
      ),
    );
  }
  requireOrigin(
    new Request("https://cms.example.com", {
      headers: { origin: "https://cms.example.com" },
    }),
    "https://cms.example.com",
  );
});

test("bounded body reader rejects malformed, oversized, and wrong-type requests", async () => {
  const request = (body, type = "application/json") =>
    new Request("https://cms.example.com", {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
  assert.deepEqual(await readBody(request('{"name":"Reader"}')), {
    name: "Reader",
  });
  for (const body of ["[1]", "null", "broken"])
    await assert.rejects(readBody(request(body)), { status: 400 });
  await assert.rejects(readBody(request("{}", "text/plain")), { status: 415 });
  await assert.rejects(readBody(request("x".repeat(8193))), { status: 413 });
});

test("authorization rejects absent, forged, revoked, inactive, and unprivileged sessions", async () => {
  let revocationChecked = false;
  const auth = (user, cookie = "session") =>
    authorizeNewsletterUser({
      cookie,
      verifySession: async (_cookie, revoked) => {
        revocationChecked = revoked;
        return { uid: "editor" };
      },
      loadUser: async () => user,
    });
  await assert.rejects(auth({ active: true, role: "admin" }, null), {
    status: 401,
  });
  await assert.rejects(
    authorizeNewsletterUser({
      cookie: "forged",
      verifySession: async () => {
        throw new Error("revoked");
      },
      loadUser: async () => assert.fail(),
    }),
    { status: 401 },
  );
  for (const user of [
    null,
    { active: false, role: "admin" },
    { active: "true", role: "admin" },
    { active: true, role: "writer" },
    { active: true, permissions: { publishPosts: "true" } },
  ]) {
    await assert.rejects(auth(user), { status: 403 });
  }
  assert.equal(await auth({ active: true, role: "admin" }), "editor");
  assert.equal(
    await auth({ active: true, permissions: { publishPosts: true } }),
    "editor",
  );
  assert.equal(revocationChecked, true);
});

test("distributed limits admit only the budget under concurrent requests", async () => {
  const { service } = fixture();
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      service.rateLimit([{ key: "shared", limit: 5 }]),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    5,
  );
  assert.equal(
    results.filter((result) => result.reason?.status === 429).length,
    15,
  );
});

test("concurrent signup sends one confirmation and creates no subscriber until POST confirmation", async () => {
  const { service, db, mail } = fixture();
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      service.subscribe(signup, digest("client" + i)),
    ),
  );
  assert.equal(mail.length, 1);
  assert.equal((await service.list("renoweb")).data.length, 0);
  const token = tokenFrom(mail[0], "confirm");
  service.decodeLink(token, "confirm");
  assert.equal((await service.list("renoweb")).data.length, 0);
  await service.confirm(token);
  assert.equal((await service.list("renoweb")).data.length, 1);
  assert.equal(
    [...db.rows.keys()].filter((path) => path.startsWith("newsletterPending/"))
      .length,
    0,
  );
  await assert.rejects(service.confirm(token), { status: 400 });
});

test("signups cannot mutate existing PII, use arbitrary modules, or exceed the shared budget", async () => {
  const { service, mail, db } = fixture({
    "newsletterSubscribers/legacy": record,
  });
  await service.subscribe({ ...signup, name: "Attacker" }, digest("client"));
  assert.equal(mail.length, 0);
  assert.equal(db.rows.get("newsletterSubscribers/legacy").name, "Reader");
  for (const moduleId of ["../../users", "__proto__", "constructor", {}]) {
    await assert.rejects(
      service.subscribe({ ...signup, moduleId }, digest("client")),
      { status: 400 },
    );
  }
  for (let i = 0; i < 4; i++)
    await service.subscribe(
      { ...signup, email: "reader" + i + "@example.com" },
      digest("client"),
    );
  await assert.rejects(service.subscribe(signup, digest("client")), {
    status: 429,
  });
});

test("broadcast uses persisted metadata and the actual public route for all content types", async () => {
  const { service, mail } = fixture({ "newsletterSubscribers/reader": record });
  const routes = ["blog", "portfolio", "case-studies", "research-hub"];
  for (const [index, contentType] of types.entries()) {
    const result = await service.broadcast(
      {
        ...batch,
        contentType,
        title: "Injected title",
        excerpt: "Injected HTML",
      },
      "editor",
    );
    assert.equal(result.done, true);
    assert.equal(result.sent, 1);
    assert.match(
      mail[index].text,
      new RegExp("https://www.example.com/" + routes[index] + "/saved-post"),
    );
    assert.ok(!mail[index].text.includes("Injected"));
    assert.ok(mail[index].subject.includes("Saved title"));
  }
});

test("broadcast rejects missing, scheduled, draft, invalid-scope and path-injection targets", async () => {
  const { service } = fixture();
  await assert.rejects(
    service.broadcast({ ...batch, contentId: "../users" }, "editor"),
    { status: 400 },
  );
  await assert.rejects(
    service.broadcast({ ...batch, contentType: "__proto__" }, "editor"),
    { status: 400 },
  );
  await assert.rejects(
    service.broadcast(
      { ...batch, moduleId: "flawdits", contentType: "projects" },
      "editor",
    ),
    { status: 400 },
  );
  for (const entry of [
    null,
    { ...content, status: "draft" },
    { ...content, publishDate: "2099-01-01" },
  ]) {
    await assert.rejects(
      fixture({}, { loadContent: async () => entry }).service.broadcast(
        batch,
        "editor",
      ),
    );
  }
});

test("campaign claims prevent repeat sends under concurrent and replayed requests", async () => {
  const { service, mail } = fixture({ "newsletterSubscribers/reader": record });
  const results = await Promise.allSettled([
    service.broadcast(batch, "editor"),
    service.broadcast(batch, "editor"),
  ]);
  assert.ok(results.some((result) => result.status === "fulfilled"));
  await service.broadcast(batch, "editor");
  assert.equal(mail.length, 1);
});

test("campaigns resume bounded batches and deduplicate normalized legacy addresses", async () => {
  const seed = Object.fromEntries(
    Array.from({ length: 23 }, (_, i) => [
      "newsletterSubscribers/reader" + i,
      { ...record, email: "reader" + i + "@example.com" },
    ]),
  );
  seed["newsletterSubscribers/duplicate"] = {
    ...record,
    email: "READER0@example.com",
  };
  const { service, mail } = fixture(seed);
  let result = await service.broadcast(batch, "editor");
  assert.equal(result.sent, 10);
  assert.equal(result.done, false);
  result = await service.broadcast(batch, "editor");
  assert.equal(result.sent, 20);
  result = await service.broadcast(batch, "editor");
  assert.equal(result.sent, 23);
  assert.equal(result.done, true);
  assert.equal(new Set(mail.map((message) => message.to)).size, 23);
});

test("failed SMTP attempts and expired in-flight leases are never automatically resent", async () => {
  let attempts = 0;
  const { service, db, advance } = fixture(
    { "newsletterSubscribers/reader": record },
    {
      sendMail: async () => {
        attempts++;
        throw Object.assign(new Error("SMTP rejected recipient"), {
          responseCode: 550,
        });
      },
    },
  );
  const first = await service.broadcast(batch, "editor");
  assert.equal(first.failed, 1);
  await service.broadcast(batch, "editor");
  assert.equal(attempts, 1);
  const campaignKey = [...db.rows.keys()].find((path) =>
    path.startsWith("newsletterCampaigns/"),
  );
  db.rows.set(campaignKey, {
    ...db.rows.get(campaignKey),
    status: "sending",
    failed: 0,
    inFlight: 1,
    leaseUntil: TIME + 1000,
  });
  await assert.rejects(service.broadcast(batch, "editor"), { status: 409 });
  advance(1001);
  const result = await service.broadcast(batch, "editor");
  assert.equal(result.uncertain, 1);
  assert.equal(attempts, 1);
});

test("unsubscribe previews do nothing; confirmation suppresses all duplicates and blocks old consent replay", async () => {
  const { service, mail, advance } = fixture({
    "newsletterSubscribers/reader": record,
    "newsletterSubscribers/duplicate": {
      ...record,
      email: "READER@example.com",
    },
  });
  await service.broadcast(batch, "editor");
  const token = tokenFrom(mail[0], "unsubscribe");
  service.decodeLink(token, "unsubscribe");
  assert.equal((await service.list("renoweb")).data.length, 2);
  await service.unsubscribe(token);
  assert.equal((await service.list("renoweb")).data.length, 0);
  await service.broadcast({ ...batch, contentId: "second-post" }, "editor");
  assert.equal(mail.length, 1);
  await service.subscribe(signup, digest("client"));
  await service.confirm(tokenFrom(mail[1], "confirm"));
  assert.ok((await service.list("renoweb")).data.length >= 1);
  // # A link bound to a previous consent version cannot remove a later consent.
  advance(1000);
  // # The token may point to a deleted legacy ID: repeated unsubscribe is a no-op.
  await service.unsubscribe(token);
  assert.ok((await service.list("renoweb")).data.length >= 1);
});

test("ambiguous SMTP disconnects remain uncertain and are not retried", async () => {
  let attempts = 0;
  const { service } = fixture(
    { "newsletterSubscribers/reader": record },
    {
      sendMail: async () => {
        attempts++;
        throw new Error("Connection lost after DATA");
      },
    },
  );
  const result = await service.broadcast(batch, "editor");
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.uncertain, 1);
  await service.broadcast(batch, "editor");
  assert.equal(attempts, 1);
});

test("confirmation expires and unsubscribe requires the signed address/version", async () => {
  const { service, mail, advance } = fixture();
  await service.subscribe(signup, digest("client"));
  const confirmation = tokenFrom(mail[0], "confirm");
  advance(24 * 60 * 60 * 1000);
  await assert.rejects(service.confirm(confirmation), { status: 400 });
  const forged = signToken(
    {
      purpose: "unsubscribe",
      moduleId: "renoweb",
      id: "reader",
      exp: TIME + 2 * 24 * 60 * 60 * 1000,
    },
    KEY,
  );
  await assert.rejects(service.unsubscribe(forged), { status: 400 });
});

test("older legacy unsubscribe links cannot suppress a fresh canonical subscription", async () => {
  const { service, mail } = fixture({
    "newsletterSubscribers/old-a": record,
    "newsletterSubscribers/old-b": record,
  });
  await service.broadcast(batch, "editor");
  const oldToken = tokenFrom(mail[0], "unsubscribe");
  // # Opt out using a different legacy record, leaving the token's target behind.
  const oldPayload = verifyToken(oldToken, "unsubscribe", KEY, TIME);
  await service.remove(
    "renoweb",
    oldPayload.id === "old-a" ? "old-b" : "old-a",
  );
  await service.subscribe(signup, digest("client"));
  await service.confirm(tokenFrom(mail[1], "confirm"));
  await assert.rejects(service.unsubscribe(oldToken), { status: 400 });
  assert.ok((await service.list("renoweb")).data.length >= 1);
});

test("oversized lists are rejected before a campaign or SMTP attempt is created", async () => {
  const seed = Object.fromEntries(
    Array.from({ length: 2001 }, (_, i) => [
      "newsletterSubscribers/id" + i,
      record,
    ]),
  );
  const { service, db, mail } = fixture(seed);
  await assert.rejects(service.broadcast(batch, "editor"), { status: 409 });
  assert.equal(mail.length, 0);
  assert.ok(
    ![...db.rows.keys()].some((path) =>
      path.startsWith("newsletterCampaigns/"),
    ),
  );
});

test("subscriber listing is paginated and never returns private consent metadata", async () => {
  const seed = Object.fromEntries(
    Array.from({ length: 102 }, (_, i) => [
      "newsletterSubscribers/id" + String(i).padStart(3, "0"),
      { ...record, consentVersion: "private-version" },
    ]),
  );
  const { service } = fixture(seed);
  const first = await service.list("renoweb");
  assert.equal(first.data.length, 100);
  assert.equal(first.data[0].consentVersion, undefined);
  const second = await service.list("renoweb", first.cursor);
  assert.equal(second.data.length, 2);
  assert.equal(second.cursor, null);
});

test("HTML escapes saved content instead of executing markup in email", async () => {
  const { service, mail } = fixture(
    { "newsletterSubscribers/reader": record },
    {
      loadContent: async () => ({
        title: '<img src=x onerror="evil()">',
        excerpt: "<script>evil()</script>",
        publishDate: "2026-01-01",
      }),
    },
  );
  await service.broadcast(batch, "editor");
  assert.ok(!mail[0].html.includes("<img"));
  assert.ok(!mail[0].html.includes("<script>"));
  assert.ok(mail[0].html.includes("&lt;img"));
});
