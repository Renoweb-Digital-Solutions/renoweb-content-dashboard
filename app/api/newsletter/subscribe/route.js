import {
  newsletterService,
  requireNewsletterProxy,
} from "@/lib/newsletter/server";
import { errorResponse, json, readBody } from "@/lib/newsletter/security.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request) {
  try {
    // # The shared proxy key and rate-limit identity stay on the server.
    const clientKey = requireNewsletterProxy(request);
    return json(
      await newsletterService({ email: true }).subscribe(
        await readBody(request),
        clientKey,
      ),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
