// @ts-check
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://danielbruno.dev',
  integrations: [mdx(), sitemap()],
  redirects: {
    // The first version of this post was published under this slug.
    '/blog/upstream-kubernetes-cloud-controller-manager': '/blog/upstream-kubernetes-on-a-cloud/',
  },
});
