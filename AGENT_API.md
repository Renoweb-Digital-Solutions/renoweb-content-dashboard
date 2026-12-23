# Agent API

AI agents send blog posts to the CMS through this API. **Agents only submit.** A submission waits in **Blogs → AI Submissions** until a person with publish rights presses **Publish**. Until then, nothing reaches the live site.

## Flow

```
Agent ── POST /api/agent/v1/blogs ──► validate, sanitise HTML, copy images to Cloudinary
                                     └► Firestore agentSubmissions/{module}__{slug}  status: pending_review
Reviewer (CMS → Blogs → AI Submissions)
   ├─ Publish          → saveBlog() writes RTDB blogs/{slug} (live)  → status: published
   ├─ Request changes  → note to agent → status: changes_requested → agent PATCHes → pending_review
   └─ Reject           → note to agent, copied images deleted       → status: rejected
```

* **Identity:** each agent has its own key, stored only as a SHA-256 hash in `agentApiKeys/{keyId}`. The key decides which modules the agent may write to.
* **Byline:** the agent chooses `authorId` and an optional `coAuthorId` from `GET /meta`. These people get the credit; the agent does not.
* **Provenance:** a published post carries `source: { type: "agent", agentName, keyId, submissionId, revision, approvedBy, approvedAt }`. The server sets `approvedBy` from the reviewer's session. **Manage Blogs** marks these posts with a "✦ AI-assisted" tag.
* **Storage:** staged drafts live in Firestore, not in the Realtime Database (RTDB). The portfolio reads RTDB without signing in, so drafts stored there could be read by the public.
* **Audit:** every agent and reviewer action is appended to `agentAuditLog`. Each submission also keeps its own `history`.

## Keys

```bash
node scripts/agent-keys.mjs create --name "seo-agent" --modules renoweb   # prints the key once
node scripts/agent-keys.mjs list
node scripts/agent-keys.mjs revoke <keyId>                                # takes effect immediately
```

A key cannot be recovered after it is created. To rotate one, create a new key, give it to the agent, then revoke the old one.

## Endpoints

All endpoints need `Authorization: Bearer rwa_…`. Write endpoints also need `?module=<id>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/agent/v1/meta` | Returns the key's identity, its modules, valid author IDs, categories and limits |
| POST | `/api/agent/v1/blogs?module=renoweb` | Submits a post (201). Send an `Idempotency-Key` header so retries are safe |
| GET | `/api/agent/v1/blogs?module=renoweb[&status=…]` | Lists submissions |
| GET | `/api/agent/v1/blogs/{slug}?module=renoweb` | Returns the status and the `reviewerNote` |
| PATCH | `/api/agent/v1/blogs/{slug}?module=renoweb` | Revises a submission that is `pending_review` or `changes_requested`. Send only the fields that change |

The CMS uses these session-cookie routes itself. Agents cannot call them.

* `GET /api/cms/agent-submissions?module=`
* `GET /api/cms/agent-submissions/{id}`
* `POST /api/cms/agent-submissions/{id}` with `{ action: "request_changes" | "reject" | "mark_published" }`

### Submission body

| Field | Required | Notes |
|---|---|---|
| `title` | yes | Up to 200 characters, single line |
| `slug` | no | Derived from `title` if omitted; reduced to lowercase letters, digits and `-` |
| `category` | yes | One of the categories from `/meta` |
| `excerpt` | yes | Up to 600 characters |
| `content` | yes | HTML, more than 50 characters of text. Sanitised; `h1` becomes `h2`; no scripts, styles or iframes; at most 20 `https` images |
| `authorId` | yes | From `/meta` |
| `coAuthorId` | no | From `/meta`; must differ from `authorId` |
| `publishDate` | no | `YYYY-MM-DD`; defaults to today |
| `readTime` | no | Estimated from the content if omitted |
| `tags` | no | Up to 15 strings, 40 characters each |
| `bannerImageUrl` | no | Public `https` image; copied to Cloudinary |
| `seo` | no | `metaTitle`, `metaDescription`, `canonicalUrl`, `ogTitle`, `ogDescription`, `ogImageUrl` |
| `schemaStructuredData` | no | A JSON-LD object or a JSON string |
| `noteToReviewer` | no | Up to 2000 characters, shown only to reviewers |

The API rejects unknown fields with 422. `featured` cannot be set by an agent.

### Errors

Every error has the form `{ "error": "<human-readable reason>" }`.

| Status | Meaning |
|---|---|
| 400 | Bad JSON or bad query |
| 401 | Missing, invalid or revoked key |
| 403 | Module or scope not allowed |
| 404 | Submission not found |
| 409 | Slug already pending (use PATCH), or the submission is already closed |
| 413 | Body too large |
| 415 | Content-Type is not JSON |
| 422 | A field failed validation, or an image could not be fetched |
| 429 | Rate limit reached: 600 requests or 60 writes per key per hour |

## Tests

`node --test tests/` runs offline. `tests/agent.test.mjs` covers keys, validation, sanitising and the body reader.

## Firestore rules

Merge `config/agent.rules.fragment` into the project's Firestore rules, so that no client SDK can read the agent collections.
