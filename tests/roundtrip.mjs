// Round-trip test: each example is compacted by index.html (the tool) itself (deflate, Roadroller, and the UI's pick),
// then the original and each compacted page are rendered; their normalized DOM and screenshots must match.
// Usage: node tests/roundtrip.mjs   (needs `playwright` resolvable, e.g. NODE_PATH)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright'); // CJS require honours NODE_PATH
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tool = pathToFileURL(path.join(root, 'index.html')).href;
const examples = ['simple.html', 'canvas.html', 'styled.html'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-'));
const bytes = s => Buffer.byteLength(s);

// Structure of the rendered page, insensitive to what minification legitimately changes
// (whitespace-only text, comments, attribute quoting/order, class order, script/style source,
// boolean attribute values, and attributes equal to their default, which removeRedundantAttributes drops)
function snapshot() {
  const defaults = { 'form method': 'get', 'input type': 'text', 'button type': 'submit', 'script type': 'text/javascript',
                     'style type': 'text/css', 'link type': 'text/css', 'script language': 'javascript', 'a name': null };
  // boolean attributes mean their presence only (collapseBooleanAttributes turns checked=checked into checked)
  const booleans = new Set('allowfullscreen async autofocus autoplay checked controls default defer disabled formnovalidate hidden inert ismap loop multiple muted nomodule novalidate open playsinline readonly required reversed selected'.split(' '));
  const isDefault = (tag, a) => defaults[tag + ' ' + a.name] === a.value.toLowerCase();
  const walk = n => {
    if (n.nodeType === 3) { const t = n.data.replace(/\s+/g, ' ').trim(); return t ? JSON.stringify(t) : null; }
    if (n.nodeType !== 1) return null;
    const tag = n.tagName.toLowerCase();
    const attrs = [...n.attributes].filter(a => !isDefault(tag, a)).map(a => {
      let v = a.value;
      if (booleans.has(a.name)) v = '';
      if (a.name === 'class') v = v.split(/\s+/).filter(Boolean).sort().join(' ');
      if (a.name === 'style') v = n.style.cssText;
      return a.name + '=' + v;
    }).sort();
    const kids = tag === 'script' || tag === 'style' ? [] : [...n.childNodes].map(walk).filter(Boolean);
    return '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>' + kids.join('') + '</' + tag + '>';
  };
  return document.compatMode + ' ' + document.title + ' ' + walk(document.documentElement);
}

async function render(page, url, title) {
  // the deflate loader writes the page after its own first load: wait for the written title
  await page.goto(url, { waitUntil: 'commit' });
  await page.waitForFunction(t => document.title === t && document.body, title, { timeout: 15000 });
  await page.waitForTimeout(300);
  return { dom: await page.evaluate(snapshot), png: await page.screenshot() };
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
const toolPage = await ctx.newPage();
const errors = [];
toolPage.on('pageerror', e => errors.push('tool: ' + e.message));
await toolPage.goto(tool);
await toolPage.waitForFunction(() => window.HTMLMinifier);

let failed = 0;
const rows = [];
for (const name of examples) {
  const src = fs.readFileSync(path.join(root, 'examples', name), 'utf8');
  const title = src.match(/<title>(.*?)<\/title>/)[1];
  // 1) the packers, called directly in the tool page (file://, so Roadroller's Blob worker runs from file:// too)
  const out = await toolPage.evaluate(async src => {
    const min = await HTMLMinifier.minify(src, minifyOptions(false));
    const deflate = await packDeflate(min);
    const roadroller = await packRoadroller(min, () => {});
    stopWorker();
    return { min, deflate, roadroller };
  }, src);
  // 2) the UI itself: paste, both modes on, wait for Roadroller, read the kept HTML and the URI
  await toolPage.check('#optRoad');
  await toolPage.check('#optDeflate');
  await toolPage.fill('#src', src);
  await toolPage.click('#run');
  await toolPage.waitForFunction(() => /Roadroller: [\d.]+ s|error/.test($('status').textContent), null, { timeout: 120000 });
  const ui = await toolPage.evaluate(() => ({ html: $('outHtml').value, uri: $('outUri').value, status: $('status').textContent }));

  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(name + ': ' + e.message));
  const file = (tag, html) => { const f = path.join(tmp, name.replace('.html', '') + '.' + tag + '.html'); fs.writeFileSync(f, html); return pathToFileURL(f).href; };
  const ref = await render(page, pathToFileURL(path.join(root, 'examples', name)).href, title);
  const variants = {
    minified: file('min', out.min), deflate: file('deflate', out.deflate), roadroller: file('roadroller', out.roadroller),
    'ui html': file('ui', ui.html), 'ui data: URI': ui.uri,
  };
  for (const [tag, url] of Object.entries(variants)) {
    const got = await render(page, url, title);
    const domOk = got.dom === ref.dom, pngOk = got.png.equals(ref.png);
    if (!domOk || !pngOk) {
      failed++;
      console.log(`FAIL ${name} [${tag}] dom:${domOk} pixels:${pngOk}`);
      if (!domOk) {
        let i = 0; while (ref.dom[i] === got.dom[i]) i++;
        console.log('  ref: …' + ref.dom.slice(Math.max(0, i - 80), i + 120) + '\n  got: …' + got.dom.slice(Math.max(0, i - 80), i + 120));
      }
    } else console.log(`ok   ${name} [${tag}]`);
  }
  await page.close();
  rows.push({ name, raw: bytes(src), min: bytes(out.min), deflate: bytes(out.deflate), roadroller: bytes(out.roadroller),
              kept: ui.status.replace(/.*Kept: /, ''), html: bytes(ui.html), uri: bytes(ui.uri) });
}
// module scripts and the load event must run in a deflated page
const late = await toolPage.evaluate(() => packDeflate('<!doctype html><title>late</title><script type=module>document.title+=" module"</script><script>onload=()=>document.title+=" load"</script>'));
fs.writeFileSync(path.join(tmp, 'late.html'), late);
const latePage = await ctx.newPage();
await latePage.goto(pathToFileURL(path.join(tmp, 'late.html')).href, { waitUntil: 'commit' });
const lateOk = await latePage.waitForFunction(() => document.title === 'late module load', null, { timeout: 5000 }).then(() => true, () => false);
if (!lateOk) failed++;
console.log((lateOk ? 'ok  ' : 'FAIL') + ' module scripts and load event run');

// the block claude.ai adds to a served artifact must leave no trace in the result
const plain = fs.readFileSync(path.join(root, 'examples', 'canvas.html'), 'utf8');
const served = plain.replace('<head>', '<head><!-- frame-runtime --><script>window.__FRAME = 1;\n</script><!-- /frame-runtime -->');
await toolPage.uncheck('#optRoad');
const packed = [];
for (const src of [plain, served]) {
  await toolPage.fill('#src', src);
  await toolPage.click('#run');
  await toolPage.waitForFunction(() => /^Kept|error/.test($('status').textContent), null, { timeout: 30000 });
  packed.push(await toolPage.evaluate(() => $('outHtml').value));
}
const runtimeOk = served !== plain && packed[0] === packed[1];
if (!runtimeOk) failed++;
console.log((runtimeOk ? 'ok  ' : 'FAIL') + ' claude.ai runtime removed');
// a deferred stylesheet, once inside the page, must still apply and fire the load event that scripts wait for
const deferred = await toolPage.evaluate(async () => {
  const html = await assemble({ url: 'https://example.com/',
    html: `<!doctype html><title>deferred</title>
      <link id="print" rel="stylesheet" href="a.css" media="print" onload="this.media='all';document.title+=' print'">
      <link rel="preload" as="style" href="b.css" onload="this.onload=null;this.rel='stylesheet';document.title+=' preload'"><p>text`,
    files: [['https://example.com/a.css', 'p{color:rgb(1,2,3)}', 'style'], ['https://example.com/b.css', 'p{width:77px}', 'style']] });
  return [html, await packDeflate(await HTMLMinifier.minify(html, minifyOptions(false)))];
});
for (const [i, html] of deferred.entries()) {
  const file = path.join(tmp, 'deferred' + i + '.html');
  fs.writeFileSync(file, html);
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(file).href, { waitUntil: 'commit' });
  const ok = await page.waitForFunction(() => /print/.test(document.title) && /preload/.test(document.title) && document.getElementById('print')?.media === 'all'
    && getComputedStyle(document.querySelector('p')).color === 'rgb(1, 2, 3)' && getComputedStyle(document.querySelector('p')).width === '77px', null, { timeout: 5000 }).then(() => true, () => false);
  if (!ok) failed++;
  console.log((ok ? 'ok  ' : 'FAIL') + ' deferred stylesheets ' + (i ? 'compacted' : 'embedded'));
  await page.close();
}
// scripts that a page adds with document.write must run from the captured files, in order
const written = await toolPage.evaluate(async () => {
  const html = await assemble({ url: 'https://example.com/',
    html: `<!doctype html><title>written</title><script>
      ['a.js', '/b.js?v=1'].forEach(f => document.write('<script src="' + f + '"><\\/script>'));
      document.writeln('<script src="c.js"><\\/script>', '<script>document.title += " end"<\\/script>');</script>`,
    files: [['https://example.com/a.js', 'document.title+=" a"', 'script'], ['https://example.com/b.js?v=1', 'document.title+=" b"', 'script'],
      ['https://example.com/c.js', 'document.title+=" c"', 'script']] });
  return [html, await packDeflate(await HTMLMinifier.minify(html, minifyOptions(false)))];
});
for (const [i, html] of written.entries()) {
  const file = path.join(tmp, 'written' + i + '.html');
  fs.writeFileSync(file, html);
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(file).href, { waitUntil: 'commit' });
  const ok = await page.waitForFunction(() => document.title === 'written a b c end', null, { timeout: 5000 }).then(() => true, () => false);
  if (!ok) { failed++; console.log(await page.title()); }
  console.log((ok ? 'ok  ' : 'FAIL') + ' document.write scripts ' + (i ? 'compacted' : 'embedded'));
  await page.close();
}
// a script reads back the address of the link it adds, and shows pictures through srcset
const named = await toolPage.evaluate(async () => {
  const red = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>');
  const html = await assemble({ url: 'https://example.com/app/',
    html: `<!doctype html><title>named</title><p>x</p><script>
      const add = (tag, set) => { const e = document.createElement(tag); set(e); document.body.append(e); return e; };
      const a = add('link', e => { e.rel = 'stylesheet'; e.href = 'a.css'; });
      const b = add('link', e => { e.setAttribute('rel', 'stylesheet'); e.setAttribute('href', '/b.css'); });
      const s = add('script', e => e.setAttribute('src', 'c.js'));
      const empty = document.createElement('link');
      window.read = [a.href, a.getAttribute('href'), b.href, b.getAttribute('href'), s.src, s.getAttribute('src'), empty.href, empty.getAttribute('href')];
      add('img', e => e.srcset = 'i.svg 1x, /j.svg 2x');
      add('img', e => e.setAttribute('srcSet', 'i.svg'));
      add('div', e => e.innerHTML = '<img srcset="i.svg 1x, /j.svg 2x">');</script>`,
    files: [['https://example.com/app/a.css', 'p{color:rgb(1, 2, 3)}', 'style'], ['https://example.com/b.css', 'p{width:77px}', 'style'],
      ['https://example.com/app/c.js', 'document.title += " c"', 'script'],
      ['https://example.com/app/i.svg', red, 'asset'], ['https://example.com/j.svg', red, 'asset']] });
  return [html, await packDeflate(await HTMLMinifier.minify(html, minifyOptions(false)))];
});
for (const [i, html] of named.entries()) {
  const file = path.join(tmp, 'named' + i + '.html');
  fs.writeFileSync(file, html);
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(file).href, { waitUntil: 'commit' });
  const ok = await page.waitForFunction(() => document.title === 'named c' && document.images.length === 3
    && [...document.images].every(e => e.naturalWidth && !/(^|\s)[/ij]/.test(e.srcset))
    && getComputedStyle(document.querySelector('p')).color === 'rgb(1, 2, 3)' && getComputedStyle(document.querySelector('p')).width === '77px'
    && JSON.stringify(read) === JSON.stringify(['https://example.com/app/a.css', 'a.css', 'https://example.com/b.css', '/b.css', 'https://example.com/app/c.js', 'c.js', '', null]),
    null, { timeout: 5000 }).then(() => true, () => false);
  if (!ok) { failed++; console.log(await page.evaluate(() => [document.title, window.read, [...document.images].map(e => [e.naturalWidth, e.srcset.slice(0, 60)])])); }
  console.log((ok ? 'ok  ' : 'FAIL') + ' addresses read back and srcset ' + (i ? 'compacted' : 'embedded'));
  await page.close();
}
// a worker imports a captured module whose address it computes
const imported = await toolPage.evaluate(async () => {
  const html = await assemble({ url: 'https://example.com/app/',
    html: `<!doctype html><title>imported</title><script>
      const worker = new Worker('w.js');
      worker.onmessage = ({ data }) => document.title += ' ' + data;
      worker.postMessage('libs/');<\/script>`.replace('<\\/', '</'),
    files: [['https://example.com/app/w.js', `onmessage = async ({ data }) => {
        const { name } = await import((globalThis.packerURL || (u => u))('./' + data + 'm.js', 'https://example.com/app/w.js'));
        postMessage(name + ' ' + await (await fetch('/' + data + 'n.txt')).text());
      };`, 'worker'],
      ['https://example.com/app/libs/m.js', 'export const name = "module";', 'module'],
      ['https://example.com/libs/n.txt', 'data:text/plain;base64,' + btoa('file'), 'asset']] });
  return [html, await packDeflate(await HTMLMinifier.minify(html, minifyOptions(false)))];
});
for (const [i, html] of imported.entries()) {
  const file = path.join(tmp, 'imported' + i + '.html');
  fs.writeFileSync(file, html);
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(file).href, { waitUntil: 'commit' });
  const ok = await page.waitForFunction(() => document.title === 'imported module file', null, { timeout: 5000 }).then(() => true, () => false);
  if (!ok) { failed++; console.log(await page.title()); }
  console.log((ok ? 'ok  ' : 'FAIL') + ' worker imports ' + (i ? 'compacted' : 'embedded'));
  await page.close();
}
await browser.close();
console.table(rows);
if (errors.length) { console.log('page errors:\n' + errors.join('\n')); failed++; }
console.log(failed ? `${failed} FAILURE(S)` : 'ALL PASS');
process.exit(failed ? 1 : 0);
