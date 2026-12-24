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
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { build } from 'esbuild';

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

// Workers cannot see the document's import map. Bundle their graph entirely from
// captured responses. Never resolve a page's imports against the local filesystem.
async function bundleWorker(entry, files) {
  const { outputFiles } = await build({
    entryPoints: [entry], write: false, bundle: true, format: 'iife', logLevel: 'silent',
    plugins: [{
      name: 'capture',
      setup(api) {
        api.onResolve({ filter: /.*/ }, ({ path }) => {
          if (!files.has(path)) throw Error('Missing worker dependency: ' + path);
          return { path, namespace: 'capture' };
        });
        api.onLoad({ filter: /.*/, namespace: 'capture' }, ({ path }) => ({ contents: files.get(path).code }));
      },
    }],
  });
  return outputFiles[0].text;
}

// Resolve specifiers before moving modules into data URLs. The original URL is
// also the base for new URL(relativePath, import.meta.url) at runtime.
function moduleSource(file, files, aliases, collect) {
  const code = file.body.toString();
  let tree;
  try { tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }); }
  catch { return code; } // Classic scripts can use syntax forbidden in modules.
  const edits = [];
  const replace = (node, value) => edits.push([node.start, node.end, JSON.stringify(value)]);
  function link({ source }) {
    const name = source?.value;
    if (typeof name !== 'string') return;
    const target = aliases.get(name) ?? (/^(?:\.{0,2}\/|https?:)/.test(name) && new URL(name, file.url).href);
    if (!files.has(target)) return;
    files.get(target).module = true;
    replace(source, target);
  }
  const metaURL = node => node?.object?.type === 'MetaProperty' && node.object.meta.name === 'import' &&
    (node.computed ? node.property.value : node.property.name) === 'url';
  simple(tree, {
    ImportDeclaration: link, ExportNamedDeclaration: link, ExportAllDeclaration: link, ImportExpression: link,
    MemberExpression(node) {
      if (metaURL(node)) replace(node, file.url);
    },
    NewExpression(node) {
      const [path, base] = node.arguments;
      if (node.callee.name !== 'URL' || !metaURL(base) || typeof path.value !== 'string') return;
      const asset = new URL(path.value, file.url);
      if (asset.origin === new URL(file.url).origin && /\.(avif|gif|jpe?g|png|svg|webp|woff2?|mp3|wav|ogg)$/i.test(asset.pathname))
        collect(asset.href);
    },
  });
  let result = '', offset = 0;
  for (const [start, end, value] of edits.sort((a, b) => a[0] - b[0])) {
    result += code.slice(offset, start) + value;
    offset = end;
  }
  return result + code.slice(offset);
}

async function resources(files, workers, aliases, load) {
  const media = new Set();
  const result = [];
  for (const file of files.values()) {
    if (file.kind === 'stylesheet') {
      const tree = css(file.body.toString());
      tree.walk(node => {
        if (node.type !== 'function' || node.value.toLowerCase() !== 'url') return;
        const value = node.nodes[0];
        if (!value || value.value.startsWith('#')) return;
        const target = files.get(new URL(value.value, file.url).href);
        if (target) { value.value = dataURI(target); target.inCSS = true; }
      });
      file.code = tree.toString();
    } else if (file.kind === 'script' || workers.has(file.url)) {
      file.code = moduleSource(file, files, aliases, key => media.add(key));
    }
  }
  // The page can request a statically named image long after network idle.
  await Promise.all([...media].map(key => load(key, 'image').catch(() => {})));
  for (const [url, f] of files) {
    if (f.inCSS && !f.dynamic) continue;
    if (workers.has(url)) result.push([url, await bundleWorker(url, files), 'worker']);
    else result.push([url, f.code ?? dataURI(f), f.module ? 'module' : null]);
  }
  return result;
}

async function capture(url, signal) {
  const budget = { bytes: 128 * 1024 ** 2 };
  const pageFile = await download(url, budget, signal);
  if (!/^text\/html\b/i.test(pageFile.type)) throw Error('This URL did not return HTML');
  const html = pageFile.body.toString();
  const files = new Map(), pending = new Map(), missing = new Set();
  async function load(key, kind) {
    try {
      if (!pending.has(key)) {
        if (pending.size >= 256) throw Error('Too many files');
        pending.set(key, download(key, budget, signal));
      }
      const file = await pending.get(key);
      file.kind ??= kind;
      if (['fetch', 'xhr'].includes(kind)) file.dynamic = true;
      files.set(key, file);
      return file;
    } catch (e) { missing.add(key); throw e; }
  }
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
    const workers = new Set();
    page.on('worker', worker => workers.add(worker.url()));
    let lastRequest = Date.now();
    await context.route('**/*', async route => {
      lastRequest = Date.now();
      const req = route.request(), key = req.url(), kind = req.resourceType();
      try {
        if (req.method() !== 'GET') return await route.abort();
        if (kind === 'document') {
          if (key !== pageFile.url || req.frame() !== page.mainFrame()) return await route.abort();
          return await route.fulfill({ contentType: pageFile.type, body: pageFile.body });
        }
        const file = await load(key, kind);
        await route.fulfill({ contentType: file.type, body: file.body, headers: { 'access-control-allow-origin': '*' } });
      } catch {
        await route.abort().catch(() => {});
      }
    });
    await page.goto(pageFile.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Games pause for seconds between batches while they decode, so half a second of quiet (networkidle) is not the end
    const limit = Date.now() + 30000;
    while (Date.now() < Math.min(limit, lastRequest + 4000)) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await Promise.allSettled(pending.values());
    signal.throwIfAborted();
    const aliases = new Map();
    const base = await page.evaluate(() => document.baseURI);
    for (const text of await page.locator('script[type="importmap"]').allTextContents()) {
      try {
        for (const [name, path] of Object.entries(JSON.parse(text).imports || {})) {
          if (typeof path === 'string' && !aliases.has(name)) aliases.set(name, new URL(path, base).href);
        }
      } catch { /* Invalid import maps are ignored by the browser. */ }
    }
    const captured = await resources(files, workers, aliases, load);
    signal.throwIfAborted();
    if (budget.bytes < 0) throw Error('Capture exceeds 128 MiB');
    return { html, url: pageFile.url, files: captured, missing: missing.size };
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
