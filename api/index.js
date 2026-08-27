// Vercel serverless entry. Mounts ONLY the light core (static scan, crawl,
// subdomain probe, download/preview proxy). JS rendering (puppeteer) and the
// yt-dlp shared-link downloader can't run in Vercel's serverless model, so they
// are reported as unsupported and their endpoints return a clear message.
//
// Nothing here requires ./renderer or ./downloader, so puppeteer-core and the
// yt-dlp path never get bundled into the function.

const express = require("express");
const core = require("../core");

const app = express();

core.registerRoutes(app, {
  renderPage: null,
  capabilities: { renderSupported: false, linkSupported: false },
});

const HOSTED_MSG =
  "Downloading from Instagram / X isn't available on this hosted version — it needs a server " +
  "that can run yt-dlp. Run the app locally for that feature.";

app.get("/api/link/available", (_req, res) =>
  res.json({ available: false, ffmpeg: false, version: null, hosted: true })
);
app.get("/api/link/probe", (_req, res) => res.status(501).json({ ok: false, error: HOSTED_MSG }));
app.get("/api/link/download", (_req, res) => res.status(501).send(HOSTED_MSG));

module.exports = app;
