import {
  confirmationPage,
  linkError,
  newsletterService,
} from "@/lib/newsletter/server";
import { readBody, requireOrigin } from "@/lib/newsletter/security.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    // # Link previews are read-only. Confirmation requires an explicit POST.
    const token = new URL(request.url).searchParams.get("token");
    newsletterService().decodeLink(token, "unsubscribe");
    return confirmationPage({ purpose: "unsubscribe", token });
  } catch (error) {
    return linkError(error, "unsubscribe");
  }
}

export async function POST(request) {
  try {
    requireOrigin(request, process.env.NEWSLETTER_CMS_URL);
    const { token } = await readBody(request, "form");
    await newsletterService().unsubscribe(token);
    return confirmationPage({ purpose: "unsubscribe", complete: true });
  } catch (error) {
    return linkError(error, "unsubscribe");
  }
}
