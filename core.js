// Dependency-light core: static scraping, crawl (SSE), subdomain probe, and the
// download/preview proxy. No puppeteer, no child_process — safe to bundle into a
// Vercel serverless function. Heavy features (JS rendering, yt-dlp) are injected
// by the caller via registerRoutes(opts), so this file never imports them.

const cheerio = require("cheerio");
const dns = require("dns").promises;
const { Readable } = require("stream");

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  Accept: "*/*",
};

const IMAGE_EXT = /\.(jpe?g|png|webp|avif|bmp|svg|ico|tiff?)(\?|#|$)/i;
const GIF_EXT = /\.gif(\?|#|$)/i;
const VIDEO_EXT = /\.(mp4|webm|ogv|mov|m4v|mkv|avi)(\?|#|$)/i;
const NON_PAGE_EXT =
  /\.(zip|rar|7z|gz|tar|pdf|docx?|xlsx?|pptx?|csv|exe|dmg|msi|apk|mp3|wav|flac|ttf|woff2?|eot|css|js|json|xml|rss)(\?|#|$)/i;

const CRAWL_CONCURRENCY = 4;
const RENDER_CONCURRENCY = 2;
const MAX_PAGES_CAP = 100;
const PATTERN_CAP = 200;
const MAX_SUBDOMAIN_CAP = 100;

/* ---------------------------------------------------------------- helpers */

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function normalizeInputUrl(input) {
  let url = String(input || "").trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function canonicalKey(href) {
  try {
    const u = new URL(href);
    u.hash = "";
    let key = u.href;
    if (u.pathname !== "/" && key.endsWith("/")) key = key.slice(0, -1);
    return key;
  } catch {
    return href;
  }
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildPatternUrls(rawPattern, rawFrom, rawTo) {
  const pattern = String(rawPattern || "").trim();
  if (!pattern) {
    return { error: "Enter a URL pattern containing {n}, e.g. example.com/{n}/index.html" };
  }
  if (!/\{n(?::\d+)?\}/i.test(pattern)) {
    return { error: "The pattern needs an {n} placeholder, e.g. example.com/{n}/index.html" };
  }

  const from = clampInt(rawFrom, 0, 1000000, 1);
  const to = clampInt(rawTo, 0, 1000000, from);
  if (to < from) return { error: "The 'to' number must be the same as or larger than 'from'." };

  const total = to - from + 1;
  if (total > PATTERN_CAP) {
    return { error: `That range is ${total} pages — the limit is ${PATTERN_CAP}.` };
  }

  const urls = [];
  for (let i = from; i <= to; i++) {
    const filled = pattern.replace(/\{n(?::(\d+))?\}/gi, (_, pad) =>
      pad ? String(i).padStart(parseInt(pad, 10), "0") : String(i)
    );
    const abs = normalizeInputUrl(filled);
    if (abs) urls.push(abs);
  }

  if (!urls.length) return { error: "That pattern didn't produce any valid URLs." };
  return { urls };
}

const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au",
  "co.nz", "co.jp", "or.jp", "com.sg", "edu.sg", "gov.sg", "com.my",
  "com.br", "com.mx", "co.in", "co.za", "com.cn", "com.tw", "com.hk",
]);

function registrableDomain(hostname) {
  const parts = hostname.toLowerCase().split(".");
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join(".");
  return lastTwo;
}

function hostInScope(hostname, startHost, includeSubdomains) {
  if (hostname === startHost) return true;
  if (!includeSubdomains) return false;
  return registrableDomain(hostname) === registrableDomain(startHost);
}

/* ------------------------------------------------------- media extraction */

function classify(url) {
  if (GIF_EXT.test(url)) return "gif";
  if (VIDEO_EXT.test(url)) return "video";
  if (IMAGE_EXT.test(url)) return "image";
  return null;
}

function resolveUrl(raw, base) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  try {
    const abs = new URL(trimmed, base);
    if (abs.protocol !== "http:" && abs.protocol !== "https:") return null;
    return abs.href;
  } catch {
    return null;
  }
}

function bestFromSrcset(srcset) {
  let best = null;
  let bestScore = -1;
  for (const part of srcset.split(",")) {
    const [candidate, descriptor] = part.trim().split(/\s+/);
    if (!candidate) continue;
    const score = descriptor ? parseFloat(descriptor) || 0 : 0;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function scrapePage(html, baseUrl) {
  const $ = cheerio.load(html);
  const media = new Map();
  const links = new Set();

  const addMedia = (raw, forcedType) => {
    const abs = resolveUrl(raw, baseUrl);
    if (!abs) return;
    const type = classify(abs) || forcedType;
    if (!type) return;
    if (!media.has(abs)) media.set(abs, { url: abs, type, source: baseUrl });
  };

  const LAZY_ATTRS = [
    "src", "data-src", "data-lazy-src", "data-lazy", "data-original",
    "data-original-src", "data-full", "data-full-src", "data-large",
    "data-image", "data-img", "data-url", "data-hi-res-src", "data-echo",
  ];

  $("img").each((_, el) => {
    const $el = $(el);
    const srcset = $el.attr("srcset") || $el.attr("data-srcset");
    if (srcset) addMedia(bestFromSrcset(srcset), "image");
    for (const attr of LAZY_ATTRS) addMedia($el.attr(attr), "image");
  });

  $("[data-bg], [data-background], [data-background-image]").each((_, el) => {
    const $el = $(el);
    addMedia(
      $el.attr("data-bg") || $el.attr("data-background") || $el.attr("data-background-image"),
      "image"
    );
  });

  $("noscript").each((_, el) => {
    const inner = $(el).text();
    if (!inner || !inner.includes("<img")) return;
    cheerio
      .load(inner)("img")
      .each((_, img) => {
        const srcset = img.attribs?.srcset;
        if (srcset) addMedia(bestFromSrcset(srcset), "image");
        addMedia(img.attribs?.src, "image");
      });
  });

  $("picture source").each((_, el) => {
    const srcset = $(el).attr("srcset");
    if (srcset) addMedia(bestFromSrcset(srcset), "image");
  });

  $("video").each((_, el) => {
    const $el = $(el);
    addMedia($el.attr("src"), "video");
    addMedia($el.attr("poster"), "image");
    $el.find("source").each((_, s) => addMedia($(s).attr("src"), "video"));
  });

  $('meta[property="og:image"], meta[name="twitter:image"]').each((_, el) =>
    addMedia($(el).attr("content"), "image")
  );
  $('meta[property="og:video"], meta[property="og:video:url"]').each((_, el) =>
    addMedia($(el).attr("content"), "video")
  );

  $("[style]").each((_, el) => {
    for (const m of ($(el).attr("style") || "").matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
      addMedia(m[1], "image");
    }
  });

  $("a[href]").each((_, el) => {
    const raw = $(el).attr("href");
    const abs = resolveUrl(raw, baseUrl);
    if (!abs) return;
    if (classify(abs)) {
      addMedia(abs, null);
    } else if (!NON_PAGE_EXT.test(abs)) {
      links.add(abs);
    }
  });

  const title = ($("title").first().text() || "").trim().slice(0, 120);
  return { media: [...media.values()], links: [...links], title };
}

/* --------------------------------------------------------------- robots.txt */

const robotsCache = new Map();

async function getRobotsRules(origin) {
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  let rules = [];
  try {
    const t = withTimeout(8000);
    const res = await fetch(origin + "/robots.txt", { headers: BROWSER_HEADERS, signal: t.signal });
    t.done();
    if (res.ok) {
      const text = await res.text();
      let applies = false;
      for (const line of text.split(/\r?\n/)) {
        const clean = line.split("#")[0].trim();
        if (!clean) continue;
        const idx = clean.indexOf(":");
        if (idx === -1) continue;
        const key = clean.slice(0, idx).trim().toLowerCase();
        const value = clean.slice(idx + 1).trim();
        if (key === "user-agent") applies = value === "*";
        else if (applies && key === "disallow" && value && value !== "/") rules.push(value);
        else if (applies && key === "disallow" && value === "/") rules.push("/");
      }
    }
  } catch {
    rules = [];
  }
  robotsCache.set(origin, rules);
  return rules;
}

async function isRobotsBlocked(href) {
  try {
    const u = new URL(href);
    const rules = await getRobotsRules(u.origin);
    const target = u.pathname + u.search;
    return rules.some((rule) => target.startsWith(rule));
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------- page fetch */

async function fetchPageStatic(href) {
  try {
    const t = withTimeout(20000);
    const res = await fetch(href, {
      headers: { ...BROWSER_HEADERS, Accept: "text/html,*/*" },
      redirect: "follow",
      signal: t.signal,
    });
    t.done();

    if (!res.ok) return { url: href, ok: false, error: `HTTP ${res.status} ${res.statusText}` };

    const contentType = res.headers.get("content-type") || "";
    const finalUrl = res.url || href;

    if (!contentType.includes("html")) {
      const directType =
        classify(finalUrl) ||
        (contentType.startsWith("image/gif")
          ? "gif"
          : contentType.startsWith("image/")
          ? "image"
          : contentType.startsWith("video/")
          ? "video"
          : null);
      if (directType) {
        return {
          url: finalUrl,
          ok: true,
          title: "",
          media: [{ url: finalUrl, type: directType, source: finalUrl }],
          links: [],
        };
      }
      return { url: finalUrl, ok: false, error: "Not an HTML page" };
    }

    const html = await res.text();
    const { media, links, title } = scrapePage(html, finalUrl);
    return { url: finalUrl, ok: true, title, media, links };
  } catch (err) {
    return {
      url: href,
      ok: false,
      error: err.name === "AbortError" ? "Timed out" : "Could not connect",
    };
  }
}

/* ------------------------------------------------------------ subdomains */

const COMMON_SUBDOMAINS = [
  "www", "blog", "shop", "store", "news", "media", "img", "images", "image",
  "static", "assets", "cdn", "cdn1", "cdn2", "files", "download", "downloads",
  "video", "videos", "photo", "photos", "gallery", "docs", "support", "help",
  "api", "app", "web", "portal", "admin", "dashboard", "my", "account",
  "login", "auth", "mail", "webmail", "smtp", "ftp", "dev", "staging", "test",
  "demo", "beta", "alpha", "preview", "m", "mobile", "wap", "forum",
  "community", "wiki", "events", "careers", "jobs", "press", "about",
  "status", "search", "ads", "track", "analytics", "uploads", "content",
  "resources", "public", "data", "cloud", "git", "code", "en", "de", "fr",
  "es", "jp", "cn", "uk", "us", "au", "in", "id", "sg", "my",
];

function cleanDomain(input) {
  let value = String(input || "").trim().toLowerCase();
  value = value.replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  value = value.replace(/^www\./, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) return null;
  return value;
}

async function probeSubdomain(hostname) {
  let ip;
  try {
    ({ address: ip } = await dns.lookup(hostname));
  } catch {
    return null;
  }

  let status = null;
  let scheme = "https";
  let title = "";
  for (const candidate of ["https", "http"]) {
    try {
      const t = withTimeout(7000);
      const res = await fetch(`${candidate}://${hostname}/`, {
        headers: { ...BROWSER_HEADERS, Accept: "text/html,*/*" },
        redirect: "follow",
        signal: t.signal,
      });
      t.done();
      status = res.status;
      scheme = candidate;
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("html")) {
        const html = (await res.text()).slice(0, 20000);
        title = (cheerio.load(html)("title").first().text() || "").trim().slice(0, 100);
      }
      break;
    } catch {
      /* try the next scheme */
    }
  }

  return { hostname, ip, status, url: `${scheme}://${hostname}`, title };
}

/* --------------------------------------------------- download and preview */

const EXT_BY_MIME = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "image/avif": "avif", "image/svg+xml": "svg", "image/bmp": "bmp", "image/x-icon": "ico",
  "image/tiff": "tiff", "video/mp4": "mp4", "video/webm": "webm", "video/ogg": "ogv",
  "video/quicktime": "mov",
};

function fixExtension(filename, contentType) {
  const mime = (contentType || "").split(";")[0].trim().toLowerCase();
  const correct = EXT_BY_MIME[mime];
  if (!correct) return /\.[a-z0-9]{2,5}$/i.test(filename) ? filename : filename + ".bin";

  const match = filename.match(/\.([a-z0-9]{2,5})$/i);
  if (!match) return filename + "." + correct;

  const current = match[1].toLowerCase();
  const equivalent = { jpeg: "jpg", htm: "html", tif: "tiff" }[current] || current;
  if (equivalent === correct) return filename;

  return filename.slice(0, match.index) + "." + correct;
}

function streamThrough(req, res, { asAttachment }) {
  const target = normalizeInputUrl(req.query.url);
  if (!target) {
    res.status(400);
    return asAttachment ? res.send("Invalid URL") : res.end();
  }

  const referer = req.query.referer || target;
  let origin;
  try {
    origin = new URL(referer).origin;
  } catch {
    origin = undefined;
  }

  const t = withTimeout(asAttachment ? 60000 : 30000);
  fetch(target, {
    headers: {
      ...BROWSER_HEADERS,
      Accept: asAttachment
        ? "image/*,video/*,*/*;q=0.8"
        : "image/avif,image/webp,image/apng,image/svg+xml,video/*,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: referer,
      ...(origin ? { Origin: origin } : {}),
      "Sec-Fetch-Dest": "image",
      "Sec-Fetch-Mode": "no-cors",
      "Sec-Fetch-Site": "cross-site",
    },
    redirect: "follow",
    signal: t.signal,
  })
    .then((upstream) => {
      t.done();
      if (!upstream.ok || !upstream.body) {
        res.status(502);
        return asAttachment ? res.send(`Upstream responded with ${upstream.status}`) : res.end();
      }

      res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
      const length = upstream.headers.get("content-length");
      if (length) res.setHeader("Content-Length", length);

      if (asAttachment) {
        let filename =
          decodeURIComponent(new URL(target).pathname.split("/").pop() || "") || "download";
        filename = filename.replace(/[^\w.\-() ]+/g, "_");
        filename = fixExtension(filename, upstream.headers.get("content-type"));
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      } else {
        res.setHeader("Cache-Control", "public, max-age=3600");
      }

      Readable.fromWeb(upstream.body).pipe(res);
    })
    .catch(() => {
      t.done();
      if (!res.headersSent) {
        res.status(502);
        asAttachment ? res.send("Download failed") : res.end();
      } else {
        res.end();
      }
    });
}

/* ----------------------------------------------------------- route mount */

/**
 * Mount all the light endpoints on an Express app.
 * opts.renderPage      async (url) => pageResult, or null when JS rendering
 *                      isn't available on this deployment.
 * opts.renderAvailable optional () => boolean, whether a browser is installed.
 * opts.capabilities    { renderSupported, linkSupported } reported to the client.
 */
function registerRoutes(app, opts = {}) {
  const renderPage = opts.renderPage || null;
  const renderAvailable = opts.renderAvailable || null;
  const capabilities = opts.capabilities || { renderSupported: false, linkSupported: false };

  app.get("/api/capabilities", (_req, res) => res.json(capabilities));

  app.get("/api/crawl", async (req, res) => {
    const mode = req.query.mode === "pattern" ? "pattern" : "links";
    const followLinks = mode === "links";
    const includeSubdomains = req.query.subdomains === "1";
    const respectRobots = req.query.robots !== "0";
    const render = req.query.render === "1";

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const send = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let aborted = false;
    req.on("close", () => {
      aborted = true;
    });

    if (render) {
      if (!renderPage) {
        send("failed", {
          error:
            "RENDER JS isn't available on this hosted version. Run the app locally (with Chrome " +
            "installed) to scan JavaScript-built or bot-protected pages.",
        });
        return res.end();
      }
      if (renderAvailable && !renderAvailable()) {
        send("failed", {
          error:
            "JS rendering needs Google Chrome or Microsoft Edge installed, and neither was found. " +
            "Untick RENDER JS to use the fast scanner instead.",
        });
        return res.end();
      }
    }

    let seeds = [];
    let maxPages;

    if (mode === "pattern") {
      const built = buildPatternUrls(req.query.pattern, req.query.from, req.query.to);
      if (built.error) {
        send("failed", { error: built.error });
        return res.end();
      }
      seeds = built.urls;
      maxPages = seeds.length;
    } else {
      const startUrl = normalizeInputUrl(req.query.url);
      if (!startUrl) {
        send("failed", { error: "Please enter a valid http(s) URL or domain name." });
        return res.end();
      }
      seeds = [startUrl];
      maxPages = clampInt(req.query.pages, 1, MAX_PAGES_CAP, 5);
    }

    const startHost = new URL(seeds[0]).hostname;
    const visited = new Set(seeds.map(canonicalKey));
    const queue = [...seeds];
    const seenMedia = new Set();
    let scanned = 0;
    let totalMedia = 0;
    let skippedByRobots = 0;

    send("start", { start: seeds[0], mode, maxPages, includeSubdomains, respectRobots, render });

    const fetchOne = (href) =>
      render && renderPage
        ? renderPage(href).catch((err) => ({
            url: href,
            ok: false,
            error: /Chrome|Edge/i.test(err.message) ? err.message : "Render failed: " + err.message,
          }))
        : fetchPageStatic(href);

    while (queue.length > 0 && scanned < maxPages && !aborted) {
      const width = render ? RENDER_CONCURRENCY : CRAWL_CONCURRENCY;
      const batch = queue.splice(0, Math.min(width, maxPages - scanned));
      const results = await Promise.all(batch.map(fetchOne));
      if (aborted) break;

      for (const result of results) {
        scanned++;

        if (!result.ok) {
          send("page", {
            url: result.url,
            ok: false,
            error: result.error,
            scanned,
            maxPages,
            queued: queue.length,
            totalMedia,
            items: [],
          });
          continue;
        }

        const fresh = [];
        for (const item of result.media) {
          if (seenMedia.has(item.url)) continue;
          seenMedia.add(item.url);
          fresh.push(item);
        }
        totalMedia += fresh.length;

        if (followLinks && scanned + queue.length < maxPages) {
          for (const link of result.links) {
            if (scanned + queue.length >= maxPages) break;
            const key = canonicalKey(link);
            if (visited.has(key)) continue;
            let host;
            try {
              host = new URL(link).hostname;
            } catch {
              continue;
            }
            if (!hostInScope(host, startHost, includeSubdomains)) continue;
            if (respectRobots && (await isRobotsBlocked(link))) {
              skippedByRobots++;
              visited.add(key);
              continue;
            }
            visited.add(key);
            queue.push(link);
          }
        }

        send("page", {
          url: result.url,
          ok: true,
          title: result.title,
          found: fresh.length,
          items: fresh,
          scanned,
          maxPages,
          queued: queue.length,
          totalMedia,
        });
      }
    }

    send("done", {
      scanned,
      totalMedia,
      skippedByRobots,
      stopped: aborted ? "cancelled" : queue.length > 0 ? "page limit reached" : "no more pages",
    });
    res.end();
  });

  app.get("/api/subdomains", async (req, res) => {
    const domain = cleanDomain(req.query.domain);
    const limit = clampInt(req.query.limit, 1, MAX_SUBDOMAIN_CAP, 20);

    if (!domain) return res.status(400).json({ error: "Enter a domain name like example.com" });

    const candidates = [domain, ...COMMON_SUBDOMAINS.map((s) => `${s}.${domain}`)];
    const found = [];
    let probed = 0;
    const CONCURRENCY = 15;

    for (let i = 0; i < candidates.length && found.length < limit; i += CONCURRENCY) {
      const batch = candidates.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map((host) => probeSubdomain(host)));
      probed += batch.length;
      for (const result of results) {
        if (result && found.length < limit) found.push(result);
      }
    }

    res.json({ domain, probed, wordlistSize: candidates.length, limit, found });
  });

  app.get("/api/scrape", async (req, res) => {
    const target = normalizeInputUrl(req.query.url);
    if (!target) return res.status(400).json({ error: "Please enter a valid http(s) URL." });

    const result = await fetchPageStatic(target);
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ page: result.url, items: result.media });
  });

  app.get("/api/download", (req, res) => streamThrough(req, res, { asAttachment: true }));
  app.get("/api/preview", (req, res) => streamThrough(req, res, { asAttachment: false }));
}

module.exports = { registerRoutes, normalizeInputUrl };
