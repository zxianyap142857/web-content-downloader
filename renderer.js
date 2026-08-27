// Renders pages in a real headless Chrome so JavaScript-built galleries,
// lazy-loaded images, and bot-protected sites are visible to the scraper.
// Uses the browser already installed on this machine — nothing to download.

const fs = require("fs");
const puppeteer = require("puppeteer-core");

const CHROME_CANDIDATES = [
  `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env["ProgramFiles(x86)"]}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env["ProgramFiles(x86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const IDLE_SHUTDOWN_MS = 90000;

let browserPromise = null;
let idleTimer = null;
let openPages = 0;

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function isAvailable() {
  return findBrowser() !== null;
}

async function getBrowser() {
  if (!browserPromise) {
    const executablePath = findBrowser();
    if (!executablePath) {
      throw new Error(
        "JS rendering needs Google Chrome or Microsoft Edge installed, and neither was found."
      );
    }
    browserPromise = puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--mute-audio",
        "--no-first-run",
        "--disable-features=IsolateOrigins,site-per-process",
      ],
    });
    browserPromise.catch(() => {
      browserPromise = null;
    });
  }
  return browserPromise;
}

// Shut the browser down once nothing has used it for a while
function scheduleIdleShutdown() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (openPages > 0 || !browserPromise) return;
    const pending = browserPromise;
    browserPromise = null;
    try {
      const browser = await pending;
      await browser.close();
    } catch {
      /* already gone */
    }
  }, IDLE_SHUTDOWN_MS);
}

async function closeBrowser() {
  clearTimeout(idleTimer);
  if (!browserPromise) return;
  const pending = browserPromise;
  browserPromise = null;
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    /* already gone */
  }
}

function typeFromContentType(contentType, url) {
  const ct = (contentType || "").toLowerCase();
  if (ct.startsWith("image/gif") || /\.gif(\?|#|$)/i.test(url)) return "gif";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("image/svg")) return "image";
  if (ct.startsWith("image/")) return "image";
  return null;
}

// Runs inside the page: scroll to the bottom so lazy loaders fire
async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let travelled = 0;
      const step = 600;
      const timer = setInterval(() => {
        window.scrollBy(0, step);
        travelled += step;
        if (travelled >= document.body.scrollHeight || travelled > 30000) {
          clearInterval(timer);
          window.scrollTo(0, 0);
          resolve();
        }
      }, 120);
    });
  });
}

/**
 * Render a page and pull media out of the live DOM plus everything the
 * browser actually fetched over the network.
 */
async function renderPage(href, { timeout = 35000 } = {}) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  openPages++;

  // url -> content-type, collected from real network traffic
  const networkMedia = new Map();

  try {
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });

    page.on("response", (response) => {
      try {
        const url = response.url();
        if (!/^https?:/i.test(url)) return;
        const contentType = response.headers()["content-type"] || "";
        if (/^(image|video)\//i.test(contentType)) {
          if (!networkMedia.has(url)) networkMedia.set(url, contentType);
        }
      } catch {
        /* ignore malformed responses */
      }
    });

    let status = null;
    try {
      const response = await page.goto(href, { waitUntil: "networkidle2", timeout });
      status = response ? response.status() : null;
    } catch (err) {
      // networkidle2 can time out on pages that poll forever — keep whatever loaded
      if (!/timeout/i.test(err.message)) throw err;
    }

    await autoScroll(page);
    await new Promise((resolve) => setTimeout(resolve, 900));

    const dom = await page.evaluate(() => {
      const media = [];
      const seen = new Set();

      const push = (raw, type, width, height) => {
        if (!raw) return;
        let abs;
        try {
          abs = new URL(raw, document.baseURI).href;
        } catch {
          return;
        }
        if (!/^https?:/i.test(abs) || seen.has(abs)) return;
        seen.add(abs);
        media.push({ url: abs, type, width: width || 0, height: height || 0 });
      };

      for (const img of document.querySelectorAll("img")) {
        // currentSrc is what the browser actually picked from srcset
        push(img.currentSrc || img.src, "image", img.naturalWidth, img.naturalHeight);
        for (const attr of ["data-src", "data-original", "data-lazy", "data-lazy-src", "data-full"]) {
          push(img.getAttribute(attr), "image", 0, 0);
        }
      }

      for (const video of document.querySelectorAll("video")) {
        push(video.currentSrc || video.src, "video", video.videoWidth, video.videoHeight);
        push(video.poster, "image", 0, 0);
        for (const source of video.querySelectorAll("source")) push(source.src, "video", 0, 0);
      }

      for (const source of document.querySelectorAll("picture source")) {
        const srcset = source.getAttribute("srcset");
        if (srcset) push(srcset.split(",")[0].trim().split(/\s+/)[0], "image", 0, 0);
      }

      // Computed background images catch CSS-driven hero images and sprites
      for (const el of document.querySelectorAll("*")) {
        const bg = getComputedStyle(el).backgroundImage;
        if (!bg || bg === "none") continue;
        for (const match of bg.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
          push(match[1], "image", 0, 0);
        }
      }

      const links = [];
      for (const a of document.querySelectorAll("a[href]")) {
        try {
          const abs = new URL(a.getAttribute("href"), document.baseURI).href;
          if (/^https?:/i.test(abs)) links.push(abs);
        } catch {
          /* skip bad hrefs */
        }
      }

      return { media, links, title: document.title || "", url: location.href };
    });

    const finalUrl = dom.url || page.url() || href;
    const merged = new Map();

    for (const item of dom.media) {
      // Drop tracking pixels and spacer GIFs, but keep anything not yet measured
      if (item.width > 0 && item.width <= 2 && item.height <= 2) continue;
      const type = /\.gif(\?|#|$)/i.test(item.url) ? "gif" : item.type;
      merged.set(item.url, {
        url: item.url,
        type,
        source: finalUrl,
        width: item.width || undefined,
        height: item.height || undefined,
      });
    }

    // Anything the browser fetched that the DOM sweep missed
    for (const [url, contentType] of networkMedia) {
      if (merged.has(url)) continue;
      const type = typeFromContentType(contentType, url);
      if (type) merged.set(url, { url, type, source: finalUrl });
    }

    return {
      url: finalUrl,
      ok: true,
      status,
      title: (dom.title || "").trim().slice(0, 120),
      media: [...merged.values()],
      links: dom.links,
    };
  } finally {
    openPages--;
    try {
      await page.close();
    } catch {
      /* already closed */
    }
    scheduleIdleShutdown();
  }
}

module.exports = { renderPage, isAvailable, closeBrowser, findBrowser };
