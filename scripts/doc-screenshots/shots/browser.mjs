// Shots of plain web pages in a browser: the page `dgbuild bundle` / "Export Web Page..." produces, and
// code.visualstudio.com. Headless Chrome, 1280x800 CSS px at 2x.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeScaffoldedProject } from '../lib/fixtures.mjs';
import { closeChrome, newPage, repoRoot } from '../lib/webview.mjs';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.pdf': 'application/pdf', '.json': 'application/json', '.zblorb': 'application/octet-stream' };

/** Serves a directory over HTTP on a free port (the exported page's player won't run from file://). */
function serve(dir) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(dir, rel.endsWith('/') ? `${rel}index.html` : rel);
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }))
  );
}

export const shots = [
  {
    slug: 'web-export-in-browser',
    describe: 'The exported web page (out/web/index.html): cover, bibliography, Play button, feelie links (needs dialogc, dgdebug, aambundle)',
    run: async ({ out }) => {
      const project = makeScaffoldedProject('the-orb', {
        exports: [{ name: 'Web', format: 'zblorb', includeDebug: false, output: 'out/the-orb.zblorb' }]
      });
      execFileSync('node', [path.join(repoRoot, 'dist', 'cli.js'), 'bundle', 'Web', '-p', project], { stdio: 'pipe' });
      const site = await serve(path.join(project, 'out', 'web'));
      try {
        const page = await newPage({ width: 1280, height: 800 });
        await page.goto(site.url);
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(1500);
        await page.screenshot({ path: out('web-export-in-browser'), clip: { x: 30, y: 40, width: 800, height: 340 } });
        await page.context().close();
      } finally {
        site.close();
      }
    }
  },
  {
    slug: 'vscode-download-page',
    describe: 'code.visualstudio.com with the platform download buttons (needs network)',
    run: async ({ out }) => {
      const page = await newPage({ width: 1280, height: 800 });
      await page.goto('https://code.visualstudio.com/', { waitUntil: 'networkidle', timeout: 60_000 });
      // Cookie/consent banner, if one is showing.
      await page.getByRole('button', { name: /accept|got it|ok/i }).first().click({ timeout: 3000 }).catch(() => {});
      // The announcement strip under the header changes weekly; keep it out of the shot.
      await page.locator('[aria-label*="ismiss" i], [aria-label*="lose" i]').first().click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await page.screenshot({ path: out('vscode-download-page') });
      await page.context().close();
    }
  }
];

export async function cleanup() {
  await closeChrome();
}
