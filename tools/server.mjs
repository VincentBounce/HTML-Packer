// Local edition. Only a same-origin action in the packer can start a capture.
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { chromium } from 'playwright-core';
import css from 'postcss-value-parser';
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { build } from 'esbuild';

const port = 8361;
const hosts = new Set(['localhost', '127.0.0.1'].map(host => host + ':' + port));
const root = new URL('../', import.meta.url);

// A saved page is one string, and Chrome's strings stop at 512 MiB. Base64 makes files a third larger, so 380 MiB of
// files fill 507 MiB of it, which leaves 5 MiB for the page and its code.
const MAX_MIB = 380, MAX_FILES = 2048, MAX_SECONDS = 300;
const tooBig = () => Error('Capture exceeds ' + MAX_MIB + ' MiB');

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
// An optional file that does not fit is left out and takes nothing from the budget.
async function download(url, budget, signal, optional = false, redirects = 0) {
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
    return download(new URL(headers.location, u), budget, signal, optional, redirects + 1);
  }
  // Some servers compress whatever the request says
  const encoding = headers['content-encoding'] || 'identity';
  const decoder = { br: createBrotliDecompress, gzip: createGunzip, deflate: createInflate }[encoding]?.();
  if (statusCode !== 200 || (!decoder && encoding !== 'identity')) {
    response.destroy();
    throw Error('Cannot read ' + u.hostname + ' (HTTP ' + statusCode + ')');
  }
  const chunks = [];
  let size = 0;
  try {
    if (optional && headers['content-length'] > budget.bytes) throw Error('No room left');
    // The limit applies to the decoded size
    for await (const chunk of decoder ? response.on('error', e => decoder.destroy(e)).pipe(decoder) : response) {
      size += chunk.length;
      budget.bytes -= chunk.length;
      if (budget.bytes < 0) throw tooBig();
      chunks.push(chunk);
    }
  } catch (e) {
    response.destroy();
    if (optional) budget.bytes += size;
    throw e;
  }
  // Some hosts (Vercel) give as Last-Modified the time their cache read the page: that is Date minus Age
  const modified = headers['last-modified'], read = Date.parse(headers.date) - 1000 * (headers.age || 0);
  return { url: u.href, body: Buffer.concat(chunks), type: headers['content-type'] || 'application/octet-stream',
    modified: read - Date.parse(modified) > 60000 ? modified : undefined };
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
          // A part we could not get fails when the worker asks for it, not the whole capture.
          return files.has(path) ? { path, namespace: 'capture' } : { path, external: true };
        });
        api.onLoad({ filter: /.*/, namespace: 'capture' }, ({ path }) => ({ contents: files.get(path).code }));
      },
    }],
  });
  return outputFiles[0].text;
}

const ASSET = /^(?:https?:\/\/|\.{0,2}\/)?[\w@%~+.,/-]+(?:(?<=\b(?:draco|basis)[\w-]*)\.js|\.(?:avif|gif|jpe?g|png|svg|webp|woff2?|ttf|otf|mp3|wav|ogg|m4a|flac|mp4|webm|glb|gltf|bin|hdr|exr|ktx2?|basis|drc|wasm|json|atlas|fnt|css|dat|gba|gbc|nes)(?:\.(?:gz|br))?)(?:\?[\w=&.-]*)?$/i;
// Engines have formats of their own ("./song.krw"): a path in a folder can end in any extension, except a page's or a script's
const OTHER = /^(?:\.{0,2}\/)?(?:[\w@%~+.,-]+\/)*(?<=\/)[\w@%~+,-][\w@%~+.,-]*\.(?!(?:[cm]?[jt]sx?|html?|php|map|md)$)(?=\w*[a-z])\w{2,8}$/i;
const isFile = text => text?.length < 300 && (ASSET.test(text) || OTHER.test(text));
const isJS = file => file.kind === 'script' || file.worker;

// Classic scripts can use syntax forbidden in modules.
function syntax(file) {
  if (file.tree !== undefined) return file.tree;
  const options = { ecmaVersion: 'latest', allowHashBang: true };
  for (const sourceType of ['module', 'script']) {
    try { return file.tree = parse(file.body.toString(), { ...options, sourceType }); } catch { /* try the next one */ }
  }
  return file.tree = null;
}

