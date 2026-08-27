// Shared-link media extraction via yt-dlp.
// Handles Instagram, X/Twitter, and any other site yt-dlp supports.
// yt-dlp maintains the per-platform logic, so this stays small and durable.

const { spawn } = require("child_process");

let cachedPython = null; // resolved once: the command that can run `-m yt_dlp`
let ffmpegChecked = false;
let ffmpegPresent = false;

const VIDEO_EXTS = new Set(["mp4", "webm", "mkv", "mov", "m4v", "ogv", "avi"]);
const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "avif", "bmp", "heic"]);

const EXT_MIME = {
  mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
  m4v: "video/x-m4v", ogv: "video/ogg", jpg: "image/jpeg", jpeg: "image/jpeg",
  png: "image/png", webp: "image/webp", avif: "image/avif", gif: "image/gif",
};

function run(cmd, args, { timeout = 45000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let stderr = "";
    let killed = false;

    const child = spawn(cmd, args, { windowsHide: true });
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeout);

    child.stdout.on("data", (d) => {
      stdout = Buffer.concat([stdout, d]);
      if (stdout.length > maxBuffer) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + err.message, killed });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, killed });
    });
  });
}

// Find a Python that can import yt_dlp. Tries the usual Windows/Unix names.
async function resolvePython() {
  if (cachedPython !== null) return cachedPython || null;
  const candidates =
    process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
  for (const cmd of candidates) {
    const args = cmd === "py" ? ["-3", "-m", "yt_dlp", "--version"] : ["-m", "yt_dlp", "--version"];
    const { code, stdout } = await run(cmd, args, { timeout: 15000 });
    if (code === 0 && stdout.toString().trim()) {
      cachedPython = cmd === "py" ? "py -3" : cmd;
      return cachedPython;
    }
  }
  cachedPython = "";
  return null;
}

// Turn our stored python token back into [command, ...baseArgs]
function pythonInvocation(python) {
  if (python === "py -3") return ["py", ["-3", "-m", "yt_dlp"]];
  return [python, ["-m", "yt_dlp"]];
}

async function ytDlpArgs() {
  const python = await resolvePython();
  if (!python) return null;
  const [cmd, base] = pythonInvocation(python);
  return { cmd, base };
}

async function hasFfmpeg() {
  if (ffmpegChecked) return ffmpegPresent;
  const { code } = await run(process.platform === "win32" ? "ffmpeg" : "ffmpeg", ["-version"], {
    timeout: 8000,
  });
  ffmpegChecked = true;
  ffmpegPresent = code === 0;
  return ffmpegPresent;
}

async function availability() {
  const inv = await ytDlpArgs();
  if (!inv) {
    return { available: false, ffmpeg: false, version: null };
  }
  const { stdout } = await run(inv.cmd, [...inv.base, "--version"], { timeout: 15000 });
  return {
    available: true,
    ffmpeg: await hasFfmpeg(),
    version: stdout.toString().trim() || "unknown",
  };
}

function pickThumbnail(entry) {
  if (Array.isArray(entry.thumbnails) && entry.thumbnails.length) {
    // Prefer a mid-to-large thumbnail; yt-dlp orders them worst-to-best
    const withUrl = entry.thumbnails.filter((t) => t && t.url);
    if (withUrl.length) return withUrl[withUrl.length - 1].url;
  }
  return entry.thumbnail || null;
}

function classifyEntry(entry) {
  const ext = (entry.ext || "").toLowerCase();
  if (ext === "gif") return "gif";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (entry.vcodec && entry.vcodec !== "none") return "video";
  if (typeof entry.duration === "number" && entry.duration > 0) return "video";
  // Instagram photo entries often lack ext at top level but have image formats
  if (Array.isArray(entry.formats) && entry.formats.some((f) => (f.vcodec || "none") === "none" && f.acodec === "none")) {
    return "image";
  }
  return entry.width && entry.height && !entry.duration ? "image" : "video";
}

