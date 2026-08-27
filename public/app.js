const form = document.getElementById("scrape-form");
const urlInput = document.getElementById("url-input");
const pagesInput = document.getElementById("pages-input");
const patternInput = document.getElementById("pattern-input");
const fromInput = document.getElementById("from-input");
const toInput = document.getElementById("to-input");
const subdomainsToggle = document.getElementById("subdomains-toggle");
const robotsToggle = document.getElementById("robots-toggle");
const patternRobotsToggle = document.getElementById("pattern-robots-toggle");
const renderToggle = document.getElementById("render-toggle");
const patternRenderToggle = document.getElementById("pattern-render-toggle");
const scanBtn = document.getElementById("scan-btn");
const stopBtn = document.getElementById("stop-btn");
const statusEl = document.getElementById("status");
const progressEl = document.getElementById("progress");
const progressFill = document.getElementById("progress-fill");
const progressText = document.getElementById("progress-text");
const pagesList = document.getElementById("pages-list");
const pagesCount = document.getElementById("pages-count");
const toolbar = document.getElementById("toolbar");
const grid = document.getElementById("grid");
const filtersEl = document.getElementById("filters");
const sourceFilter = document.getElementById("source-filter");
const minSizeInput = document.getElementById("min-size-input");
const downloadAllBtn = document.getElementById("download-all-btn");

const modeTabs = document.querySelectorAll(".mode-tab");
const linksModeBody = document.getElementById("links-mode");
const patternModeBody = document.getElementById("pattern-mode");
const grabModeBody = document.getElementById("grab-mode");
const platformSelect = document.getElementById("platform-select");
const grabInput = document.getElementById("grab-input");
const grabLoginToggle = document.getElementById("grab-login-toggle");
const grabUnavailable = document.getElementById("grab-unavailable");

const subPanelToggle = document.getElementById("subdomain-panel-toggle");
const subPanel = document.getElementById("subdomain-panel");
const domainInput = document.getElementById("domain-input");
const subLimitInput = document.getElementById("sub-limit-input");
const findSubsBtn = document.getElementById("find-subs-btn");
const subStatus = document.getElementById("sub-status");
const subResults = document.getElementById("sub-results");

let items = [];
let stream = null;
let mode = "links";
let activeType = "all";
let activeSource = "all";
let minSize = 0;
let pagesSeen = 0;
const knownSources = new Set();

/* --------------------------------------------------------------- helpers */

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
  statusEl.classList.toggle("hidden", !message);
}

function proxyUrl(endpoint, item) {
  return (
    `/api/${endpoint}?url=` +
    encodeURIComponent(item.url) +
    "&referer=" +
    encodeURIComponent(item.source || item.url)
  );
}

function filenameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop()) || url;
  } catch {
    return url;
  }
}

function shortPath(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

function formatDuration(seconds) {
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function formatSize(bytes) {
  if (bytes > 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  if (bytes > 1024) return Math.round(bytes / 1024) + " KB";
  return bytes + " B";
}

function matchesFilters(item) {
  // Size is only known for rendered pages; unmeasured items are never hidden
  const bigEnough =
    minSize <= 0 ||
    !item.width ||
    !item.height ||
    item.width >= minSize ||
    item.height >= minSize;

  return (
    (activeType === "all" || item.type === activeType) &&
    (activeSource === "all" || item.source === activeSource) &&
    bigEnough
  );
}

/* ------------------------------------------------------------ mode tabs */

modeTabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    mode = tab.dataset.mode;
    modeTabs.forEach((t) => t.classList.toggle("active", t === tab));
    linksModeBody.classList.toggle("hidden", mode !== "links");
    patternModeBody.classList.toggle("hidden", mode !== "pattern");
    grabModeBody.classList.toggle("hidden", mode !== "grab");

    // Carry the typed domain across so switching modes isn't a retype
    if (mode === "pattern" && !patternInput.value && urlInput.value.trim()) {
      const host = urlInput.value.trim().replace(/^https?:\/\//, "").split("/")[0];
      patternInput.value = host + "/{n}/index.html";
    }
    scanBtn.innerHTML = mode === "grab" ? "FETCH &rarr;" : "SCAN &rarr;";
  });
});

