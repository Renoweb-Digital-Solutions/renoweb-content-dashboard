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
    newsletterService().decodeLink(token, "confirm");
    return confirmationPage({ purpose: "confirm", token });
  } catch (error) {
    return linkError(error, "confirm");
  }
}

export async function POST(request) {
  try {
    requireOrigin(request, process.env.NEWSLETTER_CMS_URL);
    const { token } = await readBody(request, "form");
    await newsletterService().confirm(token);
    return confirmationPage({ purpose: "confirm", complete: true });
  } catch (error) {
    return linkError(error, "confirm");
  }
}
