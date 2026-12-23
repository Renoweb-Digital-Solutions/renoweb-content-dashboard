import { adminDb } from "@/lib/firebase-admin";
import {
  AgentError,
  EDITABLE_STATUSES,
  ensure,
  errorResponse,
  json,
  moduleParam,
  readJson,
  submissionId,
  validateSubmission,
} from "@/lib/agent/core.mjs";
import {
  COLLECTIONS,
  agentView,
  audit,
  cmsOrigin,
  historyEntry,
  liveBlogExists,
  loadAuthors,
  rehostImages,
  requireAgent,
} from "@/lib/agent/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function target(request, params, write) {
  const { slug } = await params;
  const moduleId = moduleParam(new URL(request.url).searchParams.get("module"));
  const agent = await requireAgent(request, { moduleId, write });
  ensure(/^[a-z0-9-]{1,120}$/.test(slug), 404, "No such submission.");
  const ref = adminDb.collection(COLLECTIONS.submissions).doc(submissionId(moduleId, slug));
  return { agent, moduleId, slug, ref };
}

// # GET /api/agent/v1/blogs/{slug}?module=renoweb — status and reviewer feedback.
export async function GET(request, { params }) {
  try {
    const { ref } = await target(request, params, false);
    const doc = (await ref.get()).data();
    ensure(doc, 404, "No such submission.");
    return json(agentView(doc, cmsOrigin()));
  } catch (error) {
    return errorResponse(error);
  }
}

// # PATCH /api/agent/v1/blogs/{slug}?module=renoweb — revise a pending submission.
// # Send only the fields that change; the slug cannot change (submit a new post).
export async function PATCH(request, { params }) {
  try {
    const { agent, moduleId, slug, ref } = await target(request, params, true);
    const current = (await ref.get()).data();
    ensure(current, 404, "No such submission.");
    ensure(
      EDITABLE_STATUSES.includes(current.status),
      409,
      `This submission is ${current.status} and can no longer be revised. POST a new submission instead.`,
    );

    const body = await readJson(request);
    ensure(body?.slug === undefined || body.slug === slug, 422, "The slug cannot be changed with PATCH.");
    if (body && typeof body === "object") delete body.slug;
    const authors = await loadAuthors(moduleId);
    const { post, noteToReviewer } = validateSubmission(body, {
      authors,
      current: current.post,
      slug,
    });
    const hosted = await rehostImages(post, moduleId, slug);
    const actor = { type: "agent", keyId: agent.keyId, name: agent.name };
    const now = new Date().toISOString();
    const liveSlugExists = await liveBlogExists(moduleId, slug);

    await adminDb.runTransaction(async (tx) => {
      const fresh = (await tx.get(ref)).data();
      if (!fresh || !EDITABLE_STATUSES.includes(fresh.status)) {
        throw new AgentError(409, "This submission was closed by a reviewer while you were revising it.");
      }
      tx.update(ref, {
        post: hosted,
        status: "pending_review",
        revision: (fresh.revision || 1) + 1,
        ...(noteToReviewer !== undefined ? { noteToReviewer } : {}),
        liveSlugExists,
        updatedAt: now,
        history: historyEntry("revised", actor, { revision: (fresh.revision || 1) + 1 }),
      });
    });
    await audit({ action: "submission.revised", submissionId: current.id, module: moduleId, actor });
    return json(agentView((await ref.get()).data(), cmsOrigin()));
  } catch (error) {
    return errorResponse(error);
  }
}
