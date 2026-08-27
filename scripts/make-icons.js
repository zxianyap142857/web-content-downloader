// Rasterizes public/favicon.svg into PNGs (and a favicon.ico) using the
// headless Chrome that puppeteer-core already drives. No image library needed.
//
//   node scripts/make-icons.js

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-core");
const { findBrowser } = require("../renderer");

const PUBLIC = path.join(__dirname, "..", "public");
const SVG = fs.readFileSync(path.join(PUBLIC, "favicon.svg"), "utf8");

const SIZES = [
  { file: "favicon-16.png", size: 16 },
  { file: "favicon-32.png", size: 32 },
  { file: "favicon-48.png", size: 48 },
  { file: "apple-touch-icon.png", size: 180 },
  { file: "icon-192.png", size: 192 },
  { file: "icon-512.png", size: 512 },
];

async function renderPng(page, size) {
  const html = `<!doctype html><html><head><meta charset="utf-8">
    <style>html,body{margin:0;padding:0}svg{display:block}</style></head>
    <body>${SVG.replace(/width="64"/, `width="${size}"`).replace(/height="64"/, `height="${size}"`)}</body></html>`;
  await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "domcontentloaded" });
  const el = await page.$("svg");
  return el.screenshot({ omitBackground: false, type: "png" });
}

// Minimal ICO container wrapping a single PNG (ICO supports embedded PNG data)
function pngToIco(pngBuffer, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count

  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 == 256)
  entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
  entry.writeUInt8(0, 2); // palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuffer.length, 8); // image size
  entry.writeUInt32LE(header.length + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuffer]);
}

(async () => {
  const executablePath = findBrowser();
  if (!executablePath) {
    console.error("No Chrome/Edge found to rasterize icons.");
    process.exit(1);
  }

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage();

  let ico32 = null;
  for (const { file, size } of SIZES) {
    const png = await renderPng(page, size);
    fs.writeFileSync(path.join(PUBLIC, file), png);
    console.log(`wrote ${file} (${size}x${size}, ${png.length} bytes)`);
    if (size === 32) ico32 = png;
  }

  if (ico32) {
    fs.writeFileSync(path.join(PUBLIC, "favicon.ico"), pngToIco(ico32, 32));
    console.log("wrote favicon.ico (32x32)");
  }

  await browser.close();
  console.log("done");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
