import { getCollection, type CollectionEntry } from "astro:content";
import { GROUPS } from "../content.config";

export type Doc = CollectionEntry<"docs">;

/** Docs in reading order: by group, then by the order field. */
export async function orderedDocs(): Promise<Doc[]> {
  const all = await getCollection("docs");
  return all.sort((a, b) => GROUPS.indexOf(a.data.group) - GROUPS.indexOf(b.data.group) || a.data.order - b.data.order);
}

export async function docGroups() {
  const docs = await orderedDocs();
  return GROUPS.map((g) => ({ group: g, docs: docs.filter((d) => d.data.group === g) })).filter((g) => g.docs.length);
}

export const GROUP_ICONS: Record<(typeof GROUPS)[number], string> = {
  "Get started": "M5 12h14M13 6l6 6-6 6",
  Concepts: "M12 3v18M3 12h18",
  Developers: "M8 9l-4 3 4 3M16 9l4 3-4 3M14 5l-4 14",
  "Trust and safety": "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z",
  Help: "M9.1 9a3 3 0 1 1 4.9 2.3c-.9.6-2 1.3-2 2.7M12 17h.01",
};
