import { getDatabase } from "firebase-admin/database";

import { adminDb } from "@/lib/firebase-admin";
import {
  AgentError,
  EDITABLE_STATUSES,
  LIMITS,
  ensure,
  errorResponse,
  json,
  readJson,
} from "@/lib/agent/core.mjs";
import {
  COLLECTIONS,
  audit,
  deleteSubmissionImages,
  historyEntry,
  rtdbPath,
} from "@/lib/agent/server";
import { requireReviewer } from "@/lib/agent/reviewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function load(params) {
  const { id } = await params;
  ensure(/^[a-z0-9_-]{1,40}__[a-z0-9-]{1,120}$/.test(id), 404, "No such submission.");
  const ref = adminDb.collection(COLLECTIONS.submissions).doc(id);
  const doc = (await ref.get()).data();
  ensure(doc, 404, "No such submission.");
  return { ref, doc };
}

// # GET /api/cms/agent-submissions/{id} — the full submission for the review screen.
export async function GET(request, { params }) {
  try {
    const reviewer = await requireReviewer(request);
    const { doc } = await load(params);
    return json({ submission: doc, canPublish: reviewer.canPublish });
  } catch (error) {
    return errorResponse(error);
  }
}

function note(body, required) {
  const value = body.note;
  if (value === undefined || value === null || value === "") {
    ensure(!required, 422, "Please write a note for the agent.");
    return "";
  }
  ensure(typeof value === "string" && value.length <= LIMITS.note, 422, "Note is too long.");
  return value.trim();
}

/**
 * POST /api/cms/agent-submissions/{id}
 * { action: "request_changes", note }        — send back to the agent
 * { action: "reject", note? }                — close it; copied images are deleted
 * { action: "mark_published", publishedSlug } — after the browser saved the post
 *                                               to blogs/, record the approval
 */
export async function POST(request, { params }) {
  try {
    const body = await readJson(request, 16_000);
    const publish = body?.action === "mark_published";
    const reviewer = await requireReviewer(request, { mutation: true, publish });
    const { ref, doc } = await load(params);
    const actor = { type: "user", uid: reviewer.uid, email: reviewer.email };
    const now = new Date().toISOString();

    if (body.action === "request_changes") {
      ensure(EDITABLE_STATUSES.includes(doc.status), 409, `Submission is already ${doc.status}.`);
      const text = note(body, true);
      await ref.update({
        status: "changes_requested",
        reviewerNote: text,
        reviewedAt: now,
        reviewedBy: actor,
        updatedAt: now,
        history: historyEntry("changes_requested", actor, { note: text }),
      });
    } else if (body.action === "reject") {
      ensure(doc.status !== "published", 409, "A published submission cannot be rejected.");
      ensure(doc.status !== "rejected", 409, "Submission is already rejected.");
      const text = note(body, false);
      await ref.update({
        status: "rejected",
        reviewerNote: text || null,
        reviewedAt: now,
        reviewedBy: actor,
        updatedAt: now,
        history: historyEntry("rejected", actor, { note: text }),
      });
      await deleteSubmissionImages(doc.module, doc.slug);
    } else if (publish) {
      ensure(EDITABLE_STATUSES.includes(doc.status), 409, `Submission is already ${doc.status}.`);
      const slug = body.publishedSlug;
      ensure(typeof slug === "string" && /^[a-z0-9-]{1,120}$/.test(slug), 422, "publishedSlug is required.");
      // # Trust the live post, not the browser: it must exist and point back here.
      const liveRef = getDatabase().ref(`${rtdbPath(doc.module, "blogs")}/${slug}`);
      const live = (await liveRef.get()).val();
      ensure(
        live && live.source?.submissionId === doc.id,
        409,
        "The live post was not found, or it is not linked to this submission.",
      );
      await liveRef.child("source").update({ approvedBy: actor, approvedAt: now });
      await ref.update({
        status: "published",
        publishedSlug: slug,
        reviewedAt: now,
        reviewedBy: actor,
        updatedAt: now,
        history: historyEntry("published", actor, { slug }),
      });
    } else {
      throw new AgentError(400, 'action must be "request_changes", "reject" or "mark_published".');
    }

    await audit({ action: `submission.${body.action}`, submissionId: doc.id, module: doc.module, actor });
    return json({ submission: (await ref.get()).data() });
  } catch (error) {
    return errorResponse(error);
  }
}
