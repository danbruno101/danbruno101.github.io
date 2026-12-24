import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const blog = defineCollection({
  loader: glob({ base: './src/content/blog', pattern: '**/*.{md,mdx}' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    heroImage: z.string().optional(),
    // Posts that share a `series` name are linked to each other by the post
    // layout, in `seriesOrder`. Order 0 is the series overview.
    series: z.string().optional(),
    seriesOrder: z.number().int().nonnegative().optional(),
  }),
});

export const collections = { blog };
