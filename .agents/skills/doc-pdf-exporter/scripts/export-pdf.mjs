#!/usr/bin/env node
/**
 * Xuất tài liệu Markdown (.md) sang PDF dạng báo cáo, chuẩn chung của dự án Code Documentation Generator (Nhóm 2.1).
 *
 * Bố cục: trang bìa, mục lục có số trang, mỗi "Phần"/"Phụ lục" bắt đầu trang mới,
 * header chạy tên tài liệu, footer "Trang x / y". Dùng `marked` có sẵn trong node_modules
 * và Chrome/Edge headless cài trên máy (không cần Puppeteer).
 *
 * Cách dùng:
 *   node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input docs-new/vi/02_API_Contract_Errors_and_Security.md --output docs/02_API_Contract_Errors_and_Security.pdf
 *   node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input notes.md --no-cover --no-toc
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_GUESS = path.resolve(SCRIPT_DIR, "..", "..", "..", "..");

const PROJECT_NAME = "Code Documentation Generator";
const TEAM_NAME = "Nhóm 2.1";
const DEFAULT_FOOTER = `${PROJECT_NAME} (${TEAM_NAME})`;
/** Các khóa metadata không đưa lên bìa vì bìa đã ghi tên dự án. */
const COVER_SKIPPED_KEYS = new Set(["sản phẩm", "dự án"]);

// ---------------------------------------------------------------------------
// Tham số dòng lệnh
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let input = "";
  let output = "";
  let title = "";
  let footer = "";
  let keepHtml = false;
  let cover = true;
  let toc = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--input" || arg === "-i") && argv[i + 1]) {
      input = argv[++i];
    } else if ((arg === "--output" || arg === "-o") && argv[i + 1]) {
      output = argv[++i];
    } else if ((arg === "--title" || arg === "-t") && argv[i + 1]) {
      title = argv[++i];
    } else if ((arg === "--footer" || arg === "-f") && argv[i + 1]) {
      footer = argv[++i];
    } else if (arg === "--keep-html") {
      keepHtml = true;
    } else if (arg === "--no-cover") {
      cover = false;
    } else if (arg === "--no-toc") {
      toc = false;
    } else if (!arg.startsWith("-") && !input) {
      input = arg;
    }
  }

  if (!input) {
    console.error(
      "Thiếu tham số --input <đường_dẫn_file.md>.\n" +
        "Ví dụ: node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input docs/QA_UAT_Specification.md"
    );
    process.exit(1);
  }

  const resolvedInput = path.resolve(process.cwd(), input);
  const resolvedOutput = output
    ? path.resolve(process.cwd(), output)
    : resolvedInput.replace(/\.md$/i, ".pdf");

  return {
    input: resolvedInput,
    output: resolvedOutput,
    title: title.trim(),
    footer: footer.trim(),
    keepHtml,
    cover,
    toc,
  };
}

// ---------------------------------------------------------------------------
// Tiện ích
// ---------------------------------------------------------------------------

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripTags(html) {
  return String(html)
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

/** Chuỗi an toàn cho thuộc tính `content` của CSS. */
function cssString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
}

async function loadMarked() {
  const candidates = [
    path.join(process.cwd(), "node_modules", "marked", "lib", "marked.esm.js"),
    path.join(REPO_ROOT_GUESS, "node_modules", "marked", "lib", "marked.esm.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      return mod.marked;
    }
  }
  const mod = await import("marked");
  return mod.marked;
}

function detectHeadlessBrowser() {
  const envBrowser = process.env.PDF_BROWSER_PATH;
  if (envBrowser && existsSync(envBrowser)) {
    return envBrowser;
  }

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }

  throw new Error(
    "Không tìm thấy trình duyệt Microsoft Edge hoặc Google Chrome. Hãy cài đặt hoặc đặt biến môi trường PDF_BROWSER_PATH."
  );
}

// ---------------------------------------------------------------------------
// Biến đổi HTML do marked sinh ra
// ---------------------------------------------------------------------------

/** Tách `# Tiêu đề` và danh sách metadata (`- **Khóa:** giá trị`) ngay bên dưới để đưa lên bìa. */
function extractTitleAndMeta(bodyHtml) {
  const h1 = bodyHtml.match(/^\s*<h1[^>]*>([\s\S]*?)<\/h1>\s*/);
  if (!h1) return { titleHtml: "", meta: [], body: bodyHtml };

  let rest = bodyHtml.slice(h1[0].length);
  const meta = [];
  const list = rest.match(/^<ul>\s*([\s\S]*?)<\/ul>\s*/);
  if (list) {
    const items = [...list[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1].trim());
    const parsed = items.map((item) => item.match(/^<strong>([^<]+?):<\/strong>\s*([\s\S]*)$/));
    if (parsed.length > 0 && parsed.every(Boolean)) {
      for (const m of parsed) {
        meta.push({ key: m[1].trim(), valueHtml: m[2].trim().replace(/\.$/, "") });
      }
      rest = rest.slice(list[0].length);
    }
  }
  return { titleHtml: h1[1].trim(), meta, body: rest };
}

const STATUS_TAGS = [
  { text: "Đề xuất, chưa triển khai", label: "Đề xuất", cls: "tag-proposed" },
  { text: "Đề xuất", label: "Đề xuất", cls: "tag-proposed" },
  { text: "Đã triển khai", label: "Đã triển khai", cls: "tag-done" },
];

