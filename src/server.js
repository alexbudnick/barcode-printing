import express from "express";
import bwipjs from "bwip-js";
import { registerDirectPrint } from "./direct-print.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const directPrint = registerDirectPrint(app, {
  json: express.json,
  makeBarcode: sku => bwipjs.toBuffer({bcid:"code128",text:sku,scale:4,height:14,includetext:false,paddingwidth:0,paddingheight:0})
});

function clean(value) {
  return String(value || "").trim();
}

function escapeHtml(value) {
  return clean(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function clampText(value, maxLength) {
  const text = clean(value);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "airtable-dymo-label-printer",
    version: "1.0.6",
    endpoints: [
      "GET /health",
      "GET /label?sku=...&name=...&location=...&serial=...",
      "GET /barcode?sku=..."
    ],
    labelSize: "DYMO 30252 Address - 3.5in x 1.125in",
    note: "v1.0.6 uses an optimized compact layout: location top-right, larger barcode, larger text, and serial bottom-right."
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "airtable-dymo-label-printer",
    version: "1.0.6"
  });
});

app.get("/barcode", async (req, res) => {
  const sku = clean(req.query.sku);

  if (!sku) {
    return res.status(400).send("Missing SKU");
  }

  try {
    const png = await bwipjs.toBuffer({
      bcid: "code128",
      text: sku,
      scale: 3,
      height: 14,
      includetext: false,
      paddingwidth: 0,
      paddingheight: 0
    });

    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.send(png);
  } catch (error) {
    res.status(500).send(error.message);
  }
});