// Placeholder follows the chosen platform
platformSelect.addEventListener("change", () => {
  grabInput.placeholder =
    platformSelect.value === "twitter"
      ? "https://x.com/user/status/…"
      : platformSelect.value === "auto"
      ? "https://… (TikTok, YouTube, Reddit, and more)"
      : "https://www.instagram.com/reel/…";
});

// Adapt the UI to what this deployment can actually do. The hosted (Vercel)
// build can't run headless Chrome or yt-dlp, so those controls are removed there.
fetch("/api/capabilities")
  .then((r) => r.json())
  .then((cap) => {
    if (!cap.renderSupported) {
      [renderToggle, patternRenderToggle].forEach((t) => {
        if (!t) return;
        t.checked = false;
        const opt = t.closest(".option");
        if (opt) opt.classList.add("hidden");
      });
      document.querySelectorAll(".render-hint").forEach((el) => el.classList.add("hidden"));
    }

    if (!cap.linkSupported) {
      const tab = document.querySelector('.mode-tab[data-mode="grab"]');
      if (tab) tab.classList.add("hidden");
      if (mode === "grab") document.querySelector('.mode-tab[data-mode="links"]').click();
    } else {
      // Supported here — but tell the user up front if yt-dlp itself isn't installed
      fetch("/api/link/available")
        .then((r) => r.json())
        .then((info) => {
          if (!info.available) grabUnavailable.classList.remove("hidden");
        })
        .catch(() => {});
    }
  })
  .catch(() => {});

/* ---------------------------------------------------------------- render */

function buildCard(item) {
  const card = document.createElement("div");
  card.className = "card";

  const mediaBox = document.createElement("div");
  mediaBox.className = "media-box";

  const badge = document.createElement("span");
  badge.className = "badge " + item.type;
  badge.textContent = item.type;
  mediaBox.appendChild(badge);

  const previewSrc = item.previewUrl || proxyUrl("preview", item);

  // Link items always preview via a still thumbnail (even videos); page-scan
  // videos get an inline <video> player.
  if (item.type === "video" && !item.previewUrl) {
    const video = document.createElement("video");
    video.src = previewSrc;
    video.controls = true;
    video.preload = "metadata";
    video.muted = true;
    mediaBox.appendChild(video);
  } else {
    const img = document.createElement("img");
    img.src = previewSrc;
    img.loading = "lazy";
    img.alt = item.title || filenameOf(item.url);
    img.onerror = () => {
      img.remove();
      const note = document.createElement("div");
      note.className = "broken-note";
      note.textContent = "PREVIEW BLOCKED — DOWNLOAD MAY STILL WORK";
      mediaBox.appendChild(note);
    };
    mediaBox.appendChild(img);
    if (item.type === "video") {
      const play = document.createElement("span");
      play.className = "play-overlay";
      play.textContent = "▶";
      mediaBox.appendChild(play);
    }
  }

  const info = document.createElement("div");
  info.className = "info";

  const name = document.createElement("div");
  name.className = "filename";
  name.title = item.title || item.url;
  name.textContent = item.title || filenameOf(item.url);

  const from = document.createElement("div");
  from.className = "source-line";
  from.title = item.source || item.url || "";
  const bits = [];
  if (item.width && item.height) bits.push(`${item.width}×${item.height}`);
  if (item.duration) bits.push(formatDuration(item.duration));
  if (item.filesize) bits.push(formatSize(item.filesize));
  bits.push("from " + shortPath(item.source || item.url));
  from.textContent = bits.join(" · ");

  const btn = document.createElement("a");
  btn.className = "download-btn";
  btn.href = item.downloadUrl || proxyUrl("download", item);
  btn.textContent = "↓ DOWNLOAD";

  info.append(name, from, btn);
  card.append(mediaBox, info);
  return card;
}

function appendItems(newItems) {
  const fragment = document.createDocumentFragment();
  for (const item of newItems) {
    const card = buildCard(item);
    item.el = card;
    card.style.display = matchesFilters(item) ? "" : "none";
    fragment.appendChild(card);
    items.push(item);

    if (item.source && !knownSources.has(item.source)) {
      knownSources.add(item.source);
      const option = document.createElement("option");
      option.value = item.source;
      option.textContent = shortPath(item.source);
      sourceFilter.appendChild(option);
    }
  }
  grid.appendChild(fragment);
}