function tagStatusLabels(html) {
  let out = html;
  for (const { text, label, cls } of STATUS_TAGS) {
    out = out.split(`<strong>${text}</strong>`).join(`<span class="tag ${cls}">${label}</span>`);
    out = out.split(`<strong>${text}:</strong>`).join(`<span class="tag ${cls}">${label}</span>`);
  }
  return out;
}

function enhanceBadges(bodyHtml) {
  return bodyHtml
    .replace(/<strong>Closed \(Fixed\)<\/strong>/g, '<span class="badge badge-pass">Closed (Fixed)</span>')
    .replace(/<strong>High \(Security\)<\/strong>/g, '<span class="badge badge-p0">High (Security)</span>')
    .replace(/<strong>PASS \(Baseline\)<\/strong>/g, '<span class="badge badge-pass">PASS (Baseline)</span>')
    .replace(/<strong>100% PASS<\/strong>/g, '<span class="badge badge-pass">100% PASS</span>')
    .replace(/<strong>PASS<\/strong>/g, '<span class="badge badge-pass">PASS</span>')
    .replace(/<strong>FAIL<\/strong>/g, '<span class="badge badge-p0">FAIL</span>')
    .replace(/<td([^>]*)>Pending<\/td>/g, '<td$1><span class="badge badge-pending">Pending</span></td>')
    .replace(/<td([^>]*)><em>Pending<\/em><\/td>/g, '<td$1><span class="badge badge-pending">Pending</span></td>')
    .replace(/<td([^>]*)>P0<\/td>/g, '<td$1><span class="badge badge-p0">P0</span></td>')
    .replace(/<td([^>]*)>P1<\/td>/g, '<td$1><span class="badge badge-p1">P1</span></td>')
    .replace(/<td([^>]*)>P2<\/td>/g, '<td$1><span class="badge badge-p2">P2</span></td>');
}

/** Quy tắc chung: phần mở đầu trước chương đầu tiên luôn nằm dưới tiêu đề "Giới thiệu". */
function ensureIntroHeading(html) {
  const firstH2 = html.search(/<h2[ >]/);
  const before = firstH2 === -1 ? html : html.slice(0, firstH2);
  if (!stripTags(before)) return html;
  return `<h2>Giới thiệu</h2>\n${html}`;
}

const REQUIRED_COVER_KEYS = ["Loại tài liệu", "Phạm vi", "Đối tượng đọc"];

/** Link tới file .md khác: trong PDF không mở được, nên đổi thành tên tài liệu kèm số hiệu. */
function rewriteDocLinks(html) {
  return html.replace(/<a href="([^"#:]+?\.md)(#[^"]*)?"[^>]*>([\s\S]*?)<\/a>/g, (_m, href, _hash, text) => {
    const num = path.basename(href).match(/^(\d{2})_/);
    const suffix = num ? ` <span class="doc-ref-no">(tài liệu ${num[1]})</span>` : "";
    return `<span class="doc-ref">${text}</span>${suffix}`;
  });
}

/** Ảnh dùng đường dẫn tuyệt đối để file HTML tạm ở đâu cũng hiển thị được. */
function absolutizeImages(html, baseDir) {
  return html.replace(/<img([^>]*?)src="([^"]+)"/g, (m, pre, src) => {
    if (/^(?:[a-z]+:|\/\/|#)/i.test(src)) return m;
    const abs = pathToFileURL(path.resolve(baseDir, decodeURI(src))).href;
    return `<img${pre}src="${abs}"`;
  });
}

/** `<p><img></p>` + `<p><em>Hình ...</em></p>` thành `<figure>` có chú thích. */
function buildFigures(html) {
  return html
    .replace(
      /<p>\s*(<img[^>]*>)\s*<\/p>\s*<p>\s*<em>([\s\S]*?)<\/em>\s*<\/p>/g,
      '<figure>$1<figcaption>$2</figcaption></figure>'
    )
    .replace(/<p>\s*(<img[^>]*>)\s*<\/p>/g, "<figure>$1</figure>");
}

/**
 * Ô bảng ngắn giữ trên một dòng; đường dẫn dài trong bảng chỉ xuống dòng sau dấu "/".
 */
const SHORT_CELL_CHARS = 24;

// Khổ A4 = 841.92 pt; lề dưới 20 mm = 56.7 pt; vùng nội dung cao 297 - 24 - 20 = 253 mm = 717 pt.
const PAGE_BOTTOM_PT = 56.7;
// Chương mới cần ít nhất 1/3 vùng nội dung còn trống bên dưới tiêu đề, nếu không thì sang trang mới.
const MIN_ROOM_FOR_CHAPTER_PT = 717 / 3;

/**
 * Chrome vẽ mỗi trang với ma trận "0.24 … cm" rồi "3.125 … cm" (1 px CSS = 0.75 pt).
 * Hệ số thứ hai nhỏ hơn 3.125 nghĩa là trang đó bị thu nhỏ cho vừa khổ giấy.
 */
function countShrunkPages(pdf) {
  let shrunk = 0;
  let from = 0;
  for (;;) {
    const start = pdf.indexOf("stream", from);
    if (start < 0) break;
    const dataStart = pdf[start + 6] === 0x0d ? start + 8 : start + 7;
    const end = pdf.indexOf("endstream", dataStart);
    if (end < 0) break;
    from = end + 9;
    let text;
    try {
      text = zlib.inflateSync(pdf.subarray(dataStart, end)).subarray(0, 300).toString("latin1");
    } catch {
      continue;
    }
    if (!/^\.2\d* 0 0 -[\d.]+ [\d.]+ [\d.]+ cm/.test(text)) continue;
    const m = text.match(/\n([\d.]+) 0 0 \1 [-\d.]+ [-\d.]+ cm/);
    if (m && parseFloat(m[1]) < 3.12) shrunk += 1;
  }
  return shrunk;
}