app.get("/label", async (req, res) => {
  const sku = clean(req.query.sku);
  const name = clampText(req.query.name, 72);
  const location = clean(req.query.location);
  const price = clean(req.query.price);
  const serial = clampText(
    req.query.serial ||
    req.query.serialNumber ||
    req.query.serial_number ||
    req.query.sn ||
    req.query.SN ||
    req.query["Serial Number"] ||
    req.query["serial number"],
    44
  );

  if (!sku) {
    return res.status(400).send("Missing SKU");
  }

  const safeSku = escapeHtml(sku);
  const safeName = escapeHtml(name || sku);
  const safeLocation = escapeHtml(location);
  const safePrice = escapeHtml(price);
  const safeSerial = escapeHtml(serial);

  const rightMeta = safeLocation
    ? `LOC: ${safeLocation}`
    : safePrice
      ? safePrice
      : "";

  // Safari uses the macOS driver printable area, which is shorter than the legacy Chrome page.
  const ua = req.get("user-agent") || "";
  const safariPrint = /Macintosh/.test(ua) && /Safari\//.test(ua) && !/(Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS)\//.test(ua);
  const safariCss = safariPrint ? `
    @page { size: 89mm 27.5mm; margin: 0; }
    @media print {
      html, body { width: 100% !important; height: auto !important; min-height: 0 !important; overflow: visible !important; }
      .label { width: 100%; height: auto; padding: 1.5mm 3mm 1.5mm 2mm; overflow: visible; break-inside: avoid; page-break-inside: avoid; }
      .safe-area { width: 100%; height: auto; margin: 0; display: block; overflow: visible; }
      .top-row { height: 4.6mm; }
      .barcode-wrap { height: 10.5mm; }
      .barcode { max-height: 10mm; }
      .bottom-row { height: 4.8mm; }
    }
  ` : "";
  res.vary("User-Agent");

  // Direct printing is opt-in; Windows/Chrome default HTML is unchanged.
  const appleMobile = /iPhone|iPad|iPod/.test(ua);
  if (directPrint.enabled && (req.query.format === "direct" || (!req.query.format && (safariPrint || appleMobile)))) {
    return res.set("Cache-Control","no-store").send(directPrint.render({sku,name,location,serial}));
  }

  // Safari's native PDF viewer cannot reliably invoke window.print().
  // Print a single composed SVG image in a minimal HTML page instead.
  if (safariPrint && req.query.format === "svg") {
    try {
      const png = await bwipjs.toBuffer({
        bcid: "code128", text: sku, scale: 4, height: 14,
        includetext: false, paddingwidth: 0, paddingheight: 0
      });
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="252" height="78" viewBox="0 0 252 78">
        <rect width="252" height="78" fill="white"/>
        <defs><clipPath id="title"><rect x="10" y="0" width="${location ? 176 : 232}" height="23"/></clipPath><clipPath id="loc"><rect x="189" y="0" width="53" height="23"/></clipPath><clipPath id="sku"><rect x="10" y="55" width="${serial ? 132 : 232}" height="23"/></clipPath><clipPath id="sn"><rect x="142" y="55" width="100" height="23"/></clipPath></defs>
        <g font-family="Arial, Helvetica, sans-serif" font-weight="bold" fill="black">
          <text x="10" y="17" font-size="10" clip-path="url(#title)">${safeName}</text>
          ${location ? `<text x="242" y="17" font-size="9" text-anchor="end" clip-path="url(#loc)">${safeLocation}</text>` : ""}
          <image x="18" y="22" width="216" height="31" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${png.toString("base64")}"/>
          <text x="10" y="68" font-size="10" clip-path="url(#sku)">${safeSku}</text>
          ${serial ? `<text x="242" y="68" font-size="9" text-anchor="end" clip-path="url(#sn)">SN: ${safeSerial}</text>` : ""}
        </g>
      </svg>`;
      const src = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
      const pdfUrl = new URLSearchParams({sku, name, location, price, serial, format:"pdf"}).toString();
      return res.set("Cache-Control","no-store").send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safeSku} Label</title>
<style>
@page { margin: 0; }
html,body { margin: 0; padding: 0; background: white; }
.label-image { display: block; width: 3.2in; height: auto; margin: 0; }
@media screen { body { padding: 20px; font: 14px Arial,sans-serif; background: #eee; } .actions { margin-top: 12px; } }
@media print { @page { size: auto; margin: 0; } html,body { width: 100%; height: 100%; margin: 0 !important; padding: 0 !important; overflow: hidden !important; } .label-image { position: absolute; top: 0.38in; left: 50%; width: 3.10in; height: 0.68in; margin: 0; transform: translateX(-50%); object-fit: fill; } .actions { display:none !important; } }
</style></head><body>
<img class="label-image" src="${src}" alt="${safeSku} barcode label">
<div class="actions"><button onclick="window.print()">Print label</button> <a href="/label?${escapeHtml(pdfUrl)}">Open PDF instead</a></div>
<script>window.addEventListener("load", () => { setTimeout(() => window.print(), 500); });</script>
</body></html>`);
    } catch (error) {
      console.error("Safari image generation failed:", error.message);
    }
  }

  // PDF bypasses WebKit's HTML print pagination and clipping entirely.
  // Keep the original HTML path for every non-Safari browser and as a manual fallback.
  if ((safariPrint && req.query.format !== "html") || req.query.format === "pdf") {
    try {
      const { default: PDFDocument } = await import("pdfkit");
      const png = await bwipjs.toBuffer({
        bcid: "code128", text: sku, scale: 4, height: 14,
        includetext: false, paddingwidth: 0, paddingheight: 0
      });
      const doc = new PDFDocument({ size: [252, 78.48], margin: 0, autoFirstPage: true });
      const chunks = [];
      const finished = new Promise((resolve, reject) => {
        doc.on("data", chunk => chunks.push(chunk));
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);
      });
      function fit(value, x, y, width, fontSize, align = "left") {
        doc.font("Helvetica-Bold").fontSize(fontSize);
        let str = String(value || "");
        while (str.length && doc.widthOfString(str) > width) {
          str = str.endsWith("…") ? str.slice(0, -2) + "…" : str.slice(0, -1) + "…";
          if (str === "…") break;
        }
        const offset = align === "right" ? Math.max(0, width - doc.widthOfString(str)) : 0;
        doc.text(str, x + offset, y, { lineBreak: false });
      }
      const locWidth = location ? 53 : 0;
      fit(name || sku, 10, 7, 232 - locWidth, 10);
      if (location) fit(location, 189, 7, 53, 9, "right");
      doc.image(png, 18, 22, { fit: [216, 32], align: "center", valign: "center" });
      const snWidth = serial ? 100 : 0;
      fit(sku, 10, 58, 232 - snWidth, 10);
      if (serial) fit("SN: " + serial, 142, 58, 100, 9, "right");
      doc.end();
      const pdf = await finished;
      return res.set("Content-Type", "application/pdf")
        .set("Content-Disposition", "inline")
        .set("Cache-Control", "no-store").send(pdf);
    } catch (error) {
      console.error("Safari PDF generation failed:", error.message);
      // Preserve the existing label page if PDF rendering is unavailable.
    }
  }

  res.send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeSku} Label</title>
  <style>
    @page {
      size: 3.5in 1.125in;
      margin: 0;
    }

    * {
      box-sizing: border-box;
    }

    html,
    body {
      width: 3.5in;
      height: 1.125in;
      margin: 0;
      padding: 0;
      background: white;
      font-family: Arial, Helvetica, sans-serif;
      color: #000;
    }

    body {
      overflow: hidden;
    }

    .label {
      width: 3.5in;
      height: 1.125in;
      padding: 0;
      overflow: hidden;
      background: white;
    }

    /*
      DYMO/Chrome often clips the far right edge even when @page is exact.
      Keep all real content inside a smaller safe area instead of using the full 3.5in.
    */
    .safe-area {
      width: 3.22in;
      height: 0.935in;
      margin: 0.095in 0.22in 0.095in 0.06in;
      display: grid;
      grid-template-rows: 0.18in 0.50in 0.205in;
      row-gap: 0.025in;
      overflow: hidden;
      background: white;
    }

    .top-row {
      width: 100%;
      height: 0.18in;
      display: flex;
      align-items: center;
      gap: 0.055in;
      overflow: hidden;
      white-space: nowrap;
    }

    .name {
      flex: 1 1 auto;
      min-width: 0;
      font-size: 10.6pt;
      font-weight: 800;
      line-height: 1;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .location {
      flex: 0 0 auto;
      max-width: 0.78in;
      font-size: 10.2pt;
      font-weight: 900;
      line-height: 1;
      text-align: right;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .barcode-wrap {
      width: 100%;
      height: 0.50in;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }

    .barcode {
      width: 3.04in;
      max-width: 100%;
      max-height: 0.49in;
      object-fit: contain;
      display: block;
    }

    .bottom-row {
      width: 100%;
      height: 0.205in;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.08in;
      font-weight: 900;
      line-height: 1;
      white-space: nowrap;
      overflow: hidden;
    }

    .sku {
      flex: 1 1 auto;
      min-width: 0;
      font-size: 10.4pt;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .serial {
      flex: 0 1 auto;
      max-width: 1.28in;
      font-size: 9.0pt;
      text-align: right;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    @media print {
      html,
      body {
        width: 3.5in;
        height: 1.125in;
        margin: 0 !important;
        padding: 0 !important;
        overflow: hidden;
      }
    }

    @media screen {
      html,
      body {
        width: auto;
        height: auto;
        min-height: 100%;
      }

      body {
        padding: 20px;
        background: #eee;
      }

      .label {
        width: 3.5in;
        height: 1.125in;
        background: #fff;
        border: 1px solid #999;
      }
    }
    ${safariCss}
  </style>
</head>
<body>
  <div class="label">
    <div class="safe-area">
      <div class="top-row">
        <div class="name">${safeName}</div>
        ${safeLocation ? `<div class="location">${safeLocation}</div>` : ""}
      </div>

      <div class="barcode-wrap">
        <img
          class="barcode"
          src="/barcode?sku=${encodeURIComponent(sku)}"
          alt="${safeSku} barcode"
        >
      </div>

      <div class="bottom-row">
        <div class="sku">${safeSku}</div>
        ${safeSerial ? `<div class="serial">SN: ${safeSerial}</div>` : ""}
      </div>
    </div>
  </div>

  <script>
    window.addEventListener("load", () => {
      setTimeout(() => window.print(), 300);
    });
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`DYMO label printer app listening on port ${PORT}`);
});
