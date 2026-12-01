import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// # Validation and signing stay independent of Firebase for offline backend tests.
export class NewsletterError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireValue(
  condition,
  status = 400,
  message = "Invalid request.",
) {
  if (!condition) throw new NewsletterError(status, message);
}

export function text(value, max, required = true) {
  requireValue(typeof value === "string" && value.length <= max);
  const result = value.trim();
  requireValue(
    (!required || result.length > 0) && !/[\u0000-\u001f\u007f]/u.test(result),
  );
  return result;
}

export function emailAddress(value) {
  const email = text(value, 254).toLowerCase();
  // # Conservative mailbox syntax blocks recipient lists and header injection.
  requireValue(
    /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/i.test(
      email,
    ),
  );
  requireValue(
    !email.includes("..") && !email.startsWith(".") && !email.includes(".@"),
  );
  return email;
}

export function identifier(value) {
  const id = text(value, 180);
  requireValue(/^[a-zA-Z0-9_-]+$/.test(id));
  return id;
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function secret(value) {
  requireValue(
    typeof value === "string" && value.length >= 32,
    503,
    "Newsletter service is not configured.",
  );
  return value;
}

export function equalSecret(left, right) {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)))
  );
}

export function signToken(payload, key) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${createHmac("sha256", secret(key)).update(encoded).digest("base64url")}`;
}

export function verifyToken(token, purpose, key, now = Date.now()) {
  requireValue(typeof token === "string" && token.length <= 2048);
  const [encoded, signature, extra] = token.split(".");
  const expected = createHmac("sha256", secret(key))
    .update(encoded || "")
    .digest("base64url");
  requireValue(
    !extra && equalSecret(signature, expected),
    400,
    "Invalid or expired link.",
  );
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString());
  } catch {
    throw new NewsletterError(400, "Invalid or expired link.");
  }
  requireValue(
    payload?.purpose === purpose &&
      Number.isSafeInteger(payload.exp) &&
      payload.exp > now,
    400,
    "Invalid or expired link.",
  );
  return payload;
}

export function trustedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new NewsletterError(503, "Newsletter URL is not configured.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  requireValue(
    (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash,
    503,
    "Newsletter URL is not configured.",
  );
  return url.origin;
}

export function requireOrigin(request, origin) {
  requireValue(
    request.headers.get("origin") === trustedUrl(origin),
    403,
    "Request origin is not allowed.",
  );
  requireValue(
    request.headers.get("sec-fetch-site") !== "cross-site",
    403,
    "Request origin is not allowed.",
  );
}

export async function authorizeNewsletterUser({
  cookie,
  verifySession,
  loadUser,
}) {
  requireValue(cookie, 401, "Please sign in.");
  let uid;
  try {
    uid = (await verifySession(cookie, true)).uid;
  } catch {
    throw new NewsletterError(401, "Please sign in.");
  }
  requireValue(
    typeof uid === "string" && uid.length > 0,
    401,
    "Please sign in.",
  );
  const user = await loadUser(uid);
  // # Re-read the profile each time so deactivation revokes an existing session.
  requireValue(
    user?.active === true &&
      (user.role === "admin" || user.permissions?.publishPosts === true),
    403,
    "You do not have permission to manage newsletters.",
  );
  return uid;
}

export async function readBody(
  request,
  format = "json",
  { timeoutMs = 5000 } = {},
) {
  const type = request.headers.get("content-type")?.split(";")[0].trim();
  requireValue(
    type ===
      (format === "json"
        ? "application/json"
        : "application/x-www-form-urlencoded"),
    415,
    "Unsupported content type.",
  );
  const reader = request.body?.getReader();
  requireValue(reader, 400);
  const chunks = [];
  let size = 0;
  let timer;
  // # Bound slow/chunked uploads as well as total bytes on self-hosted servers.
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new NewsletterError(408, "Request timed out.")),
      timeoutMs,
    );
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new NewsletterError(413, "Request is too large.");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  try {
    const raw = Buffer.concat(chunks).toString("utf8");
    const body =
      format === "json"
        ? JSON.parse(raw)
        : Object.fromEntries(new URLSearchParams(raw));
    requireValue(body && typeof body === "object" && !Array.isArray(body));
    return body;
  } catch (error) {
    if (error instanceof NewsletterError) throw error;
    throw new NewsletterError(400, "Invalid request body.");
  }
}

export function escapeHtml(value = "") {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );
}

// # Never let browsers or CDNs retain subscriber data or signed confirmation links.
export const privateHeaders = {
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function json(data, status = 200) {
  return Response.json(data, { status, headers: privateHeaders });
}

export function errorResponse(error) {
  if (!(error instanceof NewsletterError))
    console.error("Newsletter operation failed.");
  return json(
    {
      error:
        error instanceof NewsletterError
          ? error.message
          : "Newsletter operation failed. Please try again later.",
    },
    error instanceof NewsletterError ? error.status : 500,
  );
}
