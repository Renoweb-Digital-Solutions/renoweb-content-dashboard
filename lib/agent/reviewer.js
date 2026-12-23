import { cookies } from "next/headers";

import { adminAuth, adminDb } from "@/lib/firebase-admin";
import { AgentError, ensure } from "./core.mjs";
import { cmsOrigin } from "./server";

// # CMS staff reviewing agent submissions. Same session cookie as the dashboard;
// # the Firestore profile is re-read on every call so deactivation applies at once.

export function canPublish(user) {
  return user?.active === true && (user.role === "admin" || user.permissions?.publishPosts === true);
}

export async function requireReviewer(request, { mutation = false, publish = false } = {}) {
  if (mutation) {
    // # The cookie is SameSite=Strict; this check also refuses cross-site posts
    // # from browsers that ignore SameSite.
    const site = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");
    ensure(
      site === "same-origin" || (origin && origin === cmsOrigin()),
      403,
      "Request origin is not allowed.",
    );
  }
  const cookie = (await cookies()).get("session")?.value;
  ensure(cookie, 401, "Please sign in.");
  let decoded;
  try {
    decoded = await adminAuth.verifySessionCookie(cookie, true);
  } catch {
    throw new AgentError(401, "Please sign in.");
  }
  const user = (await adminDb.collection("users").doc(decoded.uid).get()).data();
  ensure(
    user?.active === true &&
      (user.role === "admin" || user.permissions?.editPosts === true),
    403,
    "You do not have permission to review submissions.",
  );
  ensure(!publish || canPublish(user), 403, "You do not have permission to publish posts.");
  return {
    uid: decoded.uid,
    email: user.email || decoded.email || "",
    canPublish: canPublish(user),
  };
}