function normalizeEntry(entry, index) {
  return {
    index, // 1-based, matches yt-dlp --playlist-items
    type: classifyEntry(entry),
    title: (entry.title || entry.description || entry.id || "media").toString().slice(0, 140),
    uploader: entry.uploader || entry.channel || entry.uploader_id || "",
    ext: (entry.ext || "").toLowerCase() || null,
    width: entry.width || null,
    height: entry.height || null,
    duration: typeof entry.duration === "number" ? Math.round(entry.duration) : null,
    filesize: entry.filesize || entry.filesize_approx || null,
    thumbnail: pickThumbnail(entry),
    webpageUrl: entry.webpage_url || entry.url || null,
  };
}

/**
 * Extract metadata for a shared link. Returns { ok, platform, title, items[] }.
 * A single post yields one item; an Instagram carousel yields several.
 */
async function probe(url, { useLogin = false } = {}) {
  const inv = await ytDlpArgs();
  if (!inv) {
    return {
      ok: false,
      error:
        "yt-dlp is not installed. Run:  python -m pip install --user yt-dlp",
    };
  }

  const attempt = (withCookies) => {
    const args = [
      ...inv.base,
      "-J", // dump a single JSON tree (handles carousels as a playlist)
      "--no-warnings",
      "--ignore-config",
      "--playlist-end", // cap in case someone pastes a whole profile/timeline
      "40",
    ];
    if (withCookies) args.push("--cookies-from-browser", "chrome");
    args.push(url);
    return run(inv.cmd, args, { timeout: 60000 });
  };

  let { code, stdout, stderr, killed } = await attempt(useLogin);
  let warning;

  // Chrome locks its cookie DB while running (and v127+ encrypts it), so
  // --cookies-from-browser often can't read it. Rather than hard-fail, retry
  // without the login — public posts still work — and tell the user.
  if (useLogin && isCookieError(stderr) && (killed || code !== 0 || !stdout.length)) {
    const retry = await attempt(false);
    if (!retry.killed && retry.code === 0 && retry.stdout.length) {
      ({ code, stdout, stderr, killed } = retry);
      warning = COOKIE_WARNING;
    } else {
      return { ok: false, error: COOKIE_HELP + cleanError(retry.stderr || stderr) };
    }
  }

  if (killed) return { ok: false, error: "Extraction timed out." };
  if (code !== 0 || !stdout.length) {
    return { ok: false, error: cleanError(stderr) };
  }

  let info;
  try {
    info = JSON.parse(stdout.toString());
  } catch {
    return { ok: false, error: "Could not read the media metadata." };
  }

  let entries;
  if (info._type === "playlist" && Array.isArray(info.entries)) {
    entries = info.entries;
  } else {
    entries = [info];
  }

  const items = entries
    .filter(Boolean)
    .map((entry, i) => normalizeEntry(entry, entry.playlist_index || i + 1));

  if (!items.length) return { ok: false, error: "No downloadable media found at that link." };

  return {
    ok: true,
    platform: info.extractor_key || info.extractor || "unknown",
    title: (info.title || items[0].title || "").toString().slice(0, 140),
    single: entries.length === 1,
    items,
    warning,
  };
}

// The many ways yt-dlp reports "I couldn't read the browser's cookies".
function isCookieError(text) {
  return /could not copy .*cookie|cookie database|cookies from browser|issues\/7271|failed to decrypt|dpapi|could not find .*cookies|unable to (read|open) .*cookie/i.test(
    text || ""
  );
}

const COOKIE_WARNING =
  "Couldn't use your Chrome login — Chrome locks its cookie database while it's open, " +
  "so these are public results. To use your login: fully quit Chrome and try again, or use " +
  "Firefox, or export a cookies.txt.";