// Filters only toggle visibility so previews never reload
function applyFilters() {
  for (const item of items) {
    if (item.el) item.el.style.display = matchesFilters(item) ? "" : "none";
  }
}

function updateCounts() {
  // Counts reflect everything except the type filter itself
  const saved = activeType;
  activeType = "all";
  const inSource = items.filter(matchesFilters);
  activeType = saved;

  const count = (type) => inSource.filter((it) => it.type === type).length;
  document.getElementById("count-all").textContent = `(${inSource.length})`;
  document.getElementById("count-image").textContent = `(${count("image")})`;
  document.getElementById("count-gif").textContent = `(${count("gif")})`;
  document.getElementById("count-video").textContent = `(${count("video")})`;
}

function addPageRow(data) {
  const row = document.createElement("div");
  row.className = "page-row" + (data.ok ? "" : " bad");

  const tick = document.createElement("span");
  tick.className = "tick";
  tick.textContent = data.ok ? "OK" : "!";

  const url = document.createElement("span");
  url.className = "p-url";
  url.title = data.url;
  url.textContent = shortPath(data.url);

  const count = document.createElement("span");
  count.className = "p-count";
  count.textContent = data.ok ? `${data.found} found` : data.error;

  row.append(tick, url, count);

  // Clicking a scanned page filters the grid down to just its media
  if (data.ok && data.found > 0) {
    row.addEventListener("click", () => {
      sourceFilter.value = data.url;
      activeSource = data.url;
      applyFilters();
      updateCounts();
      document.getElementById("grid").scrollIntoView({ behavior: "smooth" });
    });
  }

  pagesList.appendChild(row);
  pagesCount.textContent = ++pagesSeen;
}

function setProgress(scanned, maxPages, totalMedia, queued) {
  progressFill.style.width = Math.min(100, (scanned / maxPages) * 100) + "%";
  progressText.textContent =
    `${scanned} / ${maxPages} pages · ${totalMedia} media found` +
    (queued ? ` · ${queued} queued` : "");
}

function endScan() {
  if (stream) {
    stream.close();
    stream = null;
  }
  scanBtn.disabled = false;
  scanBtn.innerHTML = "SCAN &rarr;";
  stopBtn.classList.add("hidden");
}

/* ------------------------------------------------------------ scan flow */

form.addEventListener("submit", (e) => {
  e.preventDefault();

  if (mode === "grab") {
    grabLink();
    return;
  }

  let params;
  if (mode === "pattern") {
    const pattern = patternInput.value.trim();
    if (!pattern) {
      setStatus("Enter a URL pattern with {n} in it, like example.com/{n}/index.html", true);
      return;
    }
    params = new URLSearchParams({
      mode: "pattern",
      pattern,
      from: fromInput.value || "1",
      to: toInput.value || "10",
      robots: patternRobotsToggle.checked ? "1" : "0",
      render: patternRenderToggle.checked ? "1" : "0",
    });
  } else {
    const url = urlInput.value.trim();
    if (!url) {
      setStatus("Enter a website address to scan.", true);
      return;
    }
    params = new URLSearchParams({
      mode: "links",
      url,
      pages: pagesInput.value || "5",
      subdomains: subdomainsToggle.checked ? "1" : "0",
      robots: robotsToggle.checked ? "1" : "0",
      render: renderToggle.checked ? "1" : "0",
    });
  }

  if (stream) stream.close();
  items = [];
  pagesSeen = 0;
  knownSources.clear();
  grid.innerHTML = "";
  pagesList.innerHTML = "";
  pagesCount.textContent = "0";
  sourceFilter.innerHTML = '<option value="all">ALL PAGES</option>';
  activeType = "all";
  activeSource = "all";
  filtersEl
    .querySelectorAll(".filter-btn")
    .forEach((b) => b.classList.toggle("active", b.dataset.filter === "all"));
  toolbar.classList.add("hidden");
  setStatus("");
  progressFill.style.width = "0%";
  progressText.textContent = params.get("render") === "1" ? "LAUNCHING BROWSER…" : "STARTING…";
  progressEl.classList.remove("hidden");
  scanBtn.disabled = true;
  scanBtn.textContent = "SCANNING…";
  stopBtn.classList.remove("hidden");

  stream = new EventSource("/api/crawl?" + params.toString());

  stream.addEventListener("page", (event) => {
    const data = JSON.parse(event.data);
    setProgress(data.scanned, data.maxPages, data.totalMedia, data.queued);
    addPageRow(data);
    if (data.items && data.items.length) {
      appendItems(data.items);
      toolbar.classList.remove("hidden");
      updateCounts();
    }
  });

  stream.addEventListener("failed", (event) => {
    const data = JSON.parse(event.data);
    progressEl.classList.add("hidden");
    setStatus(data.error, true);
    endScan();
  });

  stream.addEventListener("done", (event) => {
    const data = JSON.parse(event.data);
    progressFill.style.width = "100%";
    progressText.textContent =
      `DONE · ${data.scanned} pages · ${data.totalMedia} media · ${data.stopped}` +
      (data.skippedByRobots ? ` · ${data.skippedByRobots} skipped by robots.txt` : "");

    if (data.totalMedia === 0) {
      const usedRender =
        mode === "pattern" ? patternRenderToggle.checked : renderToggle.checked;
      setStatus(
        usedRender
          ? "Nothing found even with JS rendering. The page may need a login, or it may load " +
              "media only after a click or search."
          : "No media found. If the site builds its gallery with JavaScript, or blocked the " +
              "request, tick RENDER JS and scan again — that opens each page in a real browser."
      );
    }
    endScan();
  });

  // Fires on connection failure, not on our own "failed" event
  stream.onerror = () => {
    if (stream && stream.readyState === EventSource.CLOSED) {
      setStatus("Lost the connection to the server.", true);
      endScan();
    }
  };
});

