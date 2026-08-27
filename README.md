# Web Content Downloader

A local web app with a neo-brutalist interface: point it at a website, let it walk the sub-pages, and download every image, GIF and video it finds — each with its own download button.

## Run it

```bash
npm install
npm start
```

Then open http://localhost:3000 in your browser.

The **SHARED LINK** mode (Instagram / X / TikTok / …) additionally needs [yt-dlp](https://github.com/yt-dlp/yt-dlp), a Python package:

```bash
python -m pip install --user -r requirements.txt
```

The other modes work without it. If it's missing, the SHARED LINK tab says so.

## Two ways to scan

**CRAWL LINKS** — enter a domain and a page limit (1–100). It starts at your URL, follows links to other pages on the same site (`/1/index.html`, `/2/index.html`, …) breadth-first, and scans each one until it hits the limit. Use this when you don't know the page addresses ahead of time.

**URL PATTERN** — enter a pattern with `{n}` where the number goes, plus a range:

```
example.com/{n}/index.html      from 1 to 10
```

It scans every page in the range whether or not anything links to them. `{n:3}` zero-pads, so page 7 becomes `007`. Range limit is 200 pages.

Both modes stream results live: a progress bar, a **PAGES SCANNED** list showing each sub-page with how much media it held (click a row to filter the grid to just that page), and cards appearing as each page finishes. There's a **STOP** button, and media is deduplicated across the whole scan, so a logo on 20 pages appears once.

## Downloading from a shared social link (SHARED LINK tab)

Paste a link to a single Instagram post/reel or an X/Twitter post and it pulls the image or video straight out — no page scraping. Pick the platform from the dropdown:

- **Instagram** and **X / Twitter** — validated so a wrong-site link gives a clear message. Instagram carousels come back as separate items, each with its own download button.
- **Auto-detect (other sites)** — accepts anything yt-dlp supports (TikTok, YouTube, Reddit, Facebook, and hundreds more). This is where "other social media" lives; general web pages still go through the CRAWL / PATTERN tabs.

Each result shows a thumbnail, title, resolution, duration, and file size. **Use my Chrome login** (optional, off by default) reads your existing Chrome cookies so posts you can already see while logged in — private, age-restricted, or rate-limited — will download; it's only sent to the platform you're fetching from.

> **Note on the Chrome login on Windows.** Chrome keeps an exclusive lock on its cookie database while it's open (and Chrome 127+ also encrypts it), so yt-dlp often can't read it and reports *"Could not copy Chrome cookie database"*. Rather than fail, the app **automatically retries without the login and shows a ⚠ notice** — public posts still come through. To actually use your login, fully quit Chrome first, or use Firefox, or export a `cookies.txt`.

The actual download streams through the server via `yt-dlp -o -` (no temp files) so tokens and hotlink checks are handled server-side, and the browser saves a properly named file.

**Verified working:** a public NASA X post (4K MP4, 11 MB) and two public Instagram reels (6.5 MB MP4) both extracted and downloaded with real, valid files and no login.

> **Note on reliability and rights.** Instagram and X change their internals often; yt-dlp is updated to keep up, so if a link stops working, update it: `python -m pip install --user -U yt-dlp`. Only download content you have the right to, and respect each platform's terms — this tool doesn't bypass logins or private accounts beyond using cookies you already have.

## If images don't show up: RENDER JS

Two common reasons a scan comes back empty or half-empty:

1. **The gallery is built by JavaScript.** The HTML the server sends is nearly blank; images appear only after scripts run. A plain HTTP fetch can't see them.
2. **The site blocked the request** with `403 Forbidden`, because a bare fetch doesn't look like a browser.

Tick **RENDER JS** and both go away. It opens each page in a real headless Chrome (the one already installed on your machine — nothing is downloaded), waits for the network to settle, scrolls to the bottom to trigger lazy loading, then collects media from the live DOM *and* from everything the browser actually fetched over the network.

Measured on a stock-photo site that had been returning `403`: **0 items without it, 100+ with it.**

It's slower — a few seconds per page instead of a fraction of one — so it runs 2 pages at a time instead of 4, and it's off by default. The browser stays warm between pages and shuts itself down 90 seconds after the last scan.

Rendered pages also report each image's real pixel size, shown on the card and usable with the **MIN PX** filter in the toolbar to hide avatars and icons. Items whose size couldn't be measured are never hidden.

## Other features

**Scope control** (link-crawl mode). By default the crawl stays on the exact hostname you entered. Tick **FOLLOW SUBDOMAINS** to also crawl other hosts on the same registrable domain — starting at `wikipedia.org` will then follow `en.wikipedia.org`, `de.wikipedia.org`, and so on.

**robots.txt.** On by default. The crawler reads each origin's `robots.txt` and skips paths disallowed for `User-agent: *`, reporting how many it skipped. You can turn it off, but leave it on for sites you don't own.

**DNS host probe.** A separate tool, collapsed by default — this one looks for other *hosts* on a domain (`shop.example.com`), not pages on one site. It guesses ~84 common names, keeps the ones that resolve and answer over HTTP, and stops at your limit. Each result has a **Crawl this** button that feeds it into the link crawler.

**Media grid.** Every item gets a card with a preview, its filename, the page it came from, and its own download button. Filter by type (Images / GIFs / Videos) or by source page, or use **DOWNLOAD ALL SHOWN**.

## How it works

The code is split so the same logic can run two ways — a full local server and a light Vercel function:

- **`core.js`** — all the dependency-light logic (static scraping, the crawl SSE stream, subdomain probe, download/preview proxy). No puppeteer, no child_process. Exposes `registerRoutes(app, opts)`; the caller injects a `renderPage` function (or `null`) and a capabilities flag.
- **`server.js`** — the local entry. Mounts `core` **plus** the heavy features: JS rendering (`renderer.js`) and the yt-dlp shared-link downloader (`downloader.js`). This is what `npm start` runs.
- **`api/index.js`** — the Vercel entry. Mounts `core` **only**, reports `renderSupported:false, linkSupported:false`, and returns a clear message from the link endpoints. Never imports puppeteer or yt-dlp, so the serverless bundle stays small.

The frontend calls `GET /api/capabilities` on load and removes the RENDER JS toggles and the SHARED LINK tab when the deployment doesn't support them.

Endpoints (all served by `core`, except `/api/link/*` which is local-only):

| Endpoint | Purpose |
| --- | --- |
| `GET /api/capabilities` | `{ renderSupported, linkSupported }` — lets the UI adapt to the deployment. |
| `GET /api/crawl` | Server-Sent Events stream. Params: `mode=links\|pattern`, `render=0\|1`, then either `url` + `pages` + `subdomains` + `robots`, or `pattern` + `from` + `to` + `robots`. Emits `start`, `page`, `done`, `failed`. |
| `GET /api/subdomains` | Params: `domain`, `limit`. Returns live hosts with IP, HTTP status, title. |
| `GET /api/scrape` | Single page, non-streaming. |
| `GET /api/link/probe` | Params: `url`, `platform`, `login`. Extracts media metadata from a shared social link via yt-dlp. |
| `GET /api/link/download` | Streams one item straight from yt-dlp to the browser. Params: `url`, `index`, `login`, `name`, `ext`. |
| `GET /api/link/available` | Reports whether yt-dlp (and ffmpeg) are installed. |
| `GET /api/download` | Streams a file through the server with `Content-Disposition: attachment`. |
| `GET /api/preview` | Same proxying for in-grid previews. |

**`downloader.js`** — the yt-dlp layer behind SHARED LINK. Finds a Python that can run yt-dlp, extracts post metadata (`-J`), normalizes it into media items, and streams downloads with `-o -`. Translates yt-dlp's noisy errors into plain messages (login needed, not found, unsupported site).

**`renderer.js`** — the headless browser layer used when RENDER JS is on. Finds Chrome or Edge on the machine, keeps one instance warm across pages, scrolls each page to trigger lazy loading, and merges media found in the live DOM with media seen in network traffic. Closes itself after 90s idle.

In the fast (non-render) path, media is extracted from `<img>` — including `srcset`, `<noscript>` fallbacks, and a dozen lazy-load attributes like `data-src` and `data-original` — plus `<picture>`, `<video>`/`<source>`, direct file links, Open Graph / Twitter meta tags, and inline or `data-bg` background images. Scanning runs 4 pages at a time (2 when rendering) with a 20s timeout each.

Downloads and previews are proxied through the server rather than linked directly — this bypasses CORS and most hotlink protection, and forces a proper "save file" instead of the browser just opening the image. The proxy sends a full set of browser headers so hotlink-protected CDNs don't reject it, and names the saved file after the format that actually arrived: a CDN serving WebP for a `.jpeg` URL gets saved as `.webp`, so it opens correctly.

**`public/`** — the frontend. Filters toggle card visibility rather than rebuilding the grid, so previews never reload when you switch tabs.

## Icons

The favicon and app icons are generated from one source, [`public/favicon.svg`](public/favicon.svg), by rasterizing it in headless Chrome:

```bash
npm run icons
```

That writes `favicon.ico`, `favicon-16/32/48.png`, `apple-touch-icon.png` (180), and `icon-192/512.png`, all referenced from `index.html` and `site.webmanifest`. Edit the SVG and re-run to reskin them all. **Recommended sizes** for a website: an SVG (scales everywhere) + a 32×32 `.ico` fallback + a 180×180 Apple touch icon + 192/512 for PWA/Android — which is exactly this set.

## Deploying to Vercel

This repo is set up to deploy on Vercel as a **basic scanner** — `vercel.json` serves `public/` statically and routes `/api/*` to `api/index.js`.

```bash
npm i -g vercel
vercel        # preview deploy
vercel --prod # production
```

Or push to GitHub and "Import Project" on vercel.com.

**What works on Vercel:** CRAWL LINKS, URL PATTERN, the DNS host probe, and the download/preview proxy — for pages whose media is in the HTML.

**What does _not_ work on Vercel (by design):**

- **RENDER JS** — a full headless Chrome doesn't fit Vercel's serverless functions. The toggle is hidden there.
- **SHARED LINK (Instagram / X)** — needs to run the yt-dlp binary as a subprocess, which serverless functions can't do; and Instagram/X routinely block datacenter IPs anyway. The tab is hidden there.
- **Long crawls** may hit Vercel's function time limit (10s on the Hobby plan). Keep page counts low, or run locally.

For the **full** feature set online, deploy to a host that runs a persistent container (Render, Railway, Fly.io, or a VPS) where Chrome and yt-dlp can be installed — the local `server.js` runs as-is there. Ask and I'll add a `Dockerfile`.

## Design

Neo-brutalist: cream paper background with a faint grid, 3px solid black borders on everything, hard zero-blur offset shadows, flat saturated colors (yellow, lime, cyan, pink, purple), heavy uppercase type. Buttons physically depress into their shadow when clicked. Responsive down to phone width.

Colors live as CSS custom properties at the top of `public/style.css` — change `--yellow`, `--lime`, `--shadow` and so on to reskin the whole app.

## Limitations and etiquette

- JavaScript-built galleries and most `403` blocks are handled by **RENDER JS** — but it needs Chrome or Edge installed, and it's slower.
- Even with rendering, sites behind a login, or ones that only load media after a click or search, won't give anything up. Infinite-scroll feeds yield only what fits in one auto-scroll pass.
- Only crawl and probe sites you own or have permission to scan, and keep limits modest — every page you scan is real traffic on someone else's server. Downloaded media may be copyrighted; check the site's terms before reusing anything.
