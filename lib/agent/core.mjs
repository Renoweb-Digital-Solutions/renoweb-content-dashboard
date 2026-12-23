import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import sanitizeHtml from "sanitize-html";

// # Agent API core: keys, validation and sanitising. No Firebase imports here, so
// # every rule in this file is covered by the offline tests in tests/agent.test.mjs.

export const SUBMISSION_STATUSES = [
  "pending_review",
  "changes_requested",
  "rejected",
  "published",
];
// # The agent may revise a submission only while a human has not closed it.
export const EDITABLE_STATUSES = ["pending_review", "changes_requested"];

// # Keep in step with BLOG_CATEGORIES in components/blogs/Blogconstants.js.
export const BLOG_CATEGORIES = [
  "Marketing",
  "Growth",
  "SEO",
  "LinkedIn",
  "Paid Ads",
  "Strategy",
  "Dev",
  "AI Tools",
];

export const LIMITS = {
  bodyBytes: 900_000,
  title: 200,
  excerpt: 600,
  contentChars: 600_000,
  minContentText: 50,
  tags: 15,
  tag: 40,
  inlineImages: 20,
  note: 2000,
  schema: 20_000,
};

export class AgentError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function ensure(condition, status, message, details) {
  if (!condition) throw new AgentError(status, message, details);
}

// ── Keys ─────────────────────────────────────────────────────────────────────
// # Format: rwa_<keyId>_<secret>. The keyId names the Firestore document, so a
// # lookup never scans; only a SHA-256 of the whole key is stored.

const KEY_PATTERN = /^rwa_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

export function hashKey(key) {
  return createHash("sha256").update(key).digest("hex");
}

export function generateKey() {
  const keyId = randomBytes(6).toString("hex");
  const key = `rwa_${keyId}_${randomBytes(32).toString("base64url")}`;
  return { keyId, key, hash: hashKey(key) };
}

export function parseBearer(header) {
  ensure(
    typeof header === "string" && header.startsWith("Bearer "),
    401,
    "Missing API key. Send: Authorization: Bearer <key>.",
  );
  const key = header.slice(7).trim();
  const match = KEY_PATTERN.exec(key);
  ensure(match, 401, "Invalid API key.");
  return { key, keyId: match[1] };
}

