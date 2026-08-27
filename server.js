// Local, full-featured server. Adds the heavy features (JS rendering via
// puppeteer, yt-dlp shared-link download) on top of the light core.
// For the Vercel deployment see api/index.js, which mounts core only.

const express = require("express");
const path = require("path");
const core = require("./core");
const renderer = require("./renderer");
const downloader = require("./downloader");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

// Light endpoints (crawl, scrape, subdomains, download, preview) + JS rendering
core.registerRoutes(app, {
  renderPage: renderer.renderPage,
  renderAvailable: renderer.isAvailable,
  capabilities: { renderSupported: true, linkSupported: true },
});

/* --------------------------------------- shared-link download (yt-dlp) */

const PLATFORM_HOSTS = {
  instagram: /(^|\.)instagram\.com$/i,
  twitter: /(^|\.)(twitter\.com|x\.com|t\.co)$/i,
};

app.get("/api/link/available", async (_req, res) => {
  try {
    res.json(await downloader.availability());
  } catch {
    res.json({ available: false, ffmpeg: false, version: null });
  }
});

app.get("/api/link/probe", async (req, res) => {
  const target = core.normalizeInputUrl(req.query.url);
  if (!target) return res.status(400).json({ ok: false, error: "Enter a valid link." });

  const platform = req.query.platform;
  if (platform && PLATFORM_HOSTS[platform]) {
    let host;
    try {
      host = new URL(target).hostname;
    } catch {
      host = "";
    }
    if (!PLATFORM_HOSTS[platform].test(host)) {
      const nice = platform === "twitter" ? "X / Twitter" : "Instagram";
      return res.status(400).json({
        ok: false,
        error: `That doesn't look like an ${nice} link (${host}). Switch the platform to Auto-detect, or paste an ${nice} URL.`,
      });
    }
  }

  try {
    const result = await downloader.probe(target, { useLogin: req.query.login === "1" });
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: "Probe failed: " + err.message });
  }
});

app.get("/api/link/download", async (req, res) => {
  const target = core.normalizeInputUrl(req.query.url);
  if (!target) return res.status(400).send("Invalid link.");

  const index = req.query.index ? parseInt(req.query.index, 10) : null;
  const useLogin = req.query.login === "1";

  let base = decodeURIComponent(req.query.name || "media")
    .replace(/[^\w.\-() ]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/[ ._-]+$/, "")
    .trim();
  if (!base) base = "media";
  const ext = (req.query.ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const filename = ext && !base.toLowerCase().endsWith("." + ext) ? `${base}.${ext}` : base;

  res.setHeader("Content-Type", downloader.extToMime(ext));
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  try {
    await downloader.streamDownload(res, target, { index, useLogin });
  } catch (err) {
    if (!res.headersSent) res.status(502).send("Download failed: " + err.message);
    else res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Web Content Downloader running at http://localhost:${PORT}`);
});
