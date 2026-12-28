// Load built pages at desktop and phone width and check what a reader would see.
//   node check-pages.cjs <dist-dir> <route-prefix> <slug>...
//   e.g. node check-pages.cjs dist /blog/ my-first-post my-second-post
// For each page at 1000px and 390px: no horizontal overflow, every image loads, every link under
// the route prefix resolves to a built page, and every #anchor on such a link exists there.
// Prints one line per page and width, then "BAD <n>". Exits 1 when n is not 0.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');

const [root, prefix, ...slugs] = process.argv.slice(2);
if (!root || !prefix || !slugs.length) {
  console.error('usage: node check-pages.cjs <dist-dir> <route-prefix> <slug>...');
  process.exit(2);
}
const mime = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.xml': 'application/xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
};
const server = http.createServer((req, res) => {
  let file = path.join(root, decodeURIComponent(req.url.split('?')[0].split('#')[0]));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch();
  let bad = 0;
  for (const width of [1000, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    for (const slug of slugs) {
      await page.goto(`http://localhost:${port}${prefix}${slug}/`, { waitUntil: 'load' });
      // Lazy images below the fold have not loaded yet: force them, then wait.
      await page.evaluate(async () => {
        const imgs = [...document.querySelectorAll('img')];
        imgs.forEach((i) => { i.loading = 'eager'; });
        await Promise.all(imgs.map((i) => (i.complete && i.naturalWidth ? null : new Promise((r) => {
          i.onload = r; i.onerror = r; const s = i.src; i.src = ''; i.src = s; setTimeout(r, 4000);
        }))));
      });
      const r = await page.evaluate((pre) => {
        const imgs = [...document.querySelectorAll('article img, main img')];
        const links = [...document.querySelectorAll(`a[href^="${pre}"]`)].map((a) => a.getAttribute('href'));
        const nav = document.querySelector('.series-top, [class*="series"]');
        return {
          width: document.documentElement.scrollWidth,
          images: imgs.length,
          broken: imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src),
          links: [...new Set(links)],
          nav: nav ? nav.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) : '',
        };
      }, prefix);
      const dead = [];
      for (const link of r.links) {
        const [p, anchor] = link.split('#');
        const file = path.join(root, p, 'index.html');
        if (!fs.existsSync(file)) dead.push(link);
        else if (anchor && !fs.readFileSync(file, 'utf8').includes(`id="${anchor}"`)) dead.push(`${link} (anchor)`);
      }
      const ok = r.width <= width && r.broken.length === 0 && dead.length === 0;
      if (!ok) bad++;
      console.log(`${width}px ${slug}: scrollWidth=${r.width} images=${r.images} broken=${r.broken.length} ` +
        `links=${r.links.length} dead=${JSON.stringify(dead)}${width === 1000 && r.nav ? ' | ' + r.nav : ''}`);
    }
    await ctx.close();
  }
  await browser.close();
  server.close();
  console.log('BAD', bad);
  process.exit(bad ? 1 : 0);
})();
