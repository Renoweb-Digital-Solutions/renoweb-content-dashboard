// # Subscriber PII stays behind the authenticated server API, not client Firestore.
export async function getNewsletterSubscribers(
  moduleId,
  { cursor = null, signal } = {},
) {
  try {
    const params = new URLSearchParams({ moduleId });
    if (cursor) params.set("cursor", cursor);
    const response = await fetch("/api/newsletter/subscribers?" + params, {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    const body = await response.json();
    return response.ok
      ? body
      : { error: body.error || "Unable to load subscribers." };
  } catch (error) {
    if (error.name === "AbortError") return { aborted: true };
    return { error: "Unable to load subscribers. Please try again." };
  }
}

export async function deleteNewsletterSubscriber(moduleId, subscriberId) {
  try {
    const response = await fetch("/api/newsletter/subscribers", {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ moduleId, id: subscriberId }),
    });
    const body = await response.json();
    return response.ok
      ? body
      : { error: body.error || "Unable to remove subscriber." };
  } catch {
    return { error: "Unable to remove subscriber. Please try again." };
  }
}
