import { BLOG_CATEGORIES, LIMITS, errorResponse, json } from "@/lib/agent/core.mjs";
import { loadAuthors, moduleConfig, requireAgent } from "@/lib/agent/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// # GET /api/agent/v1/meta — who the key is, and the valid values for a submission.
export async function GET(request) {
  try {
    const agent = await requireAgent(request);
    const modules = [];
    for (const moduleId of agent.modules) {
      let config;
      try {
        config = moduleConfig(moduleId);
      } catch {
        continue;
      }
      const authors = Object.values(await loadAuthors(moduleId)).map(
        ({ id, name, role }) => ({ id, name, role }),
      );
      modules.push({ id: moduleId, name: config.name, authors });
    }
    return json({
      agent: { keyId: agent.keyId, name: agent.name, scopes: agent.scopes },
      modules,
      categories: BLOG_CATEGORIES,
      limits: {
        titleChars: LIMITS.title,
        excerptChars: LIMITS.excerpt,
        minContentTextChars: LIMITS.minContentText + 1,
        maxContentChars: LIMITS.contentChars,
        maxInlineImages: LIMITS.inlineImages,
        maxTags: LIMITS.tags,
        requestsPerHour: 600,
        writesPerHour: 60,
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