const COOKIE_HELP =
  "Couldn't read your Chrome login (Chrome locks its cookie database while it's running, and " +
  "Chrome 127+ encrypts it). Fully quit Chrome and retry, or export a cookies.txt. This post may " +
  "also genuinely require a login. — ";

// yt-dlp errors are verbose; surface the useful line and translate common cases.
function cleanError(stderr) {
  const text = (stderr || "").trim();
  if (!text) return "Extraction failed.";
  const errLine =
    text
      .split(/\r?\n/)
      .reverse()
      .find((l) => /error/i.test(l)) || text.split(/\r?\n/).pop();
  const msg = errLine.replace(/^ERROR:\s*/i, "").trim();

  if (isCookieError(msg)) {
    return (
      "Couldn't read your Chrome login — Chrome locks its cookie database while it's open. " +
      "Fully quit Chrome and retry, or untick “Use my Chrome login” for public posts."
    );
  }
  if (/404|not found|does not exist|no video|unable to download webpage/i.test(msg)) {
    return "Nothing was found at that link — check it's correct and still public. — " + msg.slice(0, 140);
  }
  if (
    /login[ -]?required|requires? (a )?log|requires authentication|sign[ -]?in|need(s)? to log in|rate.?limit|is private|account is private|\bage[- ]?restrict|18\+|only available to|login to view/i.test(
      msg
    )
  ) {
    return (
      "This post needs a login (it may be private, age-restricted, or the platform is rate-" +
      "limiting). Tick “Use my Chrome login” and try again. — " + msg.slice(0, 160)
    );
  }
  if (/Unsupported URL/i.test(msg)) {
    return "That link isn't from a site this downloader recognizes. Try the CRAWL or PATTERN tabs.";
  }
  return msg.slice(0, 220);
}

function extToMime(ext) {
  return EXT_MIME[(ext || "").toLowerCase()] || "application/octet-stream";
}

/**
 * Stream one media item straight to an HTTP response via `yt-dlp -o -`.
 * No temp files: yt-dlp writes the media to stdout and we pipe it through.
 */
async function streamDownload(
  res,
  url,
  { index = null, useLogin = false, format = null, _retry = false } = {}
) {
  const inv = await ytDlpArgs();
  if (!inv) {
    res.status(500).send("yt-dlp is not installed.");
    return;
  }

  const args = [
    ...inv.base,
    "--no-warnings",
    "--ignore-config",
    "-o",
    "-",
    // Prefer a single progressive file so we don't need ffmpeg to merge streams
    "-f",
    format || "b[ext=mp4]/b/bv*+ba/best",
  ];
  if (index) args.push("--playlist-items", String(index));
  else args.push("--no-playlist");
  if (useLogin) args.push("--cookies-from-browser", "chrome");
  args.push(url);

  const child = spawn(inv.cmd, args, { windowsHide: true });

  let started = false;
  let stderr = "";
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 180000);

  child.stderr.on("data", (d) => {
    stderr += d.toString();
    if (stderr.length > 8192) stderr = stderr.slice(-8192);
  });

  child.stdout.once("data", (chunk) => {
    started = true;
    child.stdout.pipe(res);
    res.write(chunk);
  });

  child.on("error", (err) => {
    clearTimeout(killTimer);
    if (!started && !res.headersSent) res.status(502).send("Download failed: " + err.message);
    else res.end();
  });

  child.on("close", (code) => {
    clearTimeout(killTimer);
    if (!started) {
      // Same cookie-lock fallback as probe: retry once without the login
      if (useLogin && !_retry && isCookieError(stderr) && !res.headersSent) {
        streamDownload(res, url, { index, format, useLogin: false, _retry: true });
        return;
      }
      if (!res.headersSent) res.status(502).send(cleanError(stderr));
      else res.end();
    } else {
      res.end();
    }
  });

  // If the client disconnects, stop yt-dlp
  res.on("close", () => {
    if (!child.killed) child.kill("SIGKILL");
  });
}

module.exports = { availability, probe, streamDownload, extToMime };