stopBtn.addEventListener("click", () => {
  progressText.textContent += " · STOPPED";
  endScan();
});

async function grabLink() {
  const url = grabInput.value.trim();
  if (!url) {
    setStatus("Paste a link to a post, reel, or tweet.", true);
    return;
  }
  const platform = platformSelect.value;
  const login = grabLoginToggle.checked ? "1" : "0";

  // Reset the view the same way a scan does
  if (stream) stream.close();
  items = [];
  pagesSeen = 0;
  knownSources.clear();
  grid.innerHTML = "";
  pagesList.innerHTML = "";
  pagesCount.textContent = "0";
  sourceFilter.innerHTML = '<option value="all">ALL PAGES</option>';
  activeType = "all";
  activeSource = "all";
  minSize = 0;
  filtersEl
    .querySelectorAll(".filter-btn")
    .forEach((b) => b.classList.toggle("active", b.dataset.filter === "all"));
  toolbar.classList.add("hidden");
  progressEl.classList.add("hidden"); // single link — no page-crawl progress
  setStatus(login === "1" ? "Reading your browser login and fetching…" : "Fetching media info…");
  scanBtn.disabled = true;
  scanBtn.textContent = "FETCHING…";

  try {
    const params = new URLSearchParams({ url, platform, login });
    const res = await fetch("/api/link/probe?" + params.toString());
    const data = await res.json();

    if (!data.ok) {
      setStatus(data.error || "Could not fetch that link.", true);
      return;
    }

    const linkItems = data.items.map((it) => {
      const ref = it.webpageUrl || url;
      const ext = it.ext || (it.type === "video" ? "mp4" : "jpg");
      return {
        url: ref,
        source: ref,
        type: it.type,
        title: it.title,
        width: it.width || undefined,
        height: it.height || undefined,
        duration: it.duration || undefined,
        filesize: it.filesize || undefined,
        previewUrl: it.thumbnail
          ? "/api/preview?url=" +
            encodeURIComponent(it.thumbnail) +
            "&referer=" +
            encodeURIComponent(ref)
          : undefined,
        downloadUrl:
          "/api/link/download?" +
          new URLSearchParams({
            url,
            index: String(it.index),
            login,
            name: it.title || "media",
            ext,
          }).toString(),
      };
    });

    appendItems(linkItems);
    toolbar.classList.remove("hidden");
    updateCounts();

    const label = platform === "twitter" ? "X / Twitter" : platform === "auto" ? data.platform : "Instagram";
    const found =
      `Found ${linkItems.length} item${linkItems.length === 1 ? "" : "s"} from ${label}. ` +
      `Hit download under each — the file is pulled fresh through the server.`;
    // data.warning appears when we fell back past a login that couldn't be read
    setStatus(data.warning ? "⚠ " + data.warning + "  " + found : found);
  } catch {
    setStatus("Could not reach the server.", true);
  } finally {
    scanBtn.disabled = false;
    scanBtn.innerHTML = "FETCH &rarr;";
  }
}

filtersEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".filter-btn");
  if (!btn) return;
  activeType = btn.dataset.filter;
  filtersEl.querySelectorAll(".filter-btn").forEach((b) => b.classList.toggle("active", b === btn));
  applyFilters();
});

sourceFilter.addEventListener("change", () => {
  activeSource = sourceFilter.value;
  applyFilters();
  updateCounts();
});

minSizeInput.addEventListener("input", () => {
  minSize = parseInt(minSizeInput.value, 10) || 0;
  applyFilters();
  updateCounts();
});

downloadAllBtn.addEventListener("click", () => {
  const visible = items.filter(matchesFilters);
  visible.forEach((item, i) => {
    setTimeout(() => {
      const a = document.createElement("a");
      a.href = proxyUrl("download", item);
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, i * 400); // stagger so the browser doesn't drop downloads
  });
});

/* ------------------------------------------------------- DNS host probe */

subPanelToggle.addEventListener("click", () => {
  const nowHidden = subPanel.classList.toggle("hidden");
  subPanelToggle.textContent = nowHidden ? "DNS HOST PROBE" : "HIDE HOST PROBE";
  if (!nowHidden) {
    if (!domainInput.value && urlInput.value.trim()) {
      domainInput.value = urlInput.value.trim().replace(/^https?:\/\//, "").split("/")[0];
    }
    subPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    domainInput.focus();
  }
});

findSubsBtn.addEventListener("click", async () => {
  const domain = domainInput.value.trim();
  if (!domain) return;

  findSubsBtn.disabled = true;
  findSubsBtn.textContent = "PROBING…";
  subResults.innerHTML = "";
  subStatus.classList.remove("hidden", "error");
  subStatus.textContent = "Probing common host names…";

  try {
    const params = new URLSearchParams({ domain, limit: subLimitInput.value || "20" });
    const res = await fetch("/api/subdomains?" + params.toString());
    const data = await res.json();

    if (!res.ok) {
      subStatus.classList.add("error");
      subStatus.textContent = data.error || "Host lookup failed.";
      return;
    }

    if (!data.found.length) {
      subStatus.textContent = `No live hosts found (probed ${data.probed} names).`;
      return;
    }

    subStatus.textContent =
      `Found ${data.found.length} live host${data.found.length === 1 ? "" : "s"} ` +
      `after probing ${data.probed} of ${data.wordlistSize} names (limit ${data.limit}).`;

    for (const host of data.found) {
      const row = document.createElement("div");
      row.className = "sub-row";

      const left = document.createElement("div");
      left.className = "sub-info";

      const name = document.createElement("div");
      name.className = "sub-host";
      name.textContent = host.hostname;

      const meta = document.createElement("div");
      meta.className = "sub-meta";
      meta.textContent =
        `${host.ip}${host.status ? " · HTTP " + host.status : " · no HTTP response"}` +
        (host.title ? " · " + host.title : "");

      left.append(name, meta);

      const scanThis = document.createElement("button");
      scanThis.className = "sub-scan-btn";
      scanThis.textContent = "Crawl this";
      scanThis.addEventListener("click", () => {
        // Host probe results feed the link crawler, not the pattern scanner
        mode = "links";
        modeTabs.forEach((t) => t.classList.toggle("active", t.dataset.mode === "links"));
        linksModeBody.classList.remove("hidden");
        patternModeBody.classList.add("hidden");
        urlInput.value = host.url;
        window.scrollTo({ top: 0, behavior: "smooth" });
        form.requestSubmit();
      });

      row.append(left, scanThis);
      subResults.appendChild(row);
    }
  } catch {
    subStatus.classList.add("error");
    subStatus.textContent = "Could not reach the server.";
  } finally {
    findSubsBtn.disabled = false;
    findSubsBtn.textContent = "FIND";
  }
});
