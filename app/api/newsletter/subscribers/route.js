import {
  newsletterService,
  requireNewsletterUser,
} from "@/lib/newsletter/server";
import { errorResponse, json, readBody } from "@/lib/newsletter/security.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const uid = await requireNewsletterUser(request);
    const service = newsletterService();
    await service.rateLimit([{ key: "list:" + uid, limit: 300 }]);
    const params = new URL(request.url).searchParams;
    return json(
      await service.list(params.get("moduleId"), params.get("cursor")),
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request) {
  try {
    const uid = await requireNewsletterUser(request, { mutation: true });
    const service = newsletterService();
    await service.rateLimit([{ key: "editor:" + uid, limit: 600 }]);
    const { moduleId, id } = await readBody(request);
    return json(await service.remove(moduleId, id));
  } catch (error) {
    return errorResponse(error);
  }
}
