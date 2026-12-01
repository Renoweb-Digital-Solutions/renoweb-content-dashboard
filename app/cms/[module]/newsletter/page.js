"use client";

import { use } from "react";
import NewsletterManage from "@/components/newsletter/NewsletterManage";

export default function NewsletterPage({ params }) {
  const resolvedParams = use(params);
  const moduleId = resolvedParams.module;

  return (
    <div className="w-full max-w-[1600px] mx-auto px-6 lg:px-12 py-10">
      <div className="mb-8 flex flex-col gap-2">
        <h1 className="text-3xl font-bold text-white tracking-tight">
          Newsletter Subscribers
        </h1>
        <p className="text-gray-400">
          Manage people who have opted into your newsletter.
        </p>
      </div>
      <NewsletterManage moduleId={moduleId} />
    </div>
  );
}