// Exact import map names first, then the longest folder prefix ("three/addons/").
function target(name, from, aliases) {
  if (aliases.has(name)) return aliases.get(name);
  const prefix = [...aliases.keys()].filter(key => key.endsWith('/') && name.startsWith(key)).sort((a, b) => b.length - a.length)[0];
  if (prefix) return URL.parse(name.slice(prefix.length), aliases.get(prefix))?.href;
  return /^(?:\.{0,2}\/|https?:)/.test(name) ? URL.parse(name, from)?.href : undefined;
}

const constant = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value :
  node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : undefined;
const isMeta = (node, name) => node?.type === 'MemberExpression' && node.object.type === 'MetaProperty' &&
  (node.computed ? node.property.value : node.property.name) === name;
const isMetaURL = node => isMeta(node, 'url');

// The folder in "data/" + name, root + "data/" + name or `data/${name}`
const folder = node => {
  const text = node.type === 'BinaryExpression' ? folder(node.right) : node.type === 'TemplateElement' ? node.value.cooked : constant(node);
  return /^[\w./-]*\w\/$/.test(text) ? text : undefined;
};

// "level" + n + ".json" or `level${n}.json`, as ["level", ".json"]
const numbered = (before, after) => /^[\w./-]*[\w-]$/.test(before) && /^[\w-]*\.\w+$/.test(after) && ASSET.test('x' + after) && [before, after];

// What a script names: modules it imports, workers it starts, files, files with a number, and the folders it adds before a file name.
function references(file, aliases, base) {
  const found = { modules: new Set(), workers: new Set(), assets: new Set(), folders: new Set(), series: [] };
  const tree = syntax(file);
  if (!tree) return found;
  file.esm = tree.body.some(node => /^(Import|Export)/.test(node.type));
  const link = ({ source }) => {
    const name = constant(source), url = name !== undefined && target(name, file.url, aliases);
    if (url) found.modules.add(url);
  };
  const text = node => { const value = constant(node); if (isFile(value)) found.assets.add(value); };
  const series = (...parts) => { const names = numbered(...parts); if (names) found.series.push(names); };
  const before = node => { const path = folder(node); if (path) found.folders.add(path); };
  simple(tree, {
    ImportDeclaration: link, ExportNamedDeclaration: link, ExportAllDeclaration: link, ImportExpression: link,
    Literal: text,
    TemplateLiteral(node) {
      text(node);
      node.quasis.slice(0, -1).forEach(before);
      if (node.expressions.length === 1) series(...node.quasis.map(part => part.value.cooked));
    },
    BinaryExpression({ operator, left, right }) {
      if (operator !== '+') return;
      if (constant(right) === undefined) before(left);
      else if (left.type === 'BinaryExpression' && left.operator === '+') series(constant(left.left), constant(right));
    },
    NewExpression({ callee, arguments: [path, from] }) {
      const name = constant(path);
      if (callee.name === 'URL' && isMetaURL(from) && /\.m?js$/.test(name)) found.workers.add(URL.parse(name, file.url)?.href);
      // A worker's address is relative to the page
      if (callee.name === 'Worker' && /\.m?js(?:\?|$)/.test(name)) found.workers.add(URL.parse(name, base)?.href);
    },
  });
  return found;
}

// Resolve specifiers before moving modules into data URLs. The original URL is
// also the base for new URL(relativePath, import.meta.url) at runtime.
function moduleSource(file, files, aliases) {
  const code = file.body.toString(), tree = syntax(file);
  if (!tree) return code;
  const edits = [];
  const link = ({ type, source }) => {
    const name = constant(source);
    // An address computed at runtime: the saved page looks it up (see replay in index.html).
    if (type === 'ImportExpression' && name === undefined) {
      edits.push([source.start, source.start, '(globalThis.packerURL||(u=>u))('], [source.end, source.end, ',' + JSON.stringify(file.url) + ')']);
      return;
    }
    const url = name !== undefined && target(name, file.url, aliases);
    if (!files.has(url)) return;
    files.get(url).module = true;
    edits.push([source.start, source.end, JSON.stringify(url)]);
  };
  simple(tree, {
    ImportDeclaration: link, ExportNamedDeclaration: link, ExportAllDeclaration: link, ImportExpression: link,
    MemberExpression(node) {
      if (isMetaURL(node)) edits.push([node.start, node.end, JSON.stringify(file.url)]);
      if (isMeta(node, 'resolve')) edits.push([node.start, node.end, '(u=>new URL(u,' + JSON.stringify(file.url) + ').href)']);
    },
  });
  let result = '', offset = 0;
  for (const [start, end, value] of edits.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    result += code.slice(offset, start) + value;
    offset = end;
  }
  return result + code.slice(offset);
}

