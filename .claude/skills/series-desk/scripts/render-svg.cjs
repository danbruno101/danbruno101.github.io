// Render SVG diagrams to PNG in light and dark, and report text that leaves the viewBox.
//   node render-svg.cjs <out-dir> <file.svg>...      PNGs named <name>-light.png and <name>-dark.png
//   node render-svg.cjs --beside <file.svg>...       one light <name>.png next to each SVG
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');

(async () => {
  const beside = process.argv[2] === '--beside';
  const outDir = beside ? null : process.argv[2];
  const files = process.argv.slice(3);
  if (!files.length) { console.error('usage: node render-svg.cjs <out-dir>|--beside <file.svg>...'); process.exit(2); }
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  let bad = 0;
  for (const file of files) {
    const svg = fs.readFileSync(file, 'utf8');
    const name = path.basename(file, '.svg');
    for (const scheme of beside ? ['light'] : ['light', 'dark']) {
      const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 760, height: 400 } });
      const page = await ctx.newPage();
      const bg = scheme === 'dark' ? '#0f1115' : '#fff';
      await page.setContent(`<body style="margin:20px;background:${bg}"><div style="width:720px">${svg}</div></body>`);
      if (scheme === 'light') {
        const over = await page.evaluate(() => {
          const s = document.querySelector('svg'), vb = s.viewBox.baseVal, out = [];
          for (const t of s.querySelectorAll('text')) {
            const b = t.getBBox();
            if (b.x < 0 || b.x + b.width > vb.width + 0.5 || b.y + b.height > vb.height + 0.5) out.push(t.textContent.slice(0, 60));
          }
          return out;
        });
        if (over.length) { bad++; console.log(`OVERFLOW ${file}: ${JSON.stringify(over)}`); }
      }
      const out = beside ? path.join(path.dirname(file), `${name}.png`) : path.join(outDir, `${name}-${scheme}.png`);
      await page.locator('svg').screenshot({ path: out });
      await ctx.close();
    }
  }
  await browser.close();
  console.log(`rendered ${files.length} file(s), ${bad} with text outside the viewBox`);
  process.exit(bad ? 1 : 0);
})();
