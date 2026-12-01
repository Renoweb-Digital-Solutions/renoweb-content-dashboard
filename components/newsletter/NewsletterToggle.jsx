"use client";

import { useAuth } from "@/lib/AuthContext";

export default function NewsletterToggle({ form, setForm, loading }) {
  const { user } = useAuth();
  // # This is a convenience only; the broadcast API repeats permission checks.
  const allowed =
    user?.active === true &&
    (user.role === "admin" || user.permissions?.publishPosts === true);
  if (!allowed) return null;

  return (
    <label className="flex items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/30 p-3 text-sm text-gray-300">
      <input
        type="checkbox"
        checked={Boolean(form.sendEmail)}
        disabled={loading}
        onChange={(event) =>
          setForm((current) => ({
            ...current,
            sendEmail: event.target.checked,
          }))
        }
        className="h-4 w-4 accent-blue-600"
      />
      Notify subscribers via email
    </label>
  );
}
