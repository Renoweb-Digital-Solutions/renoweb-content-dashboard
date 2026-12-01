"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/lib/AuthContext";
import {
  getNewsletterSubscribers,
  deleteNewsletterSubscriber,
} from "@/lib/newsletter";

export default function NewsletterManage({ moduleId }) {
  const { user } = useAuth();
  const allowed =
    user?.active === true &&
    (user.role === "admin" || user.permissions?.publishPosts === true);
  const [subscribers, setSubscribers] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(
    async (next = null, signal) => {
      setLoading(true);
      setError(null);
      const result = await getNewsletterSubscribers(moduleId, {
        cursor: next,
        signal,
      });
      // # Abort stale requests when changing modules or leaving the page.
      if (signal?.aborted || result.aborted) return;
      if (result.error) setError(result.error);
      else {
        setSubscribers((current) =>
          next ? [...current, ...result.data] : result.data,
        );
        setCursor(result.cursor);
      }
      setLoading(false);
    },
    [moduleId],
  );

  useEffect(() => {
    setSubscribers([]);
    setCursor(null);
    if (!allowed) return;
    const controller = new AbortController();
    load(null, controller.signal);
    return () => controller.abort();
  }, [allowed, load]);

  async function handleDelete(subscriber) {
    if (!window.confirm("Remove " + subscriber.email + " from the newsletter?"))
      return;
    setRemoving(subscriber.id);
    const result = await deleteNewsletterSubscriber(moduleId, subscriber.id);
    if (result.error) setError(result.error);
    else {
      // # One address may have duplicate legacy documents; suppress it everywhere.
      setSubscribers((current) =>
        current.filter((row) => row.email !== subscriber.email),
      );
    }
    setRemoving(null);
  }

  if (!allowed)
    return (
      <p className="text-gray-400">
        You do not have permission to manage newsletter subscribers.
      </p>
    );

  return (
    <div className="space-y-4">
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-red-500/20 bg-red-500/10 p-4 text-red-400"
        >
          {error}
        </p>
      )}
      {loading && (
        <p role="status" className="text-gray-400">
          Loading subscribers...
        </p>
      )}
      {!loading && !subscribers.length && !error && (
        <p className="text-gray-400">No subscribers yet.</p>
      )}
      {!!subscribers.length && (
        <div className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/50">
          <table className="w-full text-left text-sm text-gray-400">
            <thead className="border-b border-gray-800 bg-gray-900/80 text-gray-300">
              <tr>
                {[
                  "Name",
                  "Email",
                  "Company",
                  "Phone",
                  "Subscribed date",
                  "Actions",
                ].map((label) => (
                  <th key={label} className="px-6 py-4 font-semibold">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {subscribers.map((subscriber) => (
                <tr key={subscriber.id}>
                  <td className="px-6 py-4 text-gray-200">{subscriber.name}</td>
                  <td className="px-6 py-4">
                    <a
                      href={"mailto:" + encodeURIComponent(subscriber.email)}
                      className="text-blue-400 hover:underline"
                    >
                      {subscriber.email}
                    </a>
                  </td>
                  <td className="px-6 py-4">{subscriber.company || "—"}</td>
                  <td className="px-6 py-4">{subscriber.phone || "—"}</td>
                  <td className="px-6 py-4">
                    {subscriber.subscribedAt &&
                    Number.isFinite(Date.parse(subscriber.subscribedAt))
                      ? new Date(subscriber.subscribedAt).toLocaleDateString()
                      : "—"}
                  </td>
                  <td className="px-6 py-4">
                    <button
                      type="button"
                      disabled={Boolean(removing)}
                      onClick={() => handleDelete(subscriber)}
                      className="rounded-lg border border-red-500/20 px-3 py-2 text-red-400 disabled:opacity-50"
                    >
                      {removing === subscriber.id ? "Removing..." : "Remove"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && (
        <button
          type="button"
          disabled={loading}
          onClick={() => load(cursor)}
          className="rounded-lg border border-gray-700 px-4 py-2 text-gray-200 disabled:opacity-50"
        >
          Load more subscribers
        </button>
      )}
      {error && !loading && (
        <button type="button" onClick={() => load()} className="text-blue-400">
          Retry
        </button>
      )}
    </div>
  );
}
