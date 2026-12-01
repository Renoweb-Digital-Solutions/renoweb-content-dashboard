import nodemailer from "nodemailer";
import { cookies } from "next/headers";
import { getDatabase } from "firebase-admin/database";
import { adminAuth, adminDb } from "@/lib/firebase-admin";
import cmsConfig from "@/config/cms.json";
import { createNewsletterService } from "./service.mjs";
import {
  authorizeNewsletterUser,
  emailAddress,
  equalSecret,
  errorResponse,
  escapeHtml,
  privateHeaders,
  requireOrigin,
  requireValue,
  secret,
  trustedUrl,
} from "./security.mjs";

function configuration() {
  // # Never build public links from the untrusted request Host or Origin header.
  let portfolioUrls;
  try {
    portfolioUrls = JSON.parse(process.env.NEWSLETTER_PORTFOLIO_URLS || "{}");
  } catch {
    throw new Error("Invalid newsletter configuration.");
  }
  requireValue(
    portfolioUrls &&
      typeof portfolioUrls === "object" &&
      !Array.isArray(portfolioUrls),
    503,
    "Newsletter service is not configured.",
  );
  return {
    cmsUrl: trustedUrl(process.env.NEWSLETTER_CMS_URL),
    tokenSecret: secret(process.env.NEWSLETTER_TOKEN_SECRET),
    portfolioUrls,
  };
}

function mailer() {
  const port = Number(process.env.SMTP_PORT);
  requireValue(
    process.env.SMTP_HOST &&
      [465, 587].includes(port) &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASS,
    503,
    "Newsletter email service is not configured.",
  );
  const from = emailAddress(process.env.SMTP_FROM || process.env.SMTP_USER);
  // # Require encrypted SMTP; prevent templates from loading files or remote URLs.
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return async (message) => {
    let timer;
    const recipient = emailAddress(message.to);
    // # Hard deadlines bound even SMTP servers that keep the socket alive.
    try {
      const result = await Promise.race([
        transport.sendMail({
          ...message,
          // # Use explicit address objects and an SMTP envelope, so mailbox
          // # strings are never interpreted as lists or display-name syntax.
          to: { address: recipient },
          from: { name: "Renoweb", address: from },
          envelope: { from, to: [recipient] },
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            transport.close();
            reject(new Error("SMTP deadline exceeded."));
          }, 15_000);
        }),
      ]);
      requireValue(
        result.accepted?.length === 1,
        502,
        "Email was not accepted.",
      );
    } finally {
      clearTimeout(timer);
    }
  };
}

export function newsletterService({ email = false } = {}) {
  return createNewsletterService({
    db: adminDb,
    modules: Object.fromEntries(
      cmsConfig.modules.map((module) => [module.id, module]),
    ),
    config: configuration(),
    sendMail: email
      ? mailer()
      : async () => {
          throw new Error("Email is disabled for this operation.");
        },
    loadContent: async (moduleId, collection, id) => {
      const path =
        moduleId === "renoweb"
          ? `${collection}/${id}`
          : `${moduleId}/${collection}/${id}`;
      const snapshot = await getDatabase().ref(path).get();
      return snapshot.exists() ? snapshot.val() : null;
    },
  });
}

export async function requireNewsletterUser(
  request,
  { mutation = false } = {},
) {
  if (mutation) requireOrigin(request, process.env.NEWSLETTER_CMS_URL);
  const cookie = (await cookies()).get("session")?.value;
  return authorizeNewsletterUser({
    cookie,
    verifySession: (value, revoked) =>
      adminAuth.verifySessionCookie(value, revoked),
    loadUser: async (uid) =>
      (await adminDb.collection("users").doc(uid).get()).data(),
  });
}

export function requireNewsletterProxy(request) {
  const expected = secret(process.env.NEWSLETTER_PROXY_SECRET);
  requireValue(
    equalSecret(request.headers.get("x-newsletter-key"), expected),
    401,
    "Unauthorized.",
  );
  return request.headers.get("x-newsletter-client");
}

// # GET only displays this form; scanners cannot consume tokens or remove users.
export function confirmationPage({
  purpose,
  token,
  complete = false,
  error = null,
  status = 200,
}) {
  const unsubscribe = purpose === "unsubscribe";
  const title = error
    ? "Unable to complete request"
    : complete
      ? unsubscribe
        ? "Unsubscribed"
        : "Subscription confirmed"
      : unsubscribe
        ? "Unsubscribe from newsletter?"
        : "Confirm your subscription";
  const body = error
    ? `<p>${escapeHtml(error)}</p>`
    : complete
      ? `<p>${unsubscribe ? "You will no longer receive newsletter emails." : "You are now subscribed to the newsletter."}</p>`
      : `<form method="post" action="/api/newsletter/${purpose}"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">${unsubscribe ? "Confirm unsubscribe" : "Confirm subscription"}</button></form>`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        ...privateHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow",
      },
    },
  );
}

export function linkError(error, purpose) {
  const response = errorResponse(error);
  return confirmationPage({
    purpose,
    status: response.status,
    error: response.status < 500 ? error.message : "Please try again later.",
  });
}
