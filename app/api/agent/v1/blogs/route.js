import { adminDb } from "@/lib/firebase-admin";
import {
  AgentError,
  EDITABLE_STATUSES,
  SUBMISSION_STATUSES,
  ensure,
  errorResponse,
  hashKey,
  idempotencyKey,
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
  liveBlogExists,
  loadAuthors,
  moduleConfig,
  rehostImages,
  requireAgent,
} from "@/lib/agent/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// # GET /api/agent/v1/blogs?module=renoweb[&status=pending_review]
export async function GET(request) {
  try {
    const params = new URL(request.url).searchParams;
    const moduleId = moduleParam(params.get("module"));
    await requireAgent(request, { moduleId });
    const status = params.get("status");
    ensure(
      !status || SUBMISSION_STATUSES.includes(status),
      400,
      `"status" must be one of: ${SUBMISSION_STATUSES.join(", ")}.`,
    );
    const snapshot = await adminDb
      .collection(COLLECTIONS.submissions)
      .where("module", "==", moduleId)
      .limit(500)
      .get();
    const submissions = snapshot.docs
      .map((doc) => doc.data())
      .filter((doc) => !status || doc.status === status)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((doc) => {
        const { post, ...rest } = agentView(doc, cmsOrigin());
        return { ...rest, title: post.title };
      });
    return json({ submissions });
  } catch (error) {
    return errorResponse(error);
  }
}

// # POST /api/agent/v1/blogs?module=renoweb — submit a post for human review.
export async function POST(request) {
  try {
    const moduleId = moduleParam(new URL(request.url).searchParams.get("module"));
    const agent = await requireAgent(request, { moduleId, write: true });
    moduleConfig(moduleId);

    // # A retried request with the same Idempotency-Key gets the first answer back.
    const idem = idempotencyKey(request);
    const idemRef = idem
      ? adminDb.collection(COLLECTIONS.idempotency).doc(hashKey(`${agent.keyId}:${idem}`))
      : null;
    if (idemRef) {
      const replay = (await idemRef.get()).data();
      if (replay) {
        return json(JSON.parse(replay.body), replay.status, { "Idempotent-Replay": "true" });
      }
    }

    const body = await readJson(request);
    const authors = await loadAuthors(moduleId);
    const { slug, post, noteToReviewer } = validateSubmission(body, { authors });
    const id = submissionId(moduleId, slug);
    const ref = adminDb.collection(COLLECTIONS.submissions).doc(id);

    const previous = (await ref.get()).data();
    if (previous && EDITABLE_STATUSES.includes(previous.status)) {
      throw new AgentError(
        409,
        `A submission with slug "${slug}" is already ${previous.status}. Revise it with PATCH /api/agent/v1/blogs/${slug}?module=${moduleId}, or choose another slug.`,
      );
    }

    const hosted = await rehostImages(post, moduleId, slug);
    const now = new Date().toISOString();
    const actor = { type: "agent", keyId: agent.keyId, name: agent.name };
    const doc = {
      id,
      module: moduleId,
      slug,
      status: "pending_review",
      revision: (previous?.revision || 0) + 1,
      post: hosted,
      noteToReviewer: noteToReviewer || "",
      reviewerNote: null,
      liveSlugExists: await liveBlogExists(moduleId, slug),
      agent: actor,
      createdAt: now,
      updatedAt: now,
      reviewedAt: null,
      reviewedBy: null,
      publishedSlug: null,
      // # A resubmission after a rejection or publish keeps the earlier trail.
      history: [
        ...(previous?.history || []),
        { type: previous ? "resubmitted" : "submitted", actor, at: now },
      ].slice(-50),
    };
    const response = agentView(doc, cmsOrigin());

    await adminDb.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data();
      if (current && EDITABLE_STATUSES.includes(current.status)) {
        throw new AgentError(409, `A submission with slug "${slug}" was just created. Use PATCH.`);
      }
      tx.set(ref, doc);
      if (idemRef) {
        tx.set(idemRef, {
          status: 201,
          body: JSON.stringify(response),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }
    });
    await audit({ action: "submission.created", submissionId: id, module: moduleId, actor });
    return json(response, 201);
  } catch (error) {
    return errorResponse(error);
  }
}
