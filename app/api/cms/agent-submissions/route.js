import { adminDb } from "@/lib/firebase-admin";
import { SUBMISSION_STATUSES, errorResponse, json, moduleParam } from "@/lib/agent/core.mjs";
import { COLLECTIONS } from "@/lib/agent/server";
import { requireReviewer } from "@/lib/agent/reviewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// # GET /api/cms/agent-submissions?module=renoweb — list for the "AI submissions" tab.
export async function GET(request) {
  try {
    const reviewer = await requireReviewer(request);
    const moduleId = moduleParam(new URL(request.url).searchParams.get("module"));
    const snapshot = await adminDb
      .collection(COLLECTIONS.submissions)
      .where("module", "==", moduleId)
      .limit(500)
      .get();
    const counts = Object.fromEntries(SUBMISSION_STATUSES.map((status) => [status, 0]));
    const submissions = snapshot.docs
      .map((doc) => doc.data())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((doc) => {
        counts[doc.status] = (counts[doc.status] || 0) + 1;
        return {
          id: doc.id,
          slug: doc.slug,
          status: doc.status,
          revision: doc.revision,
          title: doc.post?.title || "",
          category: doc.post?.category || "",
          author: doc.post?.author?.name || "",
          coAuthor: doc.post?.coAuthor?.name || "",
          bannerUrl: doc.post?.bannerUrl || "",
          agentName: doc.agent?.name || "agent",
          liveSlugExists: Boolean(doc.liveSlugExists),
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        };
      });
    return json({ counts, submissions, canPublish: reviewer.canPublish });
  } catch (error) {
    return errorResponse(error);
  }
}
