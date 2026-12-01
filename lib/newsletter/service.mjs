import { randomUUID } from "node:crypto";
import {
  digest,
  emailAddress,
  escapeHtml,
  identifier,
  NewsletterError,
  requireValue,
  signToken,
  text,
  trustedUrl,
  verifyToken,
} from "./security.mjs";

const HOUR = 60 * 60 * 1000;
const MAX_RECIPIENTS = 2000;
const CONTENT = {
  blogs: {
    collection: "blogs",
    route: "blog",
    label: "blog post",
    excerpt: "excerpt",
  },
  projects: {
    collection: "projects",
    route: "portfolio",
    label: "project",
    excerpt: "excerpt",
  },
  case_studies: {
    collection: "case-studies",
    route: "case-studies",
    label: "case study",
    excerpt: "about_client",
  },
  research_hub: {
    collection: "research-hub",
    route: "research-hub",
    label: "research article",
    excerpt: "abstract",
  },
};

// # Dependencies are injected: tests cannot accidentally reach Firebase or SMTP.
// # Admin SDK calls bypass rules, so every public entry point validates its scope.
export function createNewsletterService({
  db,
  modules,
  config,
  sendMail,
  loadContent,
  now = Date.now,
}) {
  function moduleConfig(moduleId) {
    requireValue(
      typeof moduleId === "string" && Object.hasOwn(modules, moduleId),
      400,
      "Invalid website.",
    );
    return modules[moduleId];
  }

  function subscribers(moduleId) {
    moduleConfig(moduleId);
    return db.collection(
      moduleId === "renoweb"
        ? "newsletterSubscribers"
        : `${moduleId}_newsletterSubscribers`,
    );
  }

  function identity(moduleId, email) {
    return digest(`${moduleId}:${emailAddress(email)}`);
  }

  function suppression(moduleId, email) {
    return db
      .collection("newsletterSuppressions")
      .doc(identity(moduleId, email));
  }

  // # Distributed counters are transactional, including concurrent app instances.
  // # Expiry fields may be TTL-indexed, but correctness never depends on TTL cleanup.
  async function rateLimit(scopes) {
    const time = now();
    await db.runTransaction(async (tx) => {
      const refs = scopes.map(({ key, window = HOUR }) =>
        db
          .collection("newsletterLimits")
          .doc(digest(`${key}:${Math.floor(time / window)}`)),
      );
      const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
      snapshots.forEach((snapshot, index) => {
        requireValue(
          (snapshot.data()?.count || 0) < scopes[index].limit,
          429,
          "Too many requests. Please try again later.",
        );
      });
      refs.forEach((ref, index) =>
        tx.set(ref, {
          count: (snapshots[index].data()?.count || 0) + 1,
          expiresAt: new Date(time + (scopes[index].window || HOUR) * 2),
        }),
      );
    });
  }

  function publicLink(purpose, payload, duration) {
    const token = signToken(
      { ...payload, purpose, exp: now() + duration },
      config.tokenSecret,
    );
    return `${trustedUrl(config.cmsUrl)}/api/newsletter/${purpose}?token=${encodeURIComponent(token)}`;
  }

  const genericSubscription = {
    success: true,
    message:
      "If confirmation is needed, check your inbox to confirm your subscription.",
  };

  async function subscribe(body, clientKey) {
    const moduleId = body.moduleId || "renoweb";
    moduleConfig(moduleId);
    const email = emailAddress(body.email);
    const name = text(body.name, 100);
    const company = text(body.company ?? "", 160, false);
    const phone = text(body.phone ?? "", 40, false);
    // # A server-authenticated proxy supplies this opaque key, never a browser.
    requireValue(
      typeof clientKey === "string" && /^[a-f0-9]{64}$/.test(clientKey),
      403,
    );
    await rateLimit([
      { key: "subscribe:global", limit: 100 },
      { key: `subscribe:client:${clientKey}`, limit: 5 },
    ]);
    const emailId = identity(moduleId, email);
    const pendingRef = db.collection("newsletterPending").doc(emailId);
    const token = randomUUID();
    // # Never update an existing subscriber's PII from an unauthenticated request.
    // # A cooldown and generic response prevent mailbox probing and mail bombing.
    const shouldSend = await db.runTransaction(async (tx) => {
      const pending = await tx.get(pendingRef);
      const current = await tx.get(subscribers(moduleId).doc(emailId));
      const legacy = await tx.get(
        subscribers(moduleId).where("email", "==", email).limit(1),
      );
      const suppressed = await tx.get(suppression(moduleId, email));
      if (
        ((current.exists || !legacy.empty) && !suppressed.exists) ||
        (pending.data()?.requestedAt || 0) > now() - 24 * HOUR
      )
        return false;
      tx.set(pendingRef, {
        moduleId,
        email,
        name,
        company,
        phone,
        tokenHash: digest(token),
        requestedAt: now(),
        expiresAt: new Date(now() + 24 * HOUR),
      });
      return true;
    });
    if (shouldSend) {
      const link = publicLink(
        "confirm",
        { moduleId, id: emailId, nonce: token },
        24 * HOUR,
      );
      // # A failed/ambiguous SMTP attempt retains its cooldown; never blindly retry.
      await sendMail({
        to: email,
        subject: "Confirm your newsletter subscription",
        text: `Confirm your newsletter subscription: ${link}\nIf you did not request this, ignore this email. The link expires in 24 hours.`,
        html: `<p>Confirm your newsletter subscription:</p><p><a href="${escapeHtml(link)}">Confirm subscription</a></p><p>If you did not request this, ignore this email. The link expires in 24 hours.</p>`,
      });
    }
    return genericSubscription;
  }

  function decodeLink(token, purpose) {
    const payload = verifyToken(token, purpose, config.tokenSecret, now());
    moduleConfig(payload.moduleId);
    identifier(payload.id);
    return payload;
  }

  async function confirm(token) {
    const payload = decodeLink(token, "confirm");
    await rateLimit([
      { key: "links:global", limit: 1000 },
      { key: `link:${digest(token)}`, limit: 10 },
    ]);
    const pendingRef = db.collection("newsletterPending").doc(payload.id);
    await db.runTransaction(async (tx) => {
      const pending = await tx.get(pendingRef);
      const data = pending.data();
      requireValue(
        data &&
          data.moduleId === payload.moduleId &&
          data.tokenHash === digest(String(payload.nonce)) &&
          data.requestedAt + 24 * HOUR > now(),
        400,
        "Invalid, expired, or already used link.",
      );
      const ref = subscribers(payload.moduleId).doc(payload.id);
      // # A fresh consent version invalidates older unsubscribe links when this
      // # normalized document ID is reused for a new confirmed subscription.
      tx.set(ref, {
        name: data.name,
        email: data.email,
        company: data.company,
        phone: data.phone,
        subscribedAt: new Date(now()).toISOString(),
        confirmedAt: new Date(now()).toISOString(),
        consentVersion: randomUUID(),
      });
      // # Only possession of the mailbox confirmation can lift an old suppression.
      tx.delete(suppression(payload.moduleId, data.email));
      tx.delete(pendingRef);
    });
    return { success: true };
  }

  function consentVersion(row, id) {
    return digest(String(row.consentVersion || row.subscribedAt || id));
  }

  async function remove(moduleId, id, emailHash = null, version = null) {
    identifier(id);
    await db.runTransaction(async (tx) => {
      const ref = subscribers(moduleId).doc(id);
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) return;
      const email = emailAddress(snapshot.data().email);
      if (emailHash)
        requireValue(
          identity(moduleId, email) === emailHash,
          400,
          "Invalid link.",
        );
      if (version) {
        // # A canonical consent supersedes every legacy duplicate's consent. An
        // # old link must not suppress an address that has since opted in again.
        const canonical = await tx.get(
          subscribers(moduleId).doc(identity(moduleId, email)),
        );
        const current = canonical.exists ? canonical : snapshot;
        requireValue(
          consentVersion(current.data(), current.id) === version,
          400,
          "This link belongs to an earlier subscription.",
        );
      }
      // # Suppress the normalized address as well as removing this document; old
      // # duplicate records must never keep receiving mail after an unsubscribe.
      tx.set(suppression(moduleId, email), { removedAt: now() });
      tx.delete(
        db.collection("newsletterPending").doc(identity(moduleId, email)),
      );
      tx.delete(ref);
    });
    return { success: true };
  }

  async function unsubscribe(token) {
    const payload = decodeLink(token, "unsubscribe");
    requireValue(
      typeof payload.emailHash === "string" &&
        /^[a-f0-9]{64}$/.test(payload.emailHash),
    );
    requireValue(
      typeof payload.version === "string" &&
        /^[a-f0-9]{64}$/.test(payload.version),
    );
    await rateLimit([
      { key: "links:global", limit: 1000 },
      { key: `link:${digest(token)}`, limit: 10 },
    ]);
    return remove(
      payload.moduleId,
      payload.id,
      payload.emailHash,
      payload.version,
    );
  }

  async function list(moduleId, cursor) {
    let query = subscribers(moduleId).orderBy("__name__").limit(101);
    if (cursor) query = query.startAfter(identifier(cursor));
    const snapshot = await query.get();
    const docs = snapshot.docs.slice(0, 100);
    const data = [];
    for (const doc of docs) {
      const row = doc.data();
      let email;
      try {
        identifier(doc.id);
        email = emailAddress(row.email);
      } catch {
        continue;
      }
      if ((await suppression(moduleId, email).get()).exists) continue;
      data.push({
        id: doc.id,
        email,
        name: typeof row.name === "string" ? row.name.slice(0, 100) : "",
        company:
          typeof row.company === "string" ? row.company.slice(0, 160) : "",
        phone: typeof row.phone === "string" ? row.phone.slice(0, 40) : "",
        subscribedAt:
          typeof row.subscribedAt === "string" ? row.subscribedAt : null,
      });
    }
    return { data, cursor: snapshot.docs.length > 100 ? docs.at(-1).id : null };
  }

  // # Content metadata comes from the saved RTDB entry, never from an email payload
  // # supplied by the browser. One permanent campaign per website/type/content ID.
  async function broadcast({ moduleId, contentType, contentId }, uid) {
    const website = moduleConfig(moduleId);
    requireValue(
      Object.hasOwn(CONTENT, contentType) &&
        website.submodules.includes(contentType),
    );
    identifier(contentId);
    const kind = CONTENT[contentType];
    const campaignId = digest(`${moduleId}:${contentType}:${contentId}`);
    const campaignRef = db.collection("newsletterCampaigns").doc(campaignId);
    let campaign = (await campaignRef.get()).data();
    if (!campaign) {
      const origin = trustedUrl(config.portfolioUrls[moduleId]);
      const entry = await loadContent(moduleId, kind.collection, contentId);
      requireValue(
        entry && typeof entry === "object",
        404,
        "Published content was not found.",
      );
      requireValue(
        !entry.status || entry.status === "published",
        409,
        "Content is not published.",
      );
      requireValue(
        !entry.publishDate || Date.parse(entry.publishDate) <= now(),
        409,
        "Content is scheduled for later.",
      );
      const title = text(entry.title, 250);
      // # Bound source text BEFORE stripping markup, so malformed legacy HTML
      // # cannot cause an unbounded regex scan. Escape again at the HTML boundary.
      const excerpt =
        typeof entry[kind.excerpt] === "string"
          ? entry[kind.excerpt]
              .slice(0, 4000)
              .replace(/<[^>]*>/g, " ")
              .replace(/[\u0000-\u001f\u007f]/g, " ")
              .slice(0, 1000)
          : "";
      const snapshot = await subscribers(moduleId)
        .limit(MAX_RECIPIENTS + 1)
        .get();
      requireValue(
        snapshot.docs.length <= MAX_RECIPIENTS,
        409,
        "This list exceeds the safe campaign limit. Contact an administrator.",
      );
      const recipients = [];
      const seen = new Set();
      for (const doc of snapshot.docs) {
        let email;
        try {
          identifier(doc.id);
          email = emailAddress(doc.data().email);
        } catch {
          continue;
        }
        const emailHash = identity(moduleId, email);
        if (seen.has(emailHash)) continue;
        seen.add(emailHash);
        recipients.push({ id: doc.id, emailHash });
      }
      await rateLimit([{ key: `campaign:${moduleId}`, limit: 6 }]);
      await db.runTransaction(async (tx) => {
        if ((await tx.get(campaignRef)).exists) return;
        tx.set(campaignRef, {
          recipients,
          moduleId,
          title,
          excerpt,
          label: kind.label,
          url: `${origin}/${kind.route}/${encodeURIComponent(contentId)}`,
          next: 0,
          sent: 0,
          failed: 0,
          skipped: 0,
          uncertain: 0,
          status: recipients.length ? "sending" : "completed",
          createdBy: uid,
          createdAt: now(),
          leaseUntil: 0,
        });
      });
    }

    // # Claim a small batch durably BEFORE SMTP. After a process dies we do not
    // # resend an ambiguous attempt: SMTP cannot provide exactly-once delivery.
    // # An expired lease records that batch as uncertain and resumes later batches.
    const leaseId = randomUUID();
    const batch = await db.runTransaction(async (tx) => {
      campaign = (await tx.get(campaignRef)).data();
      if (campaign.status === "completed") return [];
      requireValue(
        campaign.leaseUntil <= now(),
        409,
        "This newsletter is already being processed. Try again shortly.",
      );
      const uncertain = campaign.uncertain + (campaign.inFlight || 0);
      const recipients = campaign.recipients.slice(
        campaign.next,
        campaign.next + 10,
      );
      tx.update(campaignRef, {
        next: campaign.next + recipients.length,
        leaseId,
        leaseUntil: now() + 90_000,
        inFlight: recipients.length,
        uncertain,
        status: recipients.length ? "sending" : "completed",
      });
      return recipients;
    });

    let sent = 0,
      failed = 0,
      skipped = 0;
    try {
      for (let offset = 0; offset < batch.length; offset += 5) {
        await Promise.allSettled(
          batch.slice(offset, offset + 5).map(async ({ id, emailHash }) => {
            const snapshot = await subscribers(moduleId).doc(id).get();
            if (!snapshot.exists) {
              skipped++;
              return;
            }
            let email;
            try {
              email = emailAddress(snapshot.data().email);
            } catch {
              skipped++;
              return;
            }
            if (
              identity(moduleId, email) !== emailHash ||
              (await suppression(moduleId, email).get()).exists
            ) {
              skipped++;
              return;
            }
            const canonical = await subscribers(moduleId).doc(emailHash).get();
            const consent = canonical.exists ? canonical : snapshot;
            const link = publicLink(
              "unsubscribe",
              {
                moduleId,
                id,
                emailHash,
                version: consentVersion(consent.data(), consent.id),
              },
              365 * 24 * HOUR,
            );
            try {
              await sendMail({
                to: email,
                subject: `New ${campaign.label}: ${campaign.title}`,
                text: `New ${campaign.label}: ${campaign.title}\n\n${campaign.excerpt}\n\nRead more: ${campaign.url}\n\nUnsubscribe: ${link}`,
                html: `<h2>New ${escapeHtml(campaign.label)}</h2><h3>${escapeHtml(campaign.title)}</h3><p>${escapeHtml(campaign.excerpt)}</p><p><a href="${escapeHtml(campaign.url)}">Read more</a></p><p><a href="${escapeHtml(link)}">Unsubscribe</a></p>`,
              });
              sent++;
            } catch (error) {
              // # A negative SMTP response is a known failure. A disconnect or
              // # deadline may occur after acceptance; leave it unaccounted so
              // # finalization records an uncertain outcome instead of a false
              // # delivery claim. Neither outcome is automatically retried.
              if (
                Number.isInteger(error?.responseCode) &&
                error.responseCode >= 400
              )
                failed++;
            }
          }),
        );
      }
    } finally {
      // # A lost lease cannot overwrite a newer worker's totals. Exceptions leave
      // # unaccounted attempts uncertain rather than causing duplicate messages.
      if (batch.length)
        await db.runTransaction(async (tx) => {
          const current = (await tx.get(campaignRef)).data();
          if (current.leaseId !== leaseId) return;
          tx.update(campaignRef, {
            sent: current.sent + sent,
            failed: current.failed + failed,
            skipped: current.skipped + skipped,
            uncertain:
              current.uncertain + batch.length - sent - failed - skipped,
            inFlight: 0,
            leaseUntil: 0,
            status:
              current.next >= current.recipients.length
                ? "completed"
                : "sending",
          });
        });
    }
    const result = (await campaignRef.get()).data();
    return {
      success: true,
      done: result.status === "completed",
      total: result.recipients.length,
      sent: result.sent,
      failed: result.failed,
      skipped: result.skipped,
      uncertain: result.uncertain,
    };
  }

  return {
    subscribe,
    confirm,
    unsubscribe,
    decodeLink,
    list,
    remove,
    broadcast,
    rateLimit,
    moduleConfig,
  };
}