function tidyTableCells(html) {
  return html.replace(/<(td|th)(\s[^>]*)?>([\s\S]*?)<\/\1>/g, (_m, tag, attrs = "", inner) => {
    const text = stripTags(inner);
    const short = text.length > 0 && text.length <= SHORT_CELL_CHARS && !/<br\s*\/?>/i.test(inner);
    const content = inner.replace(/<code>([^<]{25,})<\/code>/g, (_c, code) => `<code>${code.replace(/\//g, "/<wbr>")}</code>`);
    const cls = short ? ' class="nw"' : "";
    return `<${tag}${attrs}${cls}>${content}</${tag}>`;
  });
}

/**
 * Đánh id cho h2/h3, nhận diện "Phần N:" / "Phụ lục X:" làm chương, gom mục lục.
 * Mỗi heading có một mốc `t-N` để đọc lại số trang từ PDF.
 */
function structureHeadings(html) {
  const toc = [];
  let counter = 0;

  const out = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_m, level, inner) => {
    const anchor = `t-${++counter}`;
    let statusHtml = "";
    let text = inner;
    for (const { text: source, label, cls } of STATUS_TAGS) {
      const wrapped = `(${source})`;
      if (text.includes(wrapped)) {
        text = text.split(wrapped).join("").replace(/\s{2,}/g, " ").trim();
        statusHtml += ` <span class="tag ${cls}">${label}</span>`;
      }
    }

    if (level === "2") {
      const chapter = text.match(/^(Phần\s+\d+|Phụ lục\s+[A-Z0-9]+)\s*[:.]\s*([\s\S]+)$/);
      if (chapter) {
        toc.push({ level: 2, anchor, label: chapter[1], html: chapter[2] });
        return (
          `<h2 class="chapter" id="${anchor}"><span class="chapter-no">${chapter[1]}</span>` +
          `<span class="chapter-title">${chapter[2]}${statusHtml}</span></h2>`
        );
      }
      // Chương không đánh số (ví dụ "Giới thiệu") vẫn là chương: sang trang mới, có mặt trong mục lục.
      toc.push({ level: 2, anchor, label: "", html: text });
      return `<h2 class="chapter" id="${anchor}"><span class="chapter-title">${text}${statusHtml}</span></h2>`;
    }

    const numbered = text.match(/^(\d+(?:\.\d+)*)\.?\s+([\s\S]+)$/);
    if (numbered) {
      toc.push({ level: 3, anchor, label: numbered[1], html: numbered[2] });
      return `<h3 id="${anchor}"><span class="sec-no">${numbered[1]}</span>${numbered[2]}${statusHtml}</h3>`;
    }
    toc.push({ level: 3, anchor, label: "", html: text });
    return `<h3 id="${anchor}">${text}${statusHtml}</h3>`;
  });

  return { html: out, toc };
}

// ---------------------------------------------------------------------------
// Bìa: sơ đồ lời gọi hàm (call graph) vẽ từ các hàm thật của pipeline
// ---------------------------------------------------------------------------

const PIPELINE_LAYERS = [
  ["createApp", "cloneGithubRepository", "buildSafeGitEnv"],
  ["parseRepository", "parseSourceFile", "buildCodeMap"],
  ["planTopologicalNodeBatches", "generateNodeDocsInBatches", "buildFeatureRollupDocs"],
  ["verifyDocument", "autoFixMermaidSyntax", "sanitizeMarkdownOutput"],
];

