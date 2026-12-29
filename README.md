# HTML Packer

Save a web page as an editable HTML file, or pack an HTML project into a single file you can share.

**[Open HTML Packer](https://vincentbounce.github.io/HTML-Packer/)** · **[Open the local edition](http://localhost:8361/)** · [Local setup](#local-setup)

## Fetch a page

1. Paste a public address into **URL** and click **Fetch**. The page appears in **Input**. You can edit it before saving. Saved files are named after the date the page was created, its title, the shortest form of its address, with `／` in place of `/`, and the date it was updated: `2026-05-04 My game - example.com／game 2026-12-24 updated.html`. Without an update date, the name ends with the page’s version number, such as `v1.2`, if it shows one. The dates come from the page, its address, its server or, for the front page of a GitHub Pages project, its repository. Without a creation date, the name starts with the current month in parentheses, such as `(2026-12)`.
2. Click **Save HTML** to download the current contents of **Input** without compression.
3. For a smaller copy, click **Compact**, check **Preview**, then click **Download** under **Final HTML**.

Only open saved pages you trust. Their scripts run when opened.

## URL examples

Click a game title to visit the original page. The links in each row fill in **URL** and wait for you to click **Fetch**.

| Original page | [HTML Packer on GitHub Pages](https://vincentbounce.github.io/HTML-Packer/) | [HTML Packer local edition](http://localhost:8361/) |
|---|---|---|
| [Sky Raiders — Metal Storm HD](https://sky-raiders-metal-storm-hd.vercel.app/) | [Try online](https://vincentbounce.github.io/HTML-Packer/#url=https://sky-raiders-metal-storm-hd.vercel.app/) | [Try locally](http://localhost:8361/#url=https://sky-raiders-metal-storm-hd.vercel.app/) |
| [Blind Crest](https://blind-crest.zavrenn.workers.dev/) | Blocked by CORS | [Try locally](http://localhost:8361/#url=https://blind-crest.zavrenn.workers.dev/) |
| [Ride or Die](https://tesana.com/game/ride-or-die/play) | HTML only, incomplete | [Try locally](http://localhost:8361/#url=https://play.tesana.ai/game-20261217-1645730e/) |

**Sky Raiders** is a good first example. The game already fits in a single HTML file. **Blind Crest** loads textures as it starts, so it illustrates why capturing the initial HTML alone can miss parts of a game. **Ride or Die** runs in a frame on its page, so its link fetches the game's own address, which leads to its current version.

The table reflects the sites’ cross-origin headers when checked. A successful **Fetch** does not guarantee offline play. A page may embed a game in a separate frame, load more files after a click or depend on a live server.

## Local setup

**GitHub Pages** needs no installation. You can also download `index.html` and double-click it. Both versions load libraries from jsDelivr and need internet access. **Fetch** reads only the HTML, and the source site must allow cross-origin requests (CORS). Relative links may break when you save the page.

**The local edition** uses an isolated Chrome for Testing to load the page and collect startup resources. From the repository folder with Node.js 22 or later, run the following commands.

```bash
npm ci
npx playwright-core install chromium
node tools/server.mjs
```

Open [localhost:8361](http://localhost:8361/). To use an existing Chrome for Testing installation, set `CHROME_FOR_TESTING` to its executable path.

The local server accepts public HTTP and HTTPS addresses on standard ports over IPv4. It captures GET requests until the page has requested nothing for 4 seconds (30 seconds at most). If the page then shows a start button or a canvas, it clicks to start the game, up to twice, and records what loads in the next seconds. Limits: 2,048 resources, 380 MiB and 300 seconds. The saved page can then reach 512 MiB, the longest text Chrome can hold. It uses a fresh browser session without your sign-in cookies.

Games load still more later, so the server also reads the captured code and downloads what it names: imported modules, Web Workers, pictures in stylesheets, and media and data files whose path is written in a script, including `"data/" + name` and numbered names such as `"level" + n + ".json"`. It also downloads files named in the `value` and `data-*` attributes of the page. The saved page embeds all of it and answers the requests of its scripts and Web Workers from there. Paths calculated in other ways can still need the network. If a game has its own address for play, such as `…/?play`, fetch that one. The same goes for a page that only shows the game in a frame, such as those of patch.gg: fetch the address of the frame.

## Pack a file or folder

Paste HTML into **Input**, drop files or a folder there, or use **Open files…** or **Open folder…**. These actions start packing automatically. After you edit **Input**, change an option or select different files, click **Compact** to apply the changes. The button stays disabled while packing or while the result is up to date.

For folders, HTML Packer chooses the shallowest HTML page, preferring `index.html` at the same depth. It inlines linked scripts, stylesheets and media. Use the checkboxes to include extra files that the page requests through `fetch()`. Files beside the page are selected by default except documentation. Subfolders start unchecked and hidden folders are skipped.

In the local edition, **URL** accepts the link of a public claude.ai artifact (`https://claude.ai/artifact/…`) and fetches the artifact itself, not the claude.ai site around it. The online edition cannot: claude.ai blocks other sites from reading these pages.

A page saved from a published claude.ai artifact carries about 45 KB of claude.ai's own runtime. HTML Packer leaves it out of the result and says so next to **Kept**. An artifact that calls claude.ai features, such as its database, loses them outside claude.ai.

## Packing options

HTML Packer minifies HTML with [html-minifier-terser](https://github.com/terser/html-minifier-terser), CSS with [csso](https://github.com/css/csso) and JavaScript with Terser. It compares the result with each selected packing method and keeps the smallest HTML file.

| Option | Effect |
|---|---|
| **Deflate** | Compresses the page with `deflate-raw` and adds a small loader that inflates it on opening. Enabled by default. |
| **Roadroller** | Tries [Roadroller](https://github.com/lifthrasiir/roadroller) in a Web Worker. This can take several seconds. |
| **Aggressive** | Runs three Terser passes with unsafe optimizations and removes default attributes. Shared global names are preserved. Check selectors such as `input[type=text]` and test the result. |
| **Obfuscate** | Runs [javascript-obfuscator](https://github.com/javascript-obfuscator/javascript-obfuscator) on minified inline scripts before packing. It preserves globals and property names and skips event attributes. It may increase file size and startup time. |

**Final HTML** contains the winning file. You can also copy its `data:` URI or use **Download QR** when the URI fits in a QR code (up to 2,953 bytes). The notes below the URI show how much room remains for each browser.

## File examples

| Example | Raw | Kept | Final HTML |
|---|---:|---|---:|
| [simple.html](examples/simple.html) | 974 B | minified only | 730 B |
| [canvas.html](examples/canvas.html) | 6,251 B | deflate | 2,037 B |
| [styled.html](examples/styled.html) | 1,522 B | deflate | 997 B |
| [q1k3/](examples/q1k3) (folder: `index.html`, `l`, `m`) | 18,240 B | deflate | 18,602 B |

[Q1K3](https://github.com/phoboslab/q1k3) is Dominic Szablewski's Quake demake for js13kGames 2021 (MIT, see [its license](examples/q1k3/LICENSE.md)). Its page fetches its maps (`l`) and models (`m`), so it needs a server; [q1k3-packed.html](examples/q1k3-packed.html) is the same game in one file that runs from `file://`. It is about the size of the three files together: the game is already Roadroller-packed, and a page has to carry its compressed bytes as base64 (+33 %), where js13kGames measures a binary ZIP (13.3 KB).

## Packing limits

- For folder imports, extra files are served through `fetch()` only. `url()` references in linked stylesheets are left as written; those in the page's own CSS go inside. The local URL importer can also embed captured CSS resources and replay `XMLHttpRequest` requests.
- The URL importer does not capture iframes. When a site shows a game in an iframe, the saved file holds the site around the game but not the game.
- Above 10 MB, the text areas show only the start of a page. Saving, packing, copying and downloading use the whole page.
- A game that needs its server, for an account or a shared world, does not start offline.
- A saved page drops the site's content security policy, which would refuse the embedded scripts.

## Tests

[Playwright](https://playwright.dev) round trips (`npm i playwright && npx playwright install chromium`):

```bash
node tests/roundtrip.mjs
```

Each of the three single-file examples is packed by the tool itself (minified, deflate, Roadroller, the UI's pick and its `data:` URI); every result must render the same normalized DOM and the same pixels as the original. A page carrying the claude.ai runtime block must pack to the same result as without it.

```bash
node tests/q1k3.cjs
```

The Q1K3 folder, packed through **Open folder…**, must run from `file://` with no error (the original fails on `fetch`).

## License

[MIT](LICENSE)