// url() of a stylesheet, except fonts: the page asked for the ones it uses, and a family can have a hundred files.
function cssURLs(text, from, visit) {
  const tree = css(text);
  tree.walk(node => {
    const value = node.type === 'function' && node.value.toLowerCase() === 'url' && node.nodes[0];
    const url = value && !/^(?:#|data:)/i.test(value.value) && URL.parse(value.value, from)?.href;
    if (url) visit(url, value);
  });
  return tree.toString();
}

// Scripts written in the page, as files: [whole match, opening tag, file]
const SCRIPT = /(<script\b(?![^>]*\ssrc\s*=)[^>]*>)([\s\S]*?)(<\/script\s*>)/gi;
const pageScripts = (html, url) => [...html.matchAll(SCRIPT)]
  .filter(([, tag]) => /^(?:module|(?:text|application)\/javascript)?$/i.test(tag.match(/\stype\s*=\s*["']?([^"'\s>]*)/i)?.[1] ?? ''))
  .map(([, , code]) => ({ url, body: code, kind: 'script' }));

// Games load much of their code and media after a click, which a capture never sees. Follow what the code names,
// modules first: without one of them the page stops, while a missing picture often goes unnoticed.
async function complete({ inline, styles, media, values, base }, files, aliases, extra) {
  const named = values.filter(isFile).map(name => URL.parse(name, base)?.href).filter(Boolean);
  const assets = new Map([...media, ...named].map(url => [url, [url]])), scanned = new Set(), split = [], series = [];
  const places = (path, file) => [...new Set([base, file.url].map(from => URL.parse(path, from)?.href).filter(Boolean))];
  const first = async urls => {
    for (const url of urls) {
      const kind = /\.css(?:\?|$)/i.test(url) ? 'stylesheet' : 'asset';
      try { return await extra(url, kind, true); } catch { /* a guess: try the next one */ }
    }
  };
  const scan = file => {
    if (scanned.has(file) || file.kind !== 'stylesheet' && !isJS(file)) return [];
    scanned.add(file);
    if (file.kind === 'stylesheet') {
      cssURLs(file.body.toString(), file.url, url => { if (!/\.(?:woff2?|ttf|otf|eot)\b/i.test(url)) assets.set(url, [url]); });
      return [];
    }
    const { modules, workers, assets: names, folders, series: numbers } = references(file, aliases, base);
    // A path in a script is relative to the page, or to the script itself when a bundler wrote it.
    for (const name of names) {
      const urls = places(name, file);
      if (!urls.some(url => files.has(url))) assets.set(urls.join(' '), urls);
    }
    series.push(...numbers.slice(0, 32).map(parts => ({ file, parts })));
    const bare = [...names].filter(name => !name.includes('/'));
    if (bare.length && folders.size) split.push({ file, bare, folders: [...folders].slice(0, 32) });
    return [...[...modules].map(url => [url, 'module']), ...[...workers].map(url => [url, 'worker'])];
  };
  for (const text of styles) cssURLs(text, base, url => { if (!/\.(?:woff2?|ttf|otf|eot)\b/i.test(url)) assets.set(url, [url]); });
  const follow = async wanted => {
    while (wanted.length) {
      const loaded = await Promise.all(wanted.map(([url, role]) => extra(url, 'script').then(file => {
        if (role === 'worker') file.worker = true;
        // The page may have preloaded it, which does not tell that it is a script
        file.kind = 'script';
        return file;
      }, () => null)));
      wanted = loaded.filter(Boolean).flatMap(scan);
    }
  };
  await follow([...inline, ...files.values()].flatMap(scan));
  // Stylesheets name pictures in turn, hence the second round
  for (let round = 0; round < 2; round++) {
    const wanted = [...assets.values()];
    assets.clear();
    (await Promise.all(wanted.map(first))).filter(Boolean).forEach(scan);
  }
  // The numbers follow each other from 0 or 1
  await Promise.all(series.map(async ({ file, parts: [before, after] }) => {
    const get = n => first(places(before + n + after, file));
    const start = await Promise.all([get(0), get(1)]);
    for (let n = 2; start[1] && n < 64 && await get(n);) n++;
  }));
  // "data/" + name, with the names elsewhere in the script. Three names at most look for their folder among those of
  // the script; the other names then try the folders found.
  await Promise.all(split.map(async ({ file, bare, folders }) => {
    const names = bare.filter(name => !places(name, file).some(url => files.has(url)));
    const found = new Set();
    for (const name of names.slice(0, 3)) {
      const hits = await Promise.all(folders.map(async folder => await first(places(folder + name, file)) && folder));
      hits.filter(Boolean).forEach(folder => found.add(folder));
    }
    await Promise.all(names.slice(3).map(name => first([...found].flatMap(folder => places(folder + name, file)))));
  }));
}

async function resources(html, inline, entries, files, aliases) {
  const result = [];
  for (const file of files.values()) {
    if (file.kind === 'stylesheet') {
      file.code = cssURLs(file.body.toString(), file.url, (url, value) => {
        const asset = files.get(url);
        if (asset) { value.value = dataURI(asset); asset.inCSS = true; }
      });
    } else if (isJS(file)) file.code = moduleSource(file, files, aliases);
  }
  const sources = new Map(inline.map(file => [file.body, moduleSource(file, files, aliases)]));
  for (const [url, file] of files) {
    if (file.worker) result.push([url, await bundleWorker(url, files), 'worker']);
    if (file.kind === 'script') result.push([url, file.code, file.module || (file.esm && !entries.includes(url)) ? 'module' : 'script']);
    else if (file.kind === 'stylesheet') result.push([url, file.code, 'style']);
    // Some libraries fetch the code of their worker as text and start it from a Blob: that request needs the file too
    else if (!file.worker || file.dynamic) result.push([url, dataURI(file), file.inCSS && !file.dynamic ? 'css' : null]);
  }
  return { files: result, html: html.replace(SCRIPT, (all, tag, code, end) => sources.has(code) ? tag + sources.get(code) + end : all) };
}

// A button that starts the game, or the middle of the page when a game draws its own
const START = /^\W*(?:play|start|begin|enter|launch|ride|drive|race|dive|new game|continue|click|tap|solo|go|jouer|commencer)\b/i;
async function clickStart(page) {
  const point = await page.evaluate(([source, flags]) => {
    const start = new RegExp(source, flags);
    const visible = element => {
      const { x, y, width, height } = element.getBoundingClientRect(), at = [x + width / 2, y + height / 2];
      const top = width && height && document.elementFromPoint(...at);
      return top && (element.contains(top) || top.contains(element)) && at;
    };
    const buttons = [...document.querySelectorAll('button, a, [role=button], input[type=button], input[type=submit]')];
    for (const e of buttons) if (!e.disabled && start.test(e.innerText || e.value || e.ariaLabel || '') && visible(e)) return visible(e);
    return document.querySelector('canvas') && [innerWidth / 2, innerHeight / 2];
  }, [START.source, START.flags]);
  if (!point) return false;
  await page.mouse.click(...point);
  await page.keyboard.press('Enter');
  return true;
}

async function capture(url, signal) {
  const budget = { bytes: MAX_MIB * 1024 ** 2 };
  const pageFile = await download(url, budget, signal);
  if (!/^text\/html\b/i.test(pageFile.type)) throw Error('This URL did not return HTML');
  const html = pageFile.body.toString();
  const files = new Map(), pending = new Map(), missing = new Set();
  let started = false; // what the game loads after the click is kept if it fits
  async function load(key, kind) {
    try {
      if (!pending.has(key)) {
        if (pending.size >= MAX_FILES) throw Error('Too many files');
        pending.set(key, download(key, budget, signal, started));
      }
      const file = await pending.get(key);
      file.kind ??= kind;
      if (['fetch', 'xhr'].includes(kind)) file.dynamic = true;
      files.set(key, file);
      return file;
    } catch (e) { missing.add(key); throw e; }
  }
  // Files the page has not requested, 16 at a time. A guess can be wrong: many sites answer it with a page.
  const queue = [];
  let running = 0;
  async function extra(url, kind, guess = false) {
    const { href: key } = Object.assign(new URL(url), { hash: '' });
    if (files.has(key)) return files.get(key);
    if (running >= 16) await new Promise(resolve => queue.push(resolve));
    running++;
    try {
      if (files.has(key)) return files.get(key);
      if (files.size >= MAX_FILES) throw Error('Too many files');
      const file = await download(key, budget, late, true);
      if (/^text\/html\b/i.test(file.type)) throw Error('Not a file');
      files.set(key, Object.assign(file, { kind }));
      missing.delete(key);
      return file;
    } catch (e) {
      if (!guess) missing.add(key);
      throw e;
    } finally { running--; queue.shift()?.(); }
  }
  let late; // ends the search for more files before the capture itself runs out of time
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
    let lastRequest = Date.now(), opened = false;
    await context.route('**/*', async route => {
      lastRequest = Date.now();
      const req = route.request(), key = req.url(), kind = req.resourceType();
      try {
        if (req.method() !== 'GET') return await route.abort();
        if (kind === 'document') {
          if (req.frame() !== page.mainFrame()) return await route.abort();
          // "No content" keeps the page in place when it tries to go elsewhere or to reload; an error would replace it
          if (key !== pageFile.url || opened) return await route.fulfill({ status: 204 });
          opened = true;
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
    const quiet = async time => {
      const limit = Date.now() + time;
      while (Date.now() < Math.min(limit, lastRequest + 4000)) {
        signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };
    await quiet(30000);
    await Promise.allSettled(pending.values());
    signal.throwIfAborted();
    if (budget.bytes < 0) throw tooBig();
    // Start the game, then the level or the mode it proposes. A page too busy to answer keeps what it has loaded.
    started = true;
    const busy = new Promise(resolve => setTimeout(resolve, 25000));
    await Promise.race([busy, (async () => {
      for (let click = 0; click < 2 && await clickStart(page); click++) {
        lastRequest = Date.now();
        await quiet(12000);
      }
    })().catch(() => {})]);
    await Promise.race([Promise.allSettled(pending.values()), busy]);
    signal.throwIfAborted();
    for (const url of workers) if (files.has(url)) files.get(url).worker = true;
    // The page as it was sent, not as its scripts changed it
    const { entries, maps, ...named } = await page.evaluate(([html, url]) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const base = new URL(doc.querySelector('base[href]')?.getAttribute('href') || '', url).href;
      const urls = (selector, attr) => [...doc.querySelectorAll(selector)].map(e => URL.parse(e.getAttribute(attr), base)?.href).filter(url => /^https?:/.test(url));
      return {
        base,
        maps: [...doc.querySelectorAll('script[type=importmap]')].map(e => e.textContent),
        entries: urls('script[src]', 'src'),
        styles: [...doc.querySelectorAll('style')].map(e => e.textContent).concat([...doc.querySelectorAll('[style*="url("]')].map(e => e.getAttribute('style'))),
        media: [...urls('img[src], audio[src], video[src], source[src]', 'src'), ...urls('video[poster]', 'poster')],
        // Scripts also read file names from the page: <option value="images/ring.png">, data-src="photo.jpg"
        values: [...doc.querySelectorAll('*')].flatMap(e => [...e.attributes].filter(a => /^(?:value$|data-)/.test(a.name)).map(a => a.value)),
      };
    }, [html, pageFile.url]);
    const { base } = named, inline = pageScripts(html, base), aliases = new Map();
    for (const text of maps) {
      try {
        for (const [name, path] of Object.entries(JSON.parse(text).imports || {})) {
          if (typeof path === 'string' && !aliases.has(name)) aliases.set(name, new URL(path, base).href);
        }
      } catch { /* Invalid import maps are ignored by the browser. */ }
    }
    late = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
    await complete({ inline, ...named }, files, aliases, extra);
    signal.throwIfAborted();
    return { ...await resources(html, inline, entries, files, aliases), url: pageFile.url, modified: pageFile.modified, missing: missing.size };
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
      const result = await capture(JSON.parse(body).url, AbortSignal.any([controller.signal, AbortSignal.timeout(MAX_SECONDS * 1000)]));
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
