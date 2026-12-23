// # Server-only module: imports the Admin SDK and Cloudinary secrets.
import { FieldValue } from "firebase-admin/firestore";
import { getDatabase } from "firebase-admin/database";
import { v2 as cloudinary } from "cloudinary";

import { adminDb } from "@/lib/firebase-admin";
import cmsConfig from "@/config/cms.json";
import {
  AgentError,
  authenticateAgent,
  bylineAuthor,
  ensure,
  hashKey,
  inlineImageUrls,
} from "./core.mjs";

// # Firestore, not RTDB: the portfolio reads RTDB without signing in, so staged
// # drafts there could be public. These collections are reached only through the
// # Admin SDK from authenticated server routes.
export const COLLECTIONS = {
  keys: "agentApiKeys",
  submissions: "agentSubmissions",
  idempotency: "agentIdempotency",
  limits: "agentLimits",
  audit: "agentAuditLog",
};

cloudinary.config({
  cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

const HOUR = 60 * 60 * 1000;

export function rtdbPath(moduleId, collection) {
  return moduleId === "renoweb" ? collection : `${moduleId}/${collection}`;
}

export function moduleConfig(moduleId) {
  const config = cmsConfig.modules.find((item) => item.id === moduleId);
  ensure(config, 404, `Unknown module "${moduleId}".`);
  ensure(
    config.submodules.includes("blogs"),
    404,
    `Module "${moduleId}" has no blogs.`,
  );
  return config;
}

// ── Authentication ───────────────────────────────────────────────────────────

/**
 * Authenticate the agent and charge its rate limits.
 * moduleId, when given, must be one the key may write to.
 */
export async function requireAgent(request, { scope = "blogs:submit", moduleId, write = false } = {}) {
  const agent = await authenticateAgent({
    header: request.headers.get("authorization"),
    scope,
    moduleId,
    loadKey: async (keyId) =>
      (await adminDb.collection(COLLECTIONS.keys).doc(keyId).get()).data() || null,
  });
  await rateLimit([
    { key: `all:${agent.keyId}`, limit: 600, window: HOUR },
    ...(write ? [{ key: `write:${agent.keyId}`, limit: 60, window: HOUR }] : []),
  ]);
  // # Best effort; never fail a request because the stamp did not save.
  adminDb
    .collection(COLLECTIONS.keys)
    .doc(agent.keyId)
    .update({ lastUsedAt: new Date().toISOString() })
    .catch(() => {});
  return agent;
}

async function rateLimit(scopes) {
  const now = Date.now();
  await adminDb.runTransaction(async (tx) => {
    const refs = scopes.map(({ key, window }) =>
      adminDb
        .collection(COLLECTIONS.limits)
        .doc(hashKey(`${key}:${Math.floor(now / window)}`)),
    );
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    snapshots.forEach((snapshot, index) => {
      if ((snapshot.data()?.count || 0) >= scopes[index].limit) {
        throw new AgentError(429, "Rate limit reached. Retry after the top of the hour.");
      }
    });
    refs.forEach((ref, index) =>
      tx.set(ref, {
        count: (snapshots[index].data()?.count || 0) + 1,
        expiresAt: new Date(now + scopes[index].window * 2),
      }),
    );
  });
}

// ── Data ─────────────────────────────────────────────────────────────────────

export async function loadAuthors(moduleId) {
  const snapshot = await getDatabase().ref(rtdbPath(moduleId, "authors")).get();
  const raw = snapshot.val() || {};
  return Object.fromEntries(
    Object.entries(raw).map(([id, record]) => [id, bylineAuthor(id, record || {})]),
  );
}

export async function liveBlogExists(moduleId, slug) {
  const snapshot = await getDatabase().ref(`${rtdbPath(moduleId, "blogs")}/${slug}`).get();
  return snapshot.exists();
}

export async function audit(event) {
  await adminDb
    .collection(COLLECTIONS.audit)
    .add({ ...event, at: new Date().toISOString() })
    .catch((error) => console.error("Agent audit write failed:", error));
}

export function historyEntry(type, actor, extra = {}) {
  return FieldValue.arrayUnion({ type, actor, at: new Date().toISOString(), ...extra });
}

// ── Images ───────────────────────────────────────────────────────────────────
// # Copy every external image to Cloudinary so the post never hot-links a host
// # the agent picked. Cloudinary does the fetch, so this server makes no request
// # to an agent-supplied URL.

function isCloudinary(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "res.cloudinary.com" &&
      parsed.pathname.startsWith(`/${process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME}/`)
    );
  } catch {
    return false;
  }
}

async function rehost(url, folder, label) {
  if (!url || isCloudinary(url)) return url;
  try {
    const result = await cloudinary.uploader.upload(url, {
      folder,
      resource_type: "image",
      overwrite: false,
      unique_filename: true,
    });
    return result.secure_url;
  } catch (error) {
    throw new AgentError(
      422,
      `Could not fetch image for ${label}: ${url}. Make sure it is a public https image.`,
      { cloudinary: error?.message || String(error) },
    );
  }
}

export async function rehostImages(post, moduleId, slug) {
  const folder = `renoweb_cms/agent-submissions/${moduleId}/${slug}`;
  const next = { ...post, seo: { ...post.seo } };
  next.bannerUrl = await rehost(post.bannerUrl, folder, "bannerImageUrl");
  next.seo.ogImageUrl = await rehost(post.seo.ogImageUrl, folder, "seo.ogImageUrl");

  let content = post.content;
  const urls = [...new Set(inlineImageUrls(content))].filter((url) => !isCloudinary(url));
  for (const [index, url] of urls.entries()) {
    const hosted = await rehost(url, folder, `content image #${index + 1}`);
    const escaped = url.replace(/&/g, "&amp;");
    content = content.split(`src="${escaped}"`).join(`src="${hosted}"`);
    content = content.split(`src="${url}"`).join(`src="${hosted}"`);
  }
  next.content = content;
  return next;
}

/** Delete the images copied for a submission that will never go live. */
export async function deleteSubmissionImages(moduleId, slug) {
  const prefix = `renoweb_cms/agent-submissions/${moduleId}/${slug}/`;
  await cloudinary.api
    .delete_resources_by_prefix(prefix)
    .catch((error) => console.error("Cloudinary cleanup failed:", error?.message));
}

// ── Shapes ───────────────────────────────────────────────────────────────────

/** What the agent sees of a submission. Reviewer identities stay private. */
export function agentView(doc, cmsOrigin) {
  return {
    id: doc.id,
    module: doc.module,
    slug: doc.slug,
    status: doc.status,
    revision: doc.revision,
    reviewerNote: doc.reviewerNote || null,
    liveSlugExists: Boolean(doc.liveSlugExists),
    publishedUrlPath: doc.status === "published" ? `/blog/${doc.publishedSlug || doc.slug}` : null,
    reviewUrl: cmsOrigin ? `${cmsOrigin}/cms/${doc.module}/blogs?tab=ai` : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    reviewedAt: doc.reviewedAt || null,
    post: doc.post,
  };
}

export function cmsOrigin() {
  const value = (process.env.NEWSLETTER_CMS_URL || "").trim();
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}
