/**
 * # Ask the server to process bounded batches of a permanent content campaign.
 * # Each batch checks permission and reserves its recipients before SMTP.
 * # If the browser disconnects, saving the same item with notifications enabled
 * # resumes remaining batches; recipients already attempted are never resent.
 */
export async function sendNewsletterBroadcast({
  moduleId,
  contentType,
  contentId,
}) {
  try {
    for (let batch = 0; batch < 200; batch++) {
      const response = await fetch("/api/newsletter/broadcast", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ moduleId, contentType, contentId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok)
        return {
          ok: false,
          message: data.error || "Newsletter processing was interrupted.",
        };
      if (data.done) {
        if (data.failed || data.uncertain)
          return {
            ok: false,
            message:
              "SMTP accepted " +
              data.sent +
              " messages; " +
              data.failed +
              " failed and " +
              data.uncertain +
              " have an unknown outcome. These attempts will not be automatically resent.",
          };
        return {
          ok: true,
          message: data.total
            ? "Newsletter processed without repeat sends."
            : "No subscribers to notify.",
        };
      }
    }
    return {
      ok: false,
      message:
        "Processing paused. Save this item with notifications enabled to resume.",
    };
  } catch {
    return {
      ok: false,
      message:
        "Processing was interrupted. Save the same item with notifications enabled to resume safely.",
    };
  }
}
