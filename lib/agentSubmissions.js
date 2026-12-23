"use client";

import { useCallback, useEffect, useState } from "react";

// # Client side of the agent review flow. Every call goes through the CMS's own
// # API, which checks the session; the Firestore collections are never read here.

async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

export function getSubmission(id) {
  return request(`/api/cms/agent-submissions/${encodeURIComponent(id)}`);
}

export function reviewSubmission(id, body) {
  return request(`/api/cms/agent-submissions/${encodeURIComponent(id)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Polls the submission list for a module; also feeds the tab's pending badge. */
export function useAgentSubmissions(moduleId, intervalMs = 30_000) {
  const [state, setState] = useState({
    loading: true,
    error: null,
    counts: {},
    submissions: [],
    canPublish: false,
  });

  const refresh = useCallback(async () => {
    if (!moduleId) return;
    try {
      const data = await request(`/api/cms/agent-submissions?module=${encodeURIComponent(moduleId)}`);
      setState({ loading: false, error: null, ...data });
    } catch (error) {
      setState((current) => ({ ...current, loading: false, error: error.message }));
    }
  }, [moduleId]);

  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [refresh, intervalMs]);

  return { ...state, refresh };
}