function sameHash(left, right) {
  const a = Buffer.from(String(left), "hex");
  const b = Buffer.from(String(right), "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

/**
 * Resolve the calling agent. loadKey(keyId) returns the stored key record or null.
 * The same 401 is returned for unknown, wrong and revoked keys.
 */
export async function authenticateAgent({ header, loadKey, scope, moduleId }) {
  const { key, keyId } = parseBearer(header);
  const record = await loadKey(keyId);
  ensure(
    record && record.active === true && sameHash(hashKey(key), record.hash),
    401,
    "Invalid API key.",
  );
  if (scope) {
    ensure(
      Array.isArray(record.scopes) && record.scopes.includes(scope),
      403,
      `This key lacks the "${scope}" scope.`,
    );
  }
  if (moduleId !== undefined) {
    ensure(
      Array.isArray(record.modules) && record.modules.includes(moduleId),
      403,
      `This key may not write to module "${moduleId}".`,
    );
  }
  return {
    keyId,
    name: record.name,
    scopes: record.scopes || [],
    modules: record.modules || [],
  };
}

// ── Field helpers ────────────────────────────────────────────────────────────

export const slugify = (value) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

export function submissionId(moduleId, slug) {
  // # Slugs never contain "_", so "__" cannot collide.
  return `${moduleId}__${slug}`;
}

export function moduleParam(value) {
  ensure(
    typeof value === "string" && /^[a-z0-9_-]{1,40}$/.test(value),
    400,
    'Query parameter "module" is required (for example ?module=renoweb).',
  );
  return value;
}

function str(body, field, { max, required = false, label = field } = {}) {
  const value = body[field];
  if (value === undefined || value === null || value === "") {
    ensure(!required, 422, `"${label}" is required.`);
    return "";
  }
  ensure(typeof value === "string", 422, `"${label}" must be a string.`);
  const result = value.trim();
  ensure(!required || result, 422, `"${label}" is required.`);
  ensure(
    result.length <= max,
    422,
    `"${label}" must be at most ${max} characters.`,
  );
  // # Single-line fields: no control characters (newlines included).
  ensure(
    !/[\u0000-\u001f\u007f]/u.test(result),
    422,
    `"${label}" must be a single line of plain text.`,
  );
  return result;
}

function httpsUrl(value, label) {
  if (value === undefined || value === null || value === "") return "";
  ensure(typeof value === "string", 422, `"${label}" must be a URL string.`);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AgentError(422, `"${label}" is not a valid URL.`);
  }
  ensure(
    url.protocol === "https:" && !url.username && !url.password,
    422,
    `"${label}" must be an https:// URL.`,
  );
  return url.toString();
}

export function plainTextLength(html) {
  return String(html)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

export function estimateReadTime(html) {
  const words = String(html)
    .replace(/<[^>]*>/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return `${Math.max(1, Math.ceil(words / 200))} min read`;
}

// ── HTML ─────────────────────────────────────────────────────────────────────
// # The portfolio renders blog HTML with dangerouslySetInnerHTML, so agent HTML
// # is reduced to plain article markup: no scripts, styles, handlers or iframes.

const SANITIZE = {
  allowedTags: [
    "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "strong", "b", "em", "i",
    "u", "s", "mark", "small", "sub", "sup", "blockquote", "q", "cite", "ul",
    "ol", "li", "dl", "dt", "dd", "a", "img", "figure", "figcaption", "pre",
    "code", "kbd", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
    "caption", "span", "div",
  ],
  allowedAttributes: {
    a: ["href", "title", "target", "rel"],
    img: ["src", "alt", "title", "width", "height"],
    th: ["colspan", "rowspan", "scope"],
    td: ["colspan", "rowspan"],
    ol: ["start"],
    "*": ["id"],
  },
  allowedSchemes: ["https", "http", "mailto"],
  allowedSchemesByTag: { img: ["https"] },
  allowProtocolRelative: false,
  transformTags: {
    // # Demote h1: the post title is the page's h1.
    h1: "h2",
    a: (tagName, attribs) => {
      const next = { ...attribs };
      if (next.target === "_blank") next.rel = "noopener noreferrer";
      else delete next.target;
      return { tagName, attribs: next };
    },
  },
};

export function sanitizeContent(html) {
  return sanitizeHtml(String(html), SANITIZE).trim();
}

export function inlineImageUrls(html) {
  return [...String(html).matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/gi)].map(
    (match) => match[1].replace(/&amp;/g, "&"),
  );
}

// # JSON-LD may end up inside <script>; re-serialise so "</script>" cannot appear.
export function structuredData(value) {
  if (value === undefined || value === null || value === "") return "";
  let parsed = value;
  if (typeof value === "string") {
    ensure(
      value.length <= LIMITS.schema,
      422,
      `"schemaStructuredData" must be at most ${LIMITS.schema} characters.`,
    );
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new AgentError(
        422,
        '"schemaStructuredData" must be valid JSON (JSON-LD).',
      );
    }
  }
  ensure(
    parsed && typeof parsed === "object",
    422,
    '"schemaStructuredData" must be a JSON-LD object or array.',
  );
  const text = JSON.stringify(parsed, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
  ensure(
    text.length <= LIMITS.schema,
    422,
    `"schemaStructuredData" must be at most ${LIMITS.schema} characters.`,
  );
  return text;
}

// ── Submission validation ────────────────────────────────────────────────────

const SUBMISSION_FIELDS = new Set([
  "title", "slug", "category", "excerpt", "content", "authorId", "coAuthorId",
  "bannerImageUrl", "publishDate", "readTime", "tags", "seo",
  "schemaStructuredData", "noteToReviewer",
]);
const SEO_FIELDS = new Set([
  "metaTitle", "metaDescription", "canonicalUrl", "ogTitle", "ogDescription",
  "ogImageUrl",
]);

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/**
 * Validate and normalise an agent's blog submission.
 * authors: map of authorId → author record from the module's authors list.
 * current: the stored post when patching; omitted fields keep its values.
 * Returns { slug, post, noteToReviewer } with images still at their source URLs.
 */
export function validateSubmission(body, { authors, current = null, slug: fixedSlug }) {
  ensure(
    body && typeof body === "object" && !Array.isArray(body),
    400,
    "Request body must be a JSON object.",
  );
  const unknown = Object.keys(body).filter((key) => !SUBMISSION_FIELDS.has(key));
  ensure(!unknown.length, 422, `Unknown field(s): ${unknown.join(", ")}.`);
  const patch = Boolean(current);
  // # On PATCH, omitted fields fall back to the stored values.
  const has = (field) => body[field] !== undefined;
  const pick = (field, read, fallback) => (patch && !has(field) ? fallback : read());

  const title = pick("title", () => str(body, "title", { max: LIMITS.title, required: true }), current?.title);

  let slug = fixedSlug;
  if (!slug) {
    const raw = has("slug") ? str(body, "slug", { max: 120 }) : "";
    slug = slugify(raw || title);
    ensure(slug, 422, 'Could not derive a slug; send a "slug" or a "title" with letters or digits.');
    ensure(slug.length <= 120, 422, '"slug" must be at most 120 characters.');
  }

  const category = pick("category", () => {
    const value = str(body, "category", { max: 60, required: true });
    ensure(
      BLOG_CATEGORIES.includes(value),
      422,
      `"category" must be one of: ${BLOG_CATEGORIES.join(", ")}.`,
    );
    return value;
  }, current?.category);

  const excerpt = pick("excerpt", () => str(body, "excerpt", { max: LIMITS.excerpt, required: true }), current?.excerpt);

  const content = pick("content", () => {
    ensure(typeof body.content === "string", 422, '"content" (HTML) is required.');
    ensure(
      body.content.length <= LIMITS.contentChars,
      413,
      `"content" must be at most ${LIMITS.contentChars} characters.`,
    );
    const clean = sanitizeContent(body.content);
    ensure(
      plainTextLength(clean) > LIMITS.minContentText,
      422,
      `"content" must contain more than ${LIMITS.minContentText} characters of text.`,
    );
    ensure(
      inlineImageUrls(clean).length <= LIMITS.inlineImages,
      422,
      `"content" may contain at most ${LIMITS.inlineImages} images.`,
    );
    return clean;
  }, current?.content);

  const author = pick("authorId", () => {
    const id = str(body, "authorId", { max: 120, required: true });
    ensure(authors[id], 422, `Unknown authorId "${id}". GET /api/agent/v1/meta lists valid IDs.`);
    return authors[id];
  }, current?.author);

  const coAuthor = pick("coAuthorId", () => {
    if (body.coAuthorId === null || body.coAuthorId === "") return null;
    const id = str(body, "coAuthorId", { max: 120 });
    ensure(authors[id], 422, `Unknown coAuthorId "${id}". GET /api/agent/v1/meta lists valid IDs.`);
    return authors[id];
  }, current?.coAuthor ?? null);
  ensure(
    !coAuthor || coAuthor.id !== author.id,
    422,
    '"coAuthorId" must differ from "authorId".',
  );

  const publishDate = pick("publishDate", () => {
    if (!has("publishDate")) return new Date().toISOString().slice(0, 10);
    const value = str(body, "publishDate", { max: 10 });
    ensure(isDate(value), 422, '"publishDate" must be a date in YYYY-MM-DD form.');
    return value;
  }, current?.publishDate);

  const readTime = pick("readTime", () => str(body, "readTime", { max: 30 }), current?.readTime) || estimateReadTime(content);

  const tags = pick("tags", () => {
    if (body.tags === undefined || body.tags === null) return [];
    ensure(Array.isArray(body.tags), 422, '"tags" must be an array of strings.');
    ensure(body.tags.length <= LIMITS.tags, 422, `At most ${LIMITS.tags} tags.`);
    const list = body.tags.map((tag, index) =>
      str({ tag }, "tag", { max: LIMITS.tag, required: true, label: `tags[${index}]` }),
    );
    return [...new Set(list)];
  }, current?.tags || []);

  const bannerUrl = pick("bannerImageUrl", () => httpsUrl(body.bannerImageUrl, "bannerImageUrl"), current?.bannerUrl || "");

  const seo = pick("seo", () => {
    const input = body.seo ?? {};
    ensure(typeof input === "object" && !Array.isArray(input), 422, '"seo" must be an object.');
    const extra = Object.keys(input).filter((key) => !SEO_FIELDS.has(key));
    ensure(!extra.length, 422, `Unknown seo field(s): ${extra.join(", ")}.`);
    return {
      metaTitle: str(input, "metaTitle", { max: 120, label: "seo.metaTitle" }),
      metaDescription: str(input, "metaDescription", { max: 320, label: "seo.metaDescription" }),
      canonicalUrl: httpsUrl(input.canonicalUrl, "seo.canonicalUrl"),
      ogTitle: str(input, "ogTitle", { max: 120, label: "seo.ogTitle" }),
      ogDescription: str(input, "ogDescription", { max: 320, label: "seo.ogDescription" }),
      ogImageUrl: httpsUrl(input.ogImageUrl, "seo.ogImageUrl"),
    };
  }, current?.seo);

  const schemaStructuredData = pick("schemaStructuredData", () => structuredData(body.schemaStructuredData), current?.schemaStructuredData || "");

  // # Kept multi-line: a free-text message for the reviewer, never published.
  let noteToReviewer;
  if (has("noteToReviewer")) {
    ensure(
      typeof body.noteToReviewer === "string" &&
        body.noteToReviewer.length <= LIMITS.note,
      422,
      `"noteToReviewer" must be a string of at most ${LIMITS.note} characters.`,
    );
    noteToReviewer = body.noteToReviewer.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, "").trim();
  }

  return {
    slug,
    noteToReviewer,
    post: {
      title,
      slug,
      category,
      excerpt,
      content,
      author,
      coAuthor,
      bannerUrl,
      publishDate,
      readTime,
      tags,
      featured: false,
      schemaStructuredData,
      seo: seo || {
        metaTitle: "", metaDescription: "", canonicalUrl: "", ogTitle: "",
        ogDescription: "", ogImageUrl: "",
      },
    },
  };
}

/** The author fields that are copied onto a post byline. */
export function bylineAuthor(id, record) {
  return {
    id,
    name: record.name || "",
    role: record.role || "",
    bio: record.bio || "",
    linkedin: record.linkedin || "",
    x: record.x || "",
    instagram: record.instagram || "",
    imageUrl: record.imageUrl || null,
  };
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────

export const privateHeaders = {
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { ...privateHeaders, ...headers },
  });
}

export function errorResponse(error) {
  if (error instanceof AgentError) {
    return json(
      { error: error.message, ...(error.details ? { details: error.details } : {}) },
      error.status,
    );
  }
  console.error("Agent API failure:", error);
  return json({ error: "Internal error. Retry later." }, 500);
}

export async function readJson(request, maxBytes = LIMITS.bodyBytes) {
  const type = request.headers.get("content-type")?.split(";")[0].trim();
  ensure(type === "application/json", 415, "Content-Type must be application/json.");
  const declared = Number(request.headers.get("content-length"));
  ensure(!(declared > maxBytes), 413, `Body must be at most ${maxBytes} bytes.`);
  const reader = request.body?.getReader();
  ensure(reader, 400, "Request body is required.");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AgentError(413, `Body must be at most ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AgentError(400, "Body is not valid JSON.");
  }
}

export function idempotencyKey(request) {
  const value = request.headers.get("idempotency-key");
  if (value === null) return null;
  ensure(
    /^[A-Za-z0-9_.:-]{8,128}$/.test(value),
    400,
    "Idempotency-Key must be 8–128 characters of letters, digits, _ . : -",
  );
  return value;
}
