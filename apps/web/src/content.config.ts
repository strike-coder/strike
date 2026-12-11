import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

export const GROUPS = ["Get started", "Concepts", "Developers", "Trust and safety", "Help"] as const;

const docs = defineCollection({
  loader: glob({ pattern: "**/*.mdx", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    group: z.enum(GROUPS),
    order: z.number(),
    /** Whitepaper version the page describes (MKT-13). */
    whitepaper: z.string().default("v0.2"),
  }),
});

export const collections = { docs };
