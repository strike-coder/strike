import type { APIRoute } from "astro";
import { orderedDocs } from "../lib/docs";

/** Prebuilt search index for the docs (Ctrl K). Plain text, headings and descriptions only. */
export const GET: APIRoute = async () => {
  const docs = await orderedDocs();
  const strip = (s: string) =>
    s
      .replace(/^import .*$/gm, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/[#*_`>|{}[\]()]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const slugify = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-");
  const entries = docs.map((d) => ({
    slug: d.id,
    title: d.data.title,
    description: d.data.description,
    group: d.data.group,
    headings: [...(d.body ?? "").matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => ({ text: m[1]!.trim(), slug: slugify(m[1]!.trim()) })),
    text: strip(d.body ?? "").slice(0, 6000),
  }));
  return new Response(JSON.stringify(entries), { headers: { "content-type": "application/json" } });
};
