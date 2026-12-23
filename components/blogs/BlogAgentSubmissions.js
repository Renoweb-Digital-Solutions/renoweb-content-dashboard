"use client";

import { useMemo, useState } from "react";

import BlogForm from "./Blogform";
import { blogEntryToForm, saveBlog, validateBlogForm } from "@/lib/blogs";
import { getSubmission, reviewSubmission } from "@/lib/agentSubmissions";
import { useNetwork } from "@/lib/networkContext";

// # "AI submissions" tab: posts an agent sent through /api/agent/v1/blogs wait
// # here. Nothing reaches the live site until someone with publish rights
// # presses Publish, which saves through the same saveBlog() as a manual post.

const STATUS = {
  pending_review: { label: "Pending review", dot: "bg-amber-400", text: "text-amber-300", ring: "border-amber-500/30 bg-amber-500/10" },
  changes_requested: { label: "Changes requested", dot: "bg-sky-400", text: "text-sky-300", ring: "border-sky-500/30 bg-sky-500/10" },
  published: { label: "Published", dot: "bg-emerald-400", text: "text-emerald-300", ring: "border-emerald-500/30 bg-emerald-500/10" },
  rejected: { label: "Rejected", dot: "bg-gray-500", text: "text-gray-400", ring: "border-gray-700 bg-gray-800/60" },
};

const FILTERS = [
  { id: "open", label: "Open", match: (s) => s === "pending_review" || s === "changes_requested" },
  { id: "published", label: "Published", match: (s) => s === "published" },
  { id: "rejected", label: "Rejected", match: (s) => s === "rejected" },
  { id: "all", label: "All", match: () => true },
];

export function Sparkle({ className = "h-4 w-4" }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9L12 2zm7 11l.95 2.55L22.5 16.5l-2.55.95L19 20l-.95-2.55L15.5 16.5l2.55-.95L19 13z" />
    </svg>
  );
}

function StatusPill({ status }) {
  const style = STATUS[status] || STATUS.rejected;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${style.ring} ${style.text}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
      {style.label}
    </span>
  );
}

function timeAgo(iso) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return new Date(iso).toLocaleDateString();
}

function formatDate(iso) {
  return iso ? new Date(iso).toLocaleString() : "";
}

// ── Review modal ─────────────────────────────────────────────────────────────

