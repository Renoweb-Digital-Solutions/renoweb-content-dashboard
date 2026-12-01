# Newsletter operation and security

The CMS owns newsletter data and sends mail. The public portfolio calls its own
`/api/newsletter/subscribe` route, which forwards a bounded request to the CMS
using a private service key. No browser reads or writes subscriber documents.

## Required deployment configuration

Set these values through Doppler or the hosting secret manager. Never commit real
credentials or prefix secrets with `NEXT_PUBLIC_`.

| CMS setting | Value |
| --- | --- |
| `NEWSLETTER_CMS_URL` | Canonical CMS origin, e.g. `https://cms.example.com` |
| `NEWSLETTER_TOKEN_SECRET` | Independent random secret of at least 32 characters |
| `NEWSLETTER_PROXY_SECRET` | Independent random secret of at least 32 characters, shared with the portfolio server |
| `NEWSLETTER_PORTFOLIO_URLS` | JSON mapping each enabled module to its own canonical public origin |
| `SMTP_HOST`, `SMTP_PORT` | SMTP hostname and port `465` or `587` |
| `SMTP_USER`, `SMTP_PASS` | SMTP credentials |
| `SMTP_FROM` | Verified sender mailbox; defaults to `SMTP_USER` if it is a mailbox |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | Existing private Firebase service account |

For example, the URL mapping may contain
`{"renoweb":"https://renowebhq.com","flawdits":"https://your-flawdits-domain.example"}`.
Do not enable another module with a guessed domain. Unconfigured module origins
fail closed instead of linking to Renoweb by mistake. Origins must use HTTPS;
HTTP is accepted only for loopback development.

| Portfolio setting | Value |
| --- | --- |
| `NEWSLETTER_PUBLIC_ORIGIN` | Canonical origin of this portfolio deployment |
| `NEWSLETTER_CMS_URL` | Same canonical CMS origin as above |
| `NEWSLETTER_PROXY_SECRET` | Same private proxy secret as above |
| `NEWSLETTER_MODULE_ID` | Module owned by this website; defaults to `renoweb` |
| `NEWSLETTER_TRUSTED_IP_HEADER` | Optional single-IP header that the trusted ingress **overwrites** |

Do not trust a client-supplied `X-Forwarded-For`. Without a verified ingress header,
all visitors intentionally share the small signup budget. Configure the correct
header for the actual hosting platform before opening registration broadly. Keep
the origin server inaccessible around that ingress if relying on its IP header.

Generate separate secrets, for example with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
Rotating the token secret invalidates outstanding confirmation/unsubscribe links.
Restart/redeploy both applications after configuring them.

## Firestore rules are a deployment requirement

Local API changes cannot override deployed Firestore rules. Before enabling this
flow, merge the inventory in `config/newsletter.rules.fragment` into the **actual**
Firestore rules and deny all client access to every listed collection, including
authenticated CMS clients. Only Firebase Admin SDK should access these collections.

Remove the old public newsletter-create rule. Also exclude newsletter collections
from every broad authenticated/admin/wildcard allow rule. Firestore combines
overlapping allows with OR; adding `allow ...: if false` alone cannot override a
broader allow. Preserve the unrelated content and user rules while doing this.
Do not deploy the fragment as a replacement ruleset.

See Firebase's [overlapping rules guidance](https://firebase.google.com/docs/firestore/security/rules-structure#overlapping_match_statements)
when merging the policy. Server-only access depends on the deployed rules, not on
hiding a collection name or removing a client SDK import.

Verify the merged policy with the Firebase Rules emulator or Console simulator:
anonymous users, ordinary writers, and authenticated browser admins must all be
denied direct subscriber reads/writes and writes to campaign, suppression, pending,
and rate-limit documents. Server Admin SDK operations remain available. No live
rules are downloaded or deployed by the local test command.

Consider TTL policies on `newsletterPending.expiresAt` and
`newsletterLimits.expiresAt` to remove expired pending PII and counters. Expired
confirmation links are rejected even before TTL deletion. Retain campaign and
suppression records: deleting them can permit duplicate mail or undo opt-outs.

## Behavior and limits

- Subscriber viewing, deletion, and broadcasting require a verified, non-revoked
  CMS session and an active admin or exact `publishPosts: true` permission.
