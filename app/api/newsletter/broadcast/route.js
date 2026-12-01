import {
  newsletterService,
  requireNewsletterUser,
} from "@/lib/newsletter/server";
import { errorResponse, json, readBody } from "@/lib/newsletter/security.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request) {
  try {
    // # Verify identity and permission before accessing subscribers or SMTP.
    const uid = await requireNewsletterUser(request, { mutation: true });
    const service = newsletterService({ email: true });
    await service.rateLimit([{ key: "editor:" + uid, limit: 600 }]);
    return json(await service.broadcast(await readBody(request), uid));
  } catch (error) {
    return errorResponse(error);
  }
}