function ReviewModal({ submission, canPublish, moduleId, onClose, onDone }) {
  const { setLoading } = useNetwork();
  const open = submission.status === "pending_review" || submission.status === "changes_requested";
  const [form, setForm] = useState(() =>
    blogEntryToForm({ ...submission.post, id: submission.slug, slug: submission.slug }),
  );
  const [mode, setMode] = useState(null); // "changes" | "reject" | null
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const run = async (task) => {
    setBusy(true);
    setLoading(true);
    setError("");
    try {
      await task();
    } catch (err) {
      console.error(err);
      setError(err.message || "Something went wrong.");
    } finally {
      setBusy(false);
      setLoading(false);
    }
  };

  const publish = () =>
    run(async () => {
      const problem = validateBlogForm(form);
      if (problem) throw new Error(problem);
      const result = await saveBlog(
        moduleId,
        {
          ...form,
          source: {
            type: "agent",
            agentName: submission.agent?.name || "agent",
            keyId: submission.agent?.keyId || "",
            submissionId: submission.id,
            revision: submission.revision,
          },
        },
        {
          confirmOverwrite: async () =>
            window.confirm("A live blog post with this slug already exists. Replace it with this submission?"),
        },
      );
      if (result?.error) throw new Error(result.error);
      if (result?.cancelled) return;
      await reviewSubmission(submission.id, {
        action: "mark_published",
        publishedSlug: result.payload.slug,
      });
      onDone("Published. The post is live.");
    });

  const sendNote = () =>
    run(async () => {
      if (mode === "changes" && !note.trim()) throw new Error("Tell the agent what to change.");
      await reviewSubmission(submission.id, {
        action: mode === "changes" ? "request_changes" : "reject",
        note,
      });
      onDone(mode === "changes" ? "Sent back to the agent." : "Submission rejected.");
    });

  const history = [...(submission.history || [])].reverse();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/80 p-4 backdrop-blur-sm">
      <div className="my-4 w-full max-w-5xl rounded-2xl border border-gray-800 bg-black shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-800 px-6 py-5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-violet-300">
                <Sparkle className="h-3 w-3" /> AI submission
              </span>
              <StatusPill status={submission.status} />
            </div>
            <h3 className="truncate text-sm font-bold text-white">{submission.post?.title}</h3>
            <p className="mt-0.5 text-[11px] text-gray-500">
              Drafted by <span className="text-gray-300">{submission.agent?.name}</span> · revision {submission.revision} ·
              {" "}submitted {formatDate(submission.createdAt)}
              {submission.updatedAt !== submission.createdAt && <> · updated {formatDate(submission.updatedAt)}</>}
            </p>
            <p className="mt-0.5 text-[11px] text-gray-500">
              Byline: <span className="text-gray-300">{submission.post?.author?.name}</span>
              {submission.post?.coAuthor && <>, with <span className="text-gray-300">{submission.post.coAuthor.name}</span></>}
            </p>
          </div>
          <button onClick={onClose} className="p-1 text-gray-600 transition hover:text-white" aria-label="Close">
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="max-h-[68vh] overflow-y-auto px-6 py-6">
          {submission.liveSlugExists && open && (
            <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
              A live post already uses <span className="font-mono">/{submission.slug}</span>. Publishing replaces it.
            </div>
          )}
          {submission.noteToReviewer && (
            <div className="mb-4 rounded-xl border border-violet-500/20 bg-violet-500/5 px-4 py-3">
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-violet-300">Note from the agent</p>
              <p className="whitespace-pre-wrap text-xs text-gray-300">{submission.noteToReviewer}</p>
            </div>
          )}
          {submission.reviewerNote && (
            <div className="mb-4 rounded-xl border border-sky-500/20 bg-sky-500/5 px-4 py-3">
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-sky-300">Last reviewer note</p>
              <p className="whitespace-pre-wrap text-xs text-gray-300">{submission.reviewerNote}</p>
            </div>
          )}
          {!open && (
            <div className="mb-4 rounded-xl border border-gray-800 bg-gray-900/60 px-4 py-3 text-xs text-gray-400">
              This submission is {STATUS[submission.status]?.label.toLowerCase()}. It is shown read-only;
              {submission.status === "published" ? " edit the live post from Manage Blogs." : " the agent can submit it again."}
            </div>
          )}

          <fieldset disabled={!open || busy} className="disabled:opacity-80">
            <BlogForm form={form} setForm={setForm} showHeader={false} />
          </fieldset>

          {history.length > 0 && (
            <div className="mt-6 border-t border-gray-800 pt-4">
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-gray-500">History</p>
              <ul className="space-y-1.5">
                {history.map((item, index) => (
                  <li key={index} className="text-[11px] text-gray-500">
                    <span className="text-gray-400">{formatDate(item.at)}</span> · {item.type.replace("_", " ")} by{" "}
                    {item.actor?.type === "agent" ? `${item.actor.name} (agent)` : item.actor?.email || "a reviewer"}
                    {item.note && <span className="text-gray-400"> — “{item.note}”</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {error && <p className="border-t border-gray-800 px-6 pt-3 text-xs text-red-400">{error}</p>}

        {open && mode && (
          <div className="border-t border-gray-800 px-6 py-4">
            <label className="mb-2 block text-xs font-semibold text-gray-300">
              {mode === "changes" ? "What should the agent change?" : "Reason for rejecting (optional, the agent sees it)"}
            </label>
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              rows={3}
              maxLength={2000}
              className="w-full rounded-xl border border-gray-800 bg-gray-900/50 px-3 py-2 text-sm text-gray-200 outline-none focus:border-blue-500/60"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button onClick={() => setMode(null)} disabled={busy} className="rounded-xl border border-gray-800 bg-gray-900 px-4 py-2 text-xs font-medium text-gray-300 hover:bg-gray-800">
                Back
              </button>
              <button
                onClick={sendNote}
                disabled={busy}
                className={`rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50 ${mode === "changes" ? "bg-sky-600 hover:bg-sky-700" : "bg-red-600 hover:bg-red-700"}`}
              >
                {mode === "changes" ? "Send to agent" : "Reject submission"}
              </button>
            </div>
          </div>
        )}

        {open && !mode && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-800 px-6 py-4">
            <p className="text-[11px] text-gray-600">
              Your edits above are applied when you publish. Requesting changes or rejecting discards them.
            </p>
            <div className="flex gap-2">
              <button onClick={() => setMode("reject")} disabled={busy} className="rounded-xl border border-gray-800 bg-gray-900 px-4 py-2.5 text-sm font-medium text-gray-400 transition hover:border-red-500/40 hover:text-red-400">
                Reject
              </button>
              <button onClick={() => setMode("changes")} disabled={busy} className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-sm font-semibold text-sky-300 transition hover:bg-sky-500/20">
                Request changes
              </button>
              {canPublish ? (
                <button onClick={publish} disabled={busy} className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-emerald-700 disabled:opacity-50">
                  {busy ? "Publishing…" : "Publish"}
                </button>
              ) : (
                <span className="self-center text-[11px] text-gray-500">Only users with publish rights can publish.</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ── List ─────────────────────────────────────────────────────────────────────

export default function BlogAgentSubmissions({ moduleId, data }) {
  const { submissions = [], counts = {}, canPublish, loading, error, refresh } = data;
  const [filter, setFilter] = useState("open");
  const [active, setActive] = useState(null);
  const [opening, setOpening] = useState(null);
  const [flash, setFlash] = useState("");

  const shown = useMemo(() => {
    const rule = FILTERS.find((item) => item.id === filter) || FILTERS[0];
    return submissions.filter((item) => rule.match(item.status));
  }, [filter, submissions]);

  const openCount = (counts.pending_review || 0) + (counts.changes_requested || 0);

  const openReview = async (id) => {
    setOpening(id);
    try {
      const { submission } = await getSubmission(id);
      setActive(submission);
    } catch (err) {
      alert(err.message);
    } finally {
      setOpening(null);
    }
  };

  const done = (message) => {
    setActive(null);
    setFlash(message);
    setTimeout(() => setFlash(""), 3000);
    refresh();
  };

  return (
    <div>
      {flash && (
        <div className="fixed right-6 top-6 z-50 rounded-xl border border-green-500/40 bg-gray-900 px-5 py-3 text-sm font-medium text-white shadow-2xl">
          {flash}
        </div>
      )}

      <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-white">
            <Sparkle className="h-5 w-5 text-violet-400" /> AI submissions
          </h1>
          <p className="mt-0.5 text-xs text-gray-500">
            Posts drafted by agents through the API. Nothing goes live until someone publishes it.
          </p>
        </div>
        <div className="flex gap-2">
          <span className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300">
            {counts.pending_review || 0} Pending
          </span>
          <span className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300">
            {counts.published || 0} Published
          </span>
        </div>
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            onClick={() => setFilter(item.id)}
            className={`rounded-xl border px-4 py-2 text-xs font-medium transition ${filter === item.id ? "border-violet-500/50 bg-violet-500/10 text-violet-300" : "border-gray-800 text-gray-500 hover:border-gray-700"}`}
          >
            {item.label}
            {item.id === "open" && openCount > 0 && <span className="ml-1.5 text-violet-300">{openCount}</span>}
          </button>
        ))}
      </div>

      {error && <p className="mb-4 text-xs text-red-400">{error}</p>}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-32">
          <div className="mb-4 h-8 w-8 animate-spin rounded-full border-4 border-gray-800 border-t-violet-500" />
          <p className="text-sm font-medium text-gray-500">Loading submissions...</p>
        </div>
      ) : shown.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <Sparkle className="mb-3 h-8 w-8 text-violet-900" />
          <p className="font-medium text-gray-500">No submissions here</p>
          <p className="mt-1 text-xs text-gray-700">New agent drafts appear within 30 seconds.</p>
        </div>
      ) : (
        <ul className="divide-y divide-gray-800 overflow-hidden rounded-2xl border border-gray-800 bg-gray-900/40">
          {shown.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-4 px-5 py-4 transition hover:bg-gray-900/80">
              <div className="h-12 w-20 flex-shrink-0 overflow-hidden rounded-lg border border-gray-800 bg-gradient-to-br from-violet-950/40 to-gray-900">
                {item.bannerUrl && <img src={item.bannerUrl} alt="" className="h-full w-full object-cover" />}
              </div>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 truncate text-sm font-semibold text-white">
                  <Sparkle className="h-3.5 w-3.5 flex-shrink-0 text-violet-400" />
                  <span className="truncate">{item.title}</span>
                </p>
                <p className="mt-0.5 truncate text-[11px] text-gray-500">
                  {item.category} · {item.author}
                  {item.coAuthor && ` + ${item.coAuthor}`}
                  {" "}· by {item.agentName} · {timeAgo(item.updatedAt)}
                  {item.revision > 1 && ` · rev ${item.revision}`}
                  {item.liveSlugExists && item.status !== "published" && " · replaces a live post"}
                </p>
              </div>
              <StatusPill status={item.status} />
              <button
                onClick={() => openReview(item.id)}
                disabled={opening === item.id}
                className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-4 py-2 text-xs font-semibold text-violet-300 transition hover:bg-violet-500/20 disabled:opacity-50"
              >
                {opening === item.id ? "Opening…" : item.status === "pending_review" || item.status === "changes_requested" ? "Review" : "View"}
              </button>
            </li>
          ))}
        </ul>
      )}

      {active && (
        <ReviewModal
          submission={active}
          canPublish={canPublish}
          moduleId={moduleId}
          onClose={() => setActive(null)}
          onDone={done}
        />
      )}
    </div>
  );
}