- Mutations require the exact configured CMS origin. Responses containing PII or
  tokens use `no-store`; confirmation pages forbid framing and scripts.
- Signup is limited transactionally across instances: five attempts per client
  per hour and 100 globally per hour. A mailbox receives at most one confirmation
  per 24 hours. Existing and pending mailboxes receive the same public response.
- New subscribers must confirm possession of their mailbox. GET previews are
  read-only; an explicit same-origin form POST consumes the confirmation.
- Unsubscribe links are signed, expire after one year, and bind the module,
  subscriber, normalized address, and consent version. They require a confirmation
  POST. An opt-out also suppresses duplicate legacy records. Confirming a fresh
  subscription is the only public way to lift that suppression.
- Valid link submissions are limited to ten per token per hour and 1,000 globally
  per hour. Forged tokens are rejected before any database access.
- Existing subscriber records are treated as prior opt-ins. Their historical
  consent is not independently verified by this code. Review that list before
  sending the first campaign; malformed addresses or unsupported legacy IDs are skipped.
- Content title, summary, ID, and destination are loaded from the saved RTDB
  record, rather than accepting arbitrary email content from a request. Scheduled
  or draft entries cannot start a campaign. Public routes are `/blog/`,
  `/portfolio/`, `/case-studies/`, and `/research-hub/` respectively.
- A permanent campaign record allows only one campaign per module/content type/ID,
  including after an edit. Renaming an ID creates a different content identity.
  Normalized duplicate recipient addresses receive at most one attempt per campaign.
- Campaigns contain at most 2,000 source documents. Larger lists fail before any
  sending; use a dedicated queue/provider integration before increasing that cap.
- Each request processes at most ten recipients with five simultaneous sends.
  The editor processes successive batches. If interrupted, save the same item
  with notifications enabled to resume remaining batches. Six new campaigns per
  module per hour and 600 editor operations per user per hour are allowed.
- A durable lease prevents simultaneous processing. Batches are reserved **before**
  SMTP, so process crashes cannot cause automatic resends. After the 90-second
  lease expires, unfinished attempts are reported as uncertain and skipped.
- SMTP acceptance does not prove inbox delivery. SMTP has no exactly-once
  transaction with Firestore: ambiguous/failed attempts are never automatically
  retried. This deliberately prefers a missed email over duplicate announcements.
  An unsubscribe cannot recall a message already handed to SMTP.
- SMTP requires TLS and certificate validation. File/URL attachment loading is
  disabled. Email markup is escaped, body sizes are bounded, and API errors do
  not expose provider exceptions, credentials, or subscriber details.

## Dependency security maintenance

The CMS uses Next.js 16.4.6 and Nodemailer 10.6.2; the portfolio stays on the
Next.js 15 line at 15.5.29. Lockfiles include nonbreaking advisory fixes. Restart
existing dev servers after installation; a process already running continues to
use its old code until restarted.

Both projects override the Firebase client's older pinned gRPC dependency to the
patched 1.x line. The portfolio overrides Next.js 15's pinned PostCSS dependency
to the patched 8.x line. CMS overrides `google-gax` and `teeny-request` to UUID
11.1.1 or newer within 11.x: their installed JavaScript callers use only `v4()`,
which retains the CommonJS API. This fixes the upstream UUID buffer-bounds
[advisory](https://github.com/uuidjs/uuid/security/advisories/GHSA-w5hq-g745-h8pq)
without upgrading the Firebase Admin major version. Reassess these overrides
when updating the parent libraries.

The remaining portfolio development-tool advisories concern `glob`/`minimatch`;
they are excluded from production dependencies. Do not apply `npm audit fix
--force` blindly or downgrade Firebase based on its suggested workaround. Check
the current advisory output when scheduling a tooling upgrade.

## Backend verification commands

From the CMS directory:

```powershell
node --test tests/newsletter.test.mjs
```

From the portfolio directory:

```powershell
node --test tests/newsletter-proxy.test.mjs
```

These are backend-only checks with a transactional database double and fake SMTP.
They do not verify deployed rules, hosting headers, real SMTP, inbox delivery, or
the frontend UI. No browser tests or screenshots are required by this workflow.
