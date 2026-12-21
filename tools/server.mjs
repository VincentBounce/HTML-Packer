// Local edition. Only a same-origin action in the packer can start a capture.
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import ipaddr from 'ipaddr.js';
import { chromium } from 'playwright-core';
import css from 'postcss-value-parser';
import { init, parse } from 'es-module-lexer';

const port = 8361;
const hosts = new Set(['localhost', '127.0.0.1'].map(host => host + ':' + port));
const root = new URL('../', import.meta.url);

async function chromePath() {
  if (process.env.CHROME_FOR_TESTING) return process.env.CHROME_FOR_TESTING;
  if (process.platform !== 'darwin') return chromium.executablePath();
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const build = (await readdir(cache)).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop();
  if (!build) throw Error('Install Playwright Chromium first');
  return join(cache, build, 'chrome-mac-' + (process.arch === 'arm64' ? 'arm64' : 'x64'),
    'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
}

// Pin each connection to the public address we checked, including after redirects.
// Never forward cookies, credentials or headers supplied by the page.
async function download(url, budget, signal, redirects = 0) {
  const u = new URL(url);
  u.hash = '';
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port || redirects > 8)
    throw Error('Use a public HTTP or HTTPS URL on its default port');
  const { address } = await lookup(u.hostname, { family: 4 });
  if (ipaddr.parse(address).range() !== 'unicast') throw Error('Only public addresses are allowed');
  const client = u.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    client.get(u, { signal, agent: false, family: 4, lookup: (_, opts, cb) => cb(null, address, 4),
      headers: { 'User-Agent': 'HTML-Packer/0.6', 'Accept-Encoding': 'identity' } }, resolve).on('error', reject);
  });
  const { statusCode, headers } = response;
  if (statusCode >= 300 && statusCode < 400 && headers.location) {
    response.destroy();
    return download(new URL(headers.location, u), budget, signal, redirects + 1);
  }
  if (statusCode !== 200 || (headers['content-encoding'] && headers['content-encoding'] !== 'identity')) {
    response.destroy();
    throw Error('Cannot read ' + u.hostname + ' (HTTP ' + statusCode + ')');
  }
  const chunks = [];
  for await (const chunk of response) {
    budget.bytes -= chunk.length;
    if (budget.bytes < 0) throw Error('Capture exceeds 128 MiB');
    chunks.push(chunk);
  }
  return { url: u.href, body: Buffer.concat(chunks), type: headers['content-type'] || 'application/octet-stream' };
}

const dataURI = file => 'data:' + file.type.split(';')[0] + ';base64,' + file.body.toString('base64');

// Preserve the original base of relative CSS URLs and module specifiers after inlining.
function resources(files) {
  const result = [];
  for (const [url, file] of files) {
    let code;
    if (file.kind === 'stylesheet') {
      const tree = css(file.body.toString());
      tree.walk(node => {
        if (node.type !== 'function' || node.value.toLowerCase() !== 'url') return;
        const value = node.nodes[0];
        if (!value || value.value.startsWith('#')) return;
        const target = files.get(new URL(value.value, file.url).href);
        if (target) { value.value = dataURI(target); target.inCSS = true; }
      });
      code = tree.toString();
    } else if (file.kind === 'script') {
      code = file.body.toString();
      const [imports] = parse(code);
      for (const { n, s, e, d } of imports.reverse()) {
        if (!n || !/^(?:\.{0,2}\/|https?:)/.test(n)) continue;
        const target = new URL(n, file.url).href;
        if (!files.has(target)) continue;
        files.get(target).module = true;
        code = code.slice(0, s) + (d < 0 ? target : JSON.stringify(target)) + code.slice(e);
      }
    }
    file.code = code;
  }
  for (const [url, f] of files) {
    if (f.inCSS && !f.dynamic) continue;
    result.push([url, f.code ?? dataURI(f), f.module || false]);
  }
  return result;
}

async function capture(url, signal) {
  const budget = { bytes: 128 * 1024 ** 2 };
  const pageFile = await download(url, budget, signal);
  if (!/^text\/html\b/i.test(pageFile.type)) throw Error('This URL did not return HTML');
  const html = pageFile.body.toString();
  const files = new Map(), pending = new Map(), missing = new Set();
  await init;
  // A fresh sandbox and a dead proxy: the only network path is the filtered GET handler below.
  const browser = await chromium.launch({ executablePath: await chromePath(), chromiumSandbox: true,
    args: ['--headless=new', '--use-angle=metal', '--enable-unsafe-webgpu', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--proxy-server=http://127.0.0.1:1',
      '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
  const close = () => browser.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    const page = await context.newPage();
    await context.route('**/*', async route => {
      const req = route.request(), key = req.url(), kind = req.resourceType();
      try {
        if (req.method() !== 'GET') return await route.abort();
        if (kind === 'document') {
          if (key !== pageFile.url || req.frame() !== page.mainFrame()) return await route.abort();
          return await route.fulfill({ contentType: pageFile.type, body: pageFile.body });
        }
        if (!pending.has(key)) {
          if (pending.size >= 256) throw Error('Too many files');
          pending.set(key, download(key, budget, signal));
        }
        const file = await pending.get(key);
        file.kind ??= kind;
        if (['fetch', 'xhr'].includes(kind)) file.dynamic = true;
        files.set(key, file);
        await route.fulfill({ contentType: file.type, body: file.body, headers: { 'access-control-allow-origin': '*' } });
      } catch {
        missing.add(key);
        await route.abort().catch(() => {});
      }
    });
    await page.goto(pageFile.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    signal.throwIfAborted();
    if (budget.bytes < 0) throw Error('Capture exceeds 128 MiB');
    return { html, url: pageFile.url, files: resources(files), missing: missing.size };
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}

let active = false;
http.createServer(async (req, res) => {
  const { host, origin } = req.headers;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const fail = (status, reason) => res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(reason);
  if (!hosts.has(host)) return fail(403, 'Invalid host');
  if (req.method === 'POST' && req.url === '/capture') {
    if (origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') return fail(403, 'Invalid origin');
    if (active) return fail(409, 'Another capture is running');
    active = true;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) return fail(413, 'URL too long');
      }
      const result = await capture(JSON.parse(body).url, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    } catch (e) { fail(400, e.message); }
    finally { active = false; controller.abort(); }
    return;
  }
  const path = req.url.split('?')[0];
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!/^(index\.html|examples\/(?:[\w-]+\/)*[\w-]+(?:\.\w+)?)$/.test(name)) return fail(404, 'Not found');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
  try {
    const data = await readFile(new URL(name, root));
    res.writeHead(200, { 'Content-Type': types[extname(name)] || 'application/octet-stream' }).end(data);
  } catch { fail(404, 'Not found'); }
}).listen(port, '127.0.0.1');