function seededRandom(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function hashString(text) {
  let h = 2166136261;
  for (const ch of text) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildCoverGraphSvg(seedText) {
  const rand = seededRandom(hashString(seedText));
  const colX = [20, 66, 112, 158];
  const top = 52;
  const rowGap = 21;

  const nodes = PIPELINE_LAYERS.map((layer, li) =>
    layer.map((name, ni) => ({
      name,
      x: colX[li],
      y: top + ni * rowGap + (li % 2 === 1 ? rowGap / 2 : 0) + (rand() - 0.5) * 6,
    }))
  );

  // Một đường đi được tô sáng qua mỗi lớp: hình ảnh chính của bìa.
  const path_ = nodes.map((layer) => layer[Math.floor(rand() * layer.length)]);

  const edges = [];
  for (let li = 0; li < nodes.length - 1; li++) {
    for (const from of nodes[li]) {
      for (const to of nodes[li + 1]) {
        if (rand() < 0.45) edges.push({ from, to, hot: false });
      }
    }
  }
  for (let i = 0; i < path_.length - 1; i++) {
    edges.push({ from: path_[i], to: path_[i + 1], hot: true });
  }

  const curve = ({ from, to }) => {
    const x1 = from.x + 1.6;
    const x2 = to.x - 1.6;
    const mid = (x1 + x2) / 2;
    return `M${x1.toFixed(2)} ${from.y.toFixed(2)} C${mid.toFixed(2)} ${from.y.toFixed(2)} ${mid.toFixed(2)} ${to.y.toFixed(2)} ${x2.toFixed(2)} ${to.y.toFixed(2)}`;
  };

  const coldEdges = edges
    .filter((e) => !e.hot)
    .map((e) => `<path d="${curve(e)}" class="g-edge"/>`)
    .join("");
  const hotEdges = edges
    .filter((e) => e.hot)
    .map((e) => `<path d="${curve(e)}" class="g-edge-hot"/>`)
    .join("");
  const nodeMarks = nodes
    .flat()
    .map((n) => {
      const hot = path_.includes(n);
      return (
        `<circle cx="${n.x}" cy="${n.y.toFixed(2)}" r="${hot ? 1.6 : 1.1}" class="${hot ? "g-node-hot" : "g-node"}"/>` +
        `<text x="${n.x - 1.4}" y="${(n.y - 2.6).toFixed(2)}" class="${hot ? "g-label-hot" : "g-label"}">${n.name}()</text>`
      );
    })
    .join("");

  return `<svg class="cover-graph" viewBox="0 0 210 297" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${coldEdges}${hotEdges}${nodeMarks}</svg>`;
}

function buildCoverHtml({ titleHtml, meta, docNumber, seedText }) {
  const typeEntry = meta.find((m) => m.key.toLowerCase() === "loại tài liệu");
  const rows = meta.filter(
    (m) => !COVER_SKIPPED_KEYS.has(m.key.toLowerCase()) && m !== typeEntry
  );
  const typeLine = typeEntry ? `<p class="cover-type">${typeEntry.valueHtml}</p>` : "";
  const metaHtml = rows.length
    ? `<dl class="cover-meta">${rows
        .map((m) => `<div><dt>${m.key}</dt><dd>${m.valueHtml}</dd></div>`)
        .join("")}</dl>`
    : "";

  return `<section class="cover">
  ${buildCoverGraphSvg(seedText)}
  <header class="cover-head">
    <p class="cover-project">${PROJECT_NAME}</p>
    <p class="cover-team">${TEAM_NAME}</p>
  </header>
  <div class="cover-main">
    ${docNumber ? `<p class="cover-number">${docNumber}</p>` : ""}
    <h1 class="cover-title">${titleHtml}</h1>
    ${typeLine}
  </div>
  ${metaHtml}
</section>`;
}

function buildTocHtml(toc, pageMap) {
  const rows = toc
    .map((entry) => {
      const page = pageMap?.get(entry.anchor);
      const pageText = page ? String(page) : "";
      const label = entry.label ? `<span class="toc-label">${entry.label}</span>` : "";
      return (
        `<li class="toc-l${entry.level}"><a href="#${entry.anchor}">` +
        `${label}<span class="toc-text">${entry.html}</span>` +
        `<span class="toc-leader"></span><span class="toc-pg">${pageText}</span></a></li>`
      );
    })
    .join("\n");
  return `<nav class="toc"><h2 class="toc-title">Mục lục</h2><ol>${rows}</ol></nav>`;
}

// ---------------------------------------------------------------------------
// Đọc số trang của từng mốc từ PDF (named destinations do Chrome ghi ra)
// ---------------------------------------------------------------------------

function readPdfObject(pdf, num) {
  const m = pdf.match(new RegExp(`(?:^|[\\r\\n\\s])${num} 0 obj([\\s\\S]*?)endobj`));
  return m ? m[1] : null;
}

function readAnchorPositions(pdfBuffer) {
  const pdf = pdfBuffer.toString("latin1");
  const catalog = pdf.match(/\/Type\s*\/Catalog([\s\S]*?)>>/);
  if (!catalog) return null;
  const pagesRef = catalog[0].match(/\/Pages\s+(\d+)\s+0\s+R/);
  if (!pagesRef) return null;

  const order = [];
  const walk = (num, depth) => {
    if (depth > 32) return;
    const obj = readPdfObject(pdf, num);
    if (!obj) return;
    const kids = obj.match(/\/Kids\s*\[([^\]]*)\]/);
    if (/\/Type\s*\/Pages\b/.test(obj) && kids) {
      for (const k of kids[1].matchAll(/(\d+)\s+0\s+R/g)) walk(k[1], depth + 1);
    } else {
      order.push(num);
    }
  };
  walk(pagesRef[1], 0);
  const pageIndex = new Map(order.map((num, i) => [num, i + 1]));

  let destsBody = null;
  const destsRef = catalog[0].match(/\/Dests\s+(\d+)\s+0\s+R/);
  if (destsRef) destsBody = readPdfObject(pdf, destsRef[1]);
  if (!destsBody) {
    const inline = catalog[0].match(/\/Dests\s*<<([\s\S]*?)>>/);
    destsBody = inline ? inline[1] : null;
  }
  if (!destsBody) return null;

  const result = new Map();
  const re = /\/([^\s/\[\]<>()]+)\s*\[\s*(\d+)\s+0\s+R\s*\/XYZ\s+[-\d.]+\s+([-\d.]+)/g;
  for (const m of destsBody.matchAll(re)) {
    const page = pageIndex.get(m[2]);
    if (page) result.set(m[1], { page, y: parseFloat(m[3]) });
  }
  return result;
}

function readAnchorPages(pdfBuffer) {
  const positions = readAnchorPositions(pdfBuffer);
  return positions && new Map([...positions].map(([anchor, pos]) => [anchor, pos.page]));
}

// ---------------------------------------------------------------------------
// Tài liệu HTML hoàn chỉnh
// ---------------------------------------------------------------------------

function buildHtmlDocument({ title, headerText, footerText, coverHtml, tocHtml, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --navy: #14213d;
      --blue: #2557d6;
      --ink: #273043;
      --muted: #667085;
      --rule: #d5dbe5;
      --tint: #f3f5f9;
      --serif: "Times New Roman", Times, "Liberation Serif", serif;
      /* Báo cáo: toàn bộ chữ dùng Times New Roman; chỉ code giữ font monospace. */
      --sans: "Times New Roman", Times, "Liberation Serif", serif;
      --mono: "SF Mono", Menlo, Consolas, "Cascadia Code", "Liberation Mono", monospace;
    }

    @page {
      size: A4;
      margin: 24mm 20mm 20mm 22mm;
      @top-left {
        content: ${cssString(headerText)};
        font: 500 9pt var(--sans);
        color: var(--muted);
        vertical-align: bottom;
        padding-bottom: 3mm;
        border-bottom: 0.4pt solid var(--rule);
      }
      @top-right {
        content: ${cssString(TEAM_NAME)};
        font: 500 9pt var(--sans);
        color: var(--muted);
        vertical-align: bottom;
        padding-bottom: 3mm;
        border-bottom: 0.4pt solid var(--rule);
      }
      @bottom-left {
        content: ${cssString(footerText)};
        font: 400 9pt var(--sans);
        color: var(--muted);
        vertical-align: top;
        padding-top: 3mm;
      }
      @bottom-right {
        content: "Trang " counter(page) " / " counter(pages);
        font: 600 9pt var(--sans);
        color: var(--navy);
        vertical-align: top;
        padding-top: 3mm;
      }
    }
    @page cover {
      margin: 0;
      @top-left { content: none; border: none; }
      @top-right { content: none; border: none; }
      @bottom-left { content: none; }
      @bottom-right { content: none; }
    }

    * { box-sizing: border-box; }
    html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body {
      margin: 0;
      font-family: var(--serif);
      font-size: 11pt;
      line-height: 1.5;
      color: var(--ink);
      font-variant-numeric: lining-nums;
      hyphens: manual;
    }

    /* ---------- Bìa ---------- */
    .cover {
      page: cover;
      position: relative;
      width: 210mm;
      height: 297mm;
      overflow: hidden;
      background: var(--navy);
      color: #ffffff;
      font-family: var(--sans);
      break-after: page;
    }
    .cover-graph { position: absolute; inset: 0; width: 210mm; height: 297mm; }
    .g-edge { fill: none; stroke: #2f4775; stroke-width: 0.3; }
    .g-edge-hot { fill: none; stroke: #7fa2ff; stroke-width: 0.55; }
    .g-node { fill: #14213d; stroke: #51699b; stroke-width: 0.35; }
    .g-node-hot { fill: #7fa2ff; stroke: #c9d7ff; stroke-width: 0.35; }
    .g-label { font: 2.2px var(--mono); fill: #5d73a3; }
    .g-label-hot { font: 600 2.2px var(--mono); fill: #c9d7ff; }
    .cover-head { position: absolute; top: 22mm; left: 22mm; right: 22mm; }
    .cover-project { margin: 0; font-size: 12pt; font-weight: 650; letter-spacing: 0.1px; }
    .cover-team { margin: 1mm 0 0; font-size: 10pt; color: #a9b6d3; }
    .cover-main { position: absolute; left: 22mm; right: 26mm; top: 142mm; }
    .cover-number {
      margin: 0 0 2mm;
      font-size: 54pt;
      line-height: 1;
      font-weight: 250;
      color: #7fa2ff;
      font-variant-numeric: tabular-nums;
    }
    .cover-title {
      margin: 0;
      font-size: 27pt;
      line-height: 1.18;
      font-weight: 650;
      letter-spacing: -0.3px;
      color: #ffffff;
      border: none;
      padding: 0;
    }
    .cover-type { margin: 5mm 0 0; font-size: 11pt; line-height: 1.45; color: #c9d3e6; max-width: 140mm; }
    .cover-type::first-letter { text-transform: uppercase; }
    .cover-meta {
      position: absolute;
      left: 22mm;
      right: 22mm;
      bottom: 22mm;
      margin: 0;
      padding-top: 5mm;
      border-top: 0.5pt solid #3a5180;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(70mm, 1fr));
      column-gap: 10mm;
      row-gap: 4mm;
    }
    .cover-meta dt { font-size: 8pt; color: #8fa3c7; margin-bottom: 1mm; }
    .cover-meta dd { margin: 0; font-size: 9pt; line-height: 1.45; color: #e6ebf5; }
    .cover-meta dd::first-letter { text-transform: uppercase; }
    .cover code { background: rgba(255, 255, 255, 0.1); color: #e6ebf5; }

    /* ---------- Mục lục ---------- */
    .toc { break-after: page; font-family: var(--sans); }
    .toc-title {
      font-size: 20pt;
      font-weight: 650;
      color: var(--navy);
      margin: 0 0 8mm;
      padding: 0;
      border: none;
    }
    .toc ol { list-style: none; margin: 0; padding: 0; max-width: none; }
    .toc li { break-inside: avoid; }
    .toc a { display: flex; align-items: baseline; color: inherit; text-decoration: none; }
    .toc-l2 { margin-top: 4.5mm; font-size: 12pt; font-weight: 600; color: var(--navy); }
    .toc-l2:first-child { margin-top: 0; }
    .toc-l3 { margin-top: 1.4mm; padding-left: 8mm; font-size: 10.5pt; color: var(--ink); }
    .toc-label { flex: none; min-width: 19mm; color: var(--blue); }
    .toc-l3 .toc-label { min-width: 10mm; color: var(--muted); font-variant-numeric: tabular-nums; }
    .toc-text { flex: 0 1 auto; }
    .toc-leader { flex: 1 1 auto; min-width: 6mm; margin: 0 2mm; border-bottom: 0.6pt dotted #aab3c3; transform: translateY(-0.8mm); }
    .toc-pg { flex: none; min-width: 7mm; text-align: right; font-variant-numeric: tabular-nums; }

    /* ---------- Tiêu đề ---------- */
    h1, h2, h3, h4, h5 { font-family: var(--sans); color: var(--navy); break-after: avoid; page-break-after: avoid; break-inside: avoid; page-break-inside: avoid; }
    h2 { font-size: 15pt; font-weight: 650; margin: 9mm 0 3mm; }
    /* Chương mới chạy liền; exporter chỉ thêm .newpage khi chỗ còn lại trên trang dưới 1/3. */
    h2.chapter { margin: 16mm 0 7mm; padding-top: 0; }
    h2.chapter.newpage, .toc + main > h2.chapter:first-child { break-before: page; page-break-before: always; margin-top: 0; }
    .chapter-no { display: block; font-size: 10.5pt; font-weight: 600; color: var(--blue); margin-bottom: 1.5mm; }
    .chapter-title {
      display: block;
      font-size: 21pt;
      line-height: 1.2;
      letter-spacing: -0.2px;
      padding-bottom: 4mm;
      border-bottom: 2pt solid var(--blue);
      max-width: 160mm;
    }
    h3 { font-size: 12pt; font-weight: 650; margin: 7mm 0 2.5mm; line-height: 1.3; }
    .sec-no { color: var(--blue); margin-right: 2.5mm; font-variant-numeric: tabular-nums; }
    h4 { font-size: 11.5pt; font-weight: 650; margin: 5mm 0 2mm; color: var(--ink); }
    h5 { font-size: 11pt; font-weight: 650; margin: 4mm 0 1.5mm; color: var(--ink); }

    /* ---------- Văn bản ---------- */
    p { margin: 0 0 2.6mm; max-width: 152mm; orphans: 3; widows: 3; }
    ul, ol { margin: 0 0 3mm; padding-left: 6mm; max-width: 152mm; }
    li { margin-bottom: 1.2mm; }
    li > ul, li > ol { margin-top: 1.2mm; margin-bottom: 0; }
    strong { font-weight: 700; color: #1b2537; }
    a { color: var(--blue); text-decoration: none; }
    hr { border: none; border-top: 0.5pt solid var(--rule); margin: 6mm 0; }
    hr:has(+ h2), hr:has(+ h3), hr:last-child { display: none; }
    .doc-ref { font-style: italic; }
    .doc-ref-no { color: var(--muted); font-size: 0.92em; }

    blockquote {
      margin: 3mm 0 4mm;
      padding: 2.5mm 4mm;
      max-width: 152mm;
      background: var(--tint);
      border-left: 2pt solid var(--blue);
      font-size: 10.5pt;
    }
    blockquote p:last-child { margin-bottom: 0; }

    /* ---------- Mã nguồn ---------- */
    code {
      font-family: var(--mono);
      font-size: 0.82em;
      background: var(--tint);
      color: #1b2a4a;
      padding: 0.2mm 1mm;
      border-radius: 0.6mm;
      word-break: normal;
      overflow-wrap: break-word;
    }
    pre {
      margin: 3mm 0 4mm;
      padding: 3mm 4mm;
      background: #f6f7f9;
      border-radius: 1mm;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      orphans: 4;
      widows: 4;
      font-size: 7.6pt;
      line-height: 1.5;
    }
    pre code { background: none; padding: 0; font-size: 1em; line-height: inherit; color: #1b2a4a; }

    /* ---------- Bảng ---------- */
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 3mm 0 5mm;
      font-family: var(--sans);
      font-size: 9.5pt;
      line-height: 1.42;
    }
    /* Không tách một bảng ra hai trang; chỉ bảng dài hơn một trang mới bị ngắt (lặp lại hàng tiêu đề). */
    table { break-inside: avoid; page-break-inside: avoid; }
    p:has(+ table), h3 + p:has(+ table), h4 + p:has(+ table) { break-after: avoid; page-break-after: avoid; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    th {
      background: var(--navy);
      color: #ffffff;
      font-weight: 600;
      text-align: left;
      vertical-align: bottom;
      padding: 2mm 2.2mm;
    }
    th code { background: rgba(255, 255, 255, 0.14); color: #ffffff; }
    td { padding: 1.7mm 2.2mm; vertical-align: top; border-bottom: 0.4pt solid var(--rule); overflow-wrap: break-word; }
    td.nw, th.nw { white-space: nowrap; }
    tbody tr:nth-child(even) td { background: #f7f9fc; }
    td code { font-size: 0.9em; }
    table.dense { font-size: 8.5pt; }
    table.long { break-inside: auto; page-break-inside: auto; }
    table.breakcode td code, table.breakcode th code { overflow-wrap: anywhere; }

    /* ---------- Hình ---------- */
    figure { margin: 4mm 0 5mm; break-inside: avoid; page-break-inside: avoid; }
    figure img { display: block; max-width: 100%; max-height: 200mm; height: auto; margin: 0 auto; }
    figcaption { margin-top: 2mm; font-family: var(--sans); font-size: 9.5pt; color: var(--muted); text-align: center; }
    img { max-width: 100%; height: auto; }

    /* ---------- Nhãn trạng thái và badge ---------- */
    .tag, .badge {
      display: inline-block;
      font-family: var(--sans);
      font-size: 8.5pt;
      font-weight: 600;
      line-height: 1.35;
      padding: 0.2mm 1.6mm;
      border-radius: 1mm;
      white-space: nowrap;
      vertical-align: 0.15em;
      font-style: normal;
    }
    h2 .tag, h3 .tag, h4 .tag { font-size: 7.2pt; margin-left: 1.5mm; vertical-align: 0.25em; }
    .tag-proposed { background: #fdf1d8; color: #8a4b05; }
    .tag-done { background: #dcf3e4; color: #17603a; }
    .badge-pass { background: #dcf3e4; color: #17603a; }
    .badge-pending { background: #fdf1d8; color: #8a4b05; }
    .badge-p0 { background: #fde2e1; color: #9b1c1c; }
    .badge-p1 { background: #e0e9ff; color: #1e3f9e; }
    .badge-p2 { background: #e8ebf1; color: #3b4558; }
  </style>
</head>
<body>
${coverHtml}
${tocHtml}
<main>
${bodyHtml}
</main>
<script>
  // Ô ngắn được giữ một dòng, nhưng không bao giờ để bảng rộng hơn trang:
  // nếu Chrome phải thu nhỏ cả tài liệu cho vừa khổ giấy thì bìa và chữ đều co lại.
  // Script chạy ở chế độ màn hình, nên tạm đặt <main> rộng bằng vùng in (210 - 22 - 20 mm).
  const main = document.querySelector("main");
  main.style.width = "168mm";
  const fits = (t) => t.scrollWidth <= main.clientWidth;
  const measure = document.createElement("canvas").getContext("2d");
  for (const table of main.querySelectorAll("table")) {
    // Thứ tự cân chỉnh khi bảng chật: giữ một dòng cho mã định danh (TC-API-02, P0, số liệu)
    // và tiêu đề cột ngắn ("Mức ưu tiên"), để cột hẹp không bị bẻ tiêu đề thành nhiều dòng.
    const len = (c) => c.textContent.trim().length;
    const isToken = (c) => c.tagName === "TD" && !/\\s/.test(c.textContent.trim()) && len(c) <= 10;
    const relax = (pick) => table.querySelectorAll(".nw").forEach((c) => pick(c) && c.classList.remove("nw"));
    if ((table.rows[0]?.cells.length ?? 0) >= 6) relax((c) => c.tagName === "TD" && len(c) > 12);
    // Tiêu đề cột: tối đa 12 ký tự thì một dòng; dài hơn thì được tối đa hai dòng.
    // Đặt min-width cho cột vừa đủ hai dòng để cột số liệu hẹp không ép tiêu đề thành ba, bốn dòng,
    // còn phần rộng còn lại nhường cho cột nội dung.
    for (const th of table.querySelectorAll("th")) {
      if (len(th) <= 12) continue;
      th.classList.remove("nw");
      const style = getComputedStyle(th);
      // Không dùng style.font: thuộc tính tắt này rỗng khi có font-variant-numeric, canvas sẽ đo bằng font mặc định.
      measure.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
      // Độ rộng nhỏ nhất để tiêu đề vừa hai dòng: thử mọi điểm ngắt giữa các từ.
      const words = th.textContent.trim().split(/\\s+/);
      const w = (from, to) => measure.measureText(words.slice(from, to).join(" ")).width;
      let twoLines = w(0, words.length);
      for (let k = 1; k < words.length; k += 1) twoLines = Math.min(twoLines, Math.max(w(0, k), w(k, words.length)));
      const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      th.style.minWidth = Math.ceil(twoLines + pad + 4) + "px";
    }
    const steps = [
      () => relax((c) => c.tagName === "TD" && !isToken(c)), // 1. ô dữ liệu dài xuống dòng
      () => table.classList.add("dense"), // 2. hạ cỡ chữ bảng
      () => table.classList.add("breakcode"), // 3. code dài trong ô được ngắt giữa chừng
      () => table.querySelectorAll("th").forEach((th) => { th.classList.remove("nw"); th.style.minWidth = ""; }), // 4. bỏ ràng buộc tiêu đề
    ];
    for (const step of steps) {
      if (fits(table)) break;
      step();
    }
  }
  // Bảng cao hơn nửa trang được tách giữa các hàng (hàng tiêu đề lặp lại ở trang sau),
  // thay vì nhảy nguyên khối sang trang mới và để lại khoảng trống lớn.
  const pageHeight = (() => {
    const probe = document.createElement("div");
    probe.style.height = "126mm";
    main.append(probe);
    const h = probe.offsetHeight;
    probe.remove();
    return h;
  })();
  for (const table of main.querySelectorAll("table")) {
    if (table.offsetHeight > pageHeight) table.classList.add("long");
  }
  main.style.width = "";
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// In PDF bằng trình duyệt headless
// ---------------------------------------------------------------------------

async function runHeadlessPrint(browserPath, htmlFile, pdfFile, userDataDir) {
  const htmlUrl = pathToFileURL(htmlFile).href;
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-crash-reporter",
    "--no-first-run",
    "--no-default-browser-check",
    "--allow-file-access-from-files",
    `--user-data-dir=${userDataDir}`,
    "--no-pdf-header-footer",
    `--print-to-pdf=${pdfFile}`,
    htmlUrl,
  ];

  await fs.rm(pdfFile, { force: true });
  await new Promise((resolve, reject) => {
    const child = spawn(browserPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || existsSync(pdfFile)) {
        resolve();
      } else {
        reject(new Error(`Trình duyệt thoát với mã lỗi ${code}: ${stderr.trim()}`));
      }
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.input)) {
    throw new Error(`Không tìm thấy file Markdown đầu vào: ${opts.input}`);
  }

  const marked = await loadMarked();
  const browserPath = detectHeadlessBrowser();
  const markdown = await fs.readFile(opts.input, "utf-8");
  const inputDir = path.dirname(opts.input);

  const rawHtml = await marked.parse(markdown, { gfm: true, breaks: false });
  const { titleHtml, meta, body } = extractTitleAndMeta(rawHtml);

  const fallbackTitle = path.basename(opts.input, path.extname(opts.input));
  const title = opts.title || stripTags(titleHtml) || fallbackTitle;
  const docNumber = path.basename(opts.input).match(/^(\d{2})_/)?.[1] ?? "";

  if (opts.cover) {
    const keys = new Set(meta.map((m) => m.key.toLowerCase()));
    const missing = REQUIRED_COVER_KEYS.filter((k) => !keys.has(k.toLowerCase()));
    if (missing.length) {
      console.warn(`Cảnh báo: bìa thiếu ${missing.join(", ")} (thêm "- **Khóa:** giá trị" ngay dưới tiêu đề #).`);
    }
  }

  let bodyHtml = ensureIntroHeading(body);
  if (!opts.cover && titleHtml) {
    bodyHtml = `<h1 class="plain-title">${titleHtml}</h1>\n${bodyHtml}`;
  }
  bodyHtml = absolutizeImages(bodyHtml, inputDir);
  bodyHtml = buildFigures(bodyHtml);
  bodyHtml = rewriteDocLinks(bodyHtml);
  bodyHtml = tagStatusLabels(bodyHtml);
  bodyHtml = enhanceBadges(bodyHtml);
  bodyHtml = tidyTableCells(bodyHtml);
  const structured = structureHeadings(bodyHtml);

  const coverHtml = opts.cover
    ? buildCoverHtml({
        titleHtml: rewriteDocLinks(titleHtml || escapeHtml(title)),
        meta: meta.map((m) => ({ ...m, valueHtml: rewriteDocLinks(m.valueHtml) })),
        docNumber,
        seedText: docNumber || title,
      })
    : "";

  const chapterAnchors = [...structured.html.matchAll(/<h2 class="chapter" id="(t-\d+)"/g)].map((m) => m[1]);
  const markNewPages = (html, forced) =>
    html.replace(/<h2 class="chapter" id="(t-\d+)"/g, (m, id) =>
      forced.has(id) ? `<h2 class="chapter newpage" id="${id}"` : m,
    );
  const forced = new Set();
  const render = (pageMap) =>
    buildHtmlDocument({
      title,
      headerText: docNumber ? `${docNumber}  ${title}` : title,
      footerText: opts.footer || DEFAULT_FOOTER,
      coverHtml,
      tocHtml: opts.toc && structured.toc.length ? buildTocHtml(structured.toc, pageMap) : "",
      bodyHtml: markNewPages(structured.html, forced),
    });

  await fs.mkdir(path.dirname(opts.output), { recursive: true });
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "doc-pdf-"));
  const htmlPath = path.join(tempDir, "document.html");
  const profileDir = path.join(tempDir, "browser-profile");

  try {
    let finalHtml = render(null);
    if (opts.toc && structured.toc.length) {
      // In nháp để lấy vị trí từng mục. Chương nào bắt đầu ở 1/3 cuối trang thì ép sang trang mới,
      // rồi in nháp lại (vị trí các chương sau thay đổi), đến khi không còn chương nào như vậy.
      // Cuối cùng ghi số trang vào mục lục.
      const draftPdf = path.join(tempDir, "draft.pdf");
      let positions = null;
      for (let pass = 0; pass <= chapterAnchors.length; pass += 1) {
        await fs.writeFile(htmlPath, render(null), "utf-8");
        await runHeadlessPrint(browserPath, htmlPath, draftPdf, profileDir);
        positions = readAnchorPositions(await fs.readFile(draftPdf));
        if (!positions) break;
        const late = chapterAnchors.find((id) => {
          const pos = positions.get(id);
          return pos && !forced.has(id) && pos.y - PAGE_BOTTOM_PT < MIN_ROOM_FOR_CHAPTER_PT;
        });
        if (!late) break;
        forced.add(late);
      }
      const pageMap = positions && new Map([...positions].map(([a, pos]) => [a, pos.page]));
      if (pageMap && pageMap.size > 0) {
        finalHtml = render(pageMap);
      } else {
        console.warn("Cảnh báo: không đọc được số trang từ bản nháp; mục lục sẽ không có số trang.");
      }
    }

    await fs.writeFile(htmlPath, finalHtml, "utf-8");
    await runHeadlessPrint(browserPath, htmlPath, opts.output, profileDir);

    const stat = await fs.stat(opts.output);
    if (stat.size === 0) {
      throw new Error("File PDF tạo ra có kích thước 0 byte.");
    }

    const shrunk = countShrunkPages(await fs.readFile(opts.output));
    if (shrunk > 0) {
      console.warn(
        `Cảnh báo: ${shrunk} trang bị Chrome thu nhỏ (bìa sẽ không phủ kín trang). ` +
          "Thường do một bảng hoặc khối code rộng hơn vùng in 168 mm.",
      );
    }

    console.log(`Đã xuất PDF: ${opts.output} (${(stat.size / 1024).toFixed(1)} KB)`);
    if (opts.keepHtml) {
      const keptHtml = opts.output.replace(/\.pdf$/i, ".html");
      await fs.copyFile(htmlPath, keptHtml);
      console.log(`Đã giữ lại file HTML trung gian: ${keptHtml}`);
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("Xuất PDF thất bại:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
