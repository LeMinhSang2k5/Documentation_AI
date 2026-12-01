#!/usr/bin/env node
/**
 * Script xuất tài liệu Markdown (.md) sang PDF chuẩn form chung của dự án (A4, chuẩn QA_UAT_Specification.pdf).
 * Sử dụng `marked` có sẵn trong node_modules + trình duyệt headless (Edge/Chrome) trên máy.
 *
 * Cách dùng:
 *   node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input docs/High_Level_Design.md
 *   node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input docs/QA_UAT_Specification.md --output docs/QA_UAT_Specification.pdf --footer "Code Documentation Generator (Nhóm 2.1) — Tài liệu Đặc tả QA/UAT"
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_GUESS = path.resolve(SCRIPT_DIR, "..", "..", "..", "..");

function parseArgs(argv) {
  let input = "";
  let output = "";
  let title = "";
  let footer = "";
  let keepHtml = false;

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
  };
}

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  // Fallback sang dynamic import chuẩn của Node nếu cài global/parent
  const mod = await import("marked");
  return mod.marked;
}

function detectHeadlessBrowser() {
  const envBrowser = process.env.PDF_BROWSER_PATH;
  if (envBrowser && existsSync(envBrowser)) {
    return envBrowser;
  }

  if (process.platform === "win32") {
    const winCandidates = [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
    ];
    for (const p of winCandidates) {
      if (existsSync(p)) return p;
    }
  } else if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    for (const p of macCandidates) {
      if (existsSync(p)) return p;
    }
  } else {
    const linuxCandidates = [
      "/usr/bin/microsoft-edge",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ];
    for (const p of linuxCandidates) {
      if (existsSync(p)) return p;
    }
  }

  throw new Error(
    "Không tìm thấy trình duyệt Microsoft Edge hoặc Google Chrome. Hãy cài đặt hoặc đặt biến môi trường PDF_BROWSER_PATH."
  );
}

function extractFirstHeading(markdown, fallbackName) {
  const match = markdown.match(/^#\s+(.+)$/m);
  if (match && match[1]) {
    return match[1].replace(/[`*_]/g, "").trim();
  }
  return fallbackName;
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

function buildHtmlDocument({ title, footerText, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page {
      size: A4;
      margin: 13mm 14mm 12mm 14mm;
    }
    * {
      box-sizing: border-box;
    }
    body {
      font-family: "Segoe UI", "Roboto", "Arial", sans-serif;
      font-size: 9.5pt;
      line-height: 1.48;
      color: #1e293b;
      margin: 0;
      padding: 0;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    h1 {
      font-size: 18pt;
      color: #0f172a;
      border-bottom: 2.5px solid #2563eb;
      padding-bottom: 8px;
      margin: 0 0 12px 0;
      letter-spacing: -0.2px;
    }
    h2 {
      font-size: 13pt;
      color: #1d4ed8;
      border-bottom: 1px solid #cbd5e1;
      padding-bottom: 4px;
      margin-top: 20px;
      margin-bottom: 10px;
      page-break-after: avoid;
      break-after: avoid;
    }
    h3 {
      font-size: 10.5pt;
      color: #0f172a;
      margin-top: 14px;
      margin-bottom: 6px;
      page-break-after: avoid;
      break-after: avoid;
    }
    h4 {
      font-size: 9.8pt;
      color: #334155;
      margin-top: 10px;
      margin-bottom: 4px;
      page-break-after: avoid;
      break-after: avoid;
    }
    p {
      margin: 5px 0 8px 0;
    }
    a {
      color: #1d4ed8;
      text-decoration: none;
    }
    blockquote {
      margin: 8px 0 12px 0;
      padding: 8px 12px;
      background-color: #f1f5f9;
      border-left: 4px solid #2563eb;
      border-radius: 0 4px 4px 0;
      font-size: 9pt;
      color: #334155;
    }
    blockquote p {
      margin: 2px 0;
    }
    hr {
      border: none;
      border-top: 1px solid #e2e8f0;
      margin: 14px 0;
    }
    ul, ol {
      margin: 4px 0 8px 0;
      padding-left: 20px;
    }
    li {
      margin-bottom: 4px;
    }
    code {
      font-family: "Consolas", "Cascadia Code", monospace;
      font-size: 8.3pt;
      background-color: #f1f5f9;
      color: #0f172a;
      padding: 1px 4px;
      border-radius: 3px;
      word-break: break-word;
    }
    pre {
      background-color: #f8fafc;
      border: 1px solid #cbd5e1;
      border-left: 3px solid #2563eb;
      border-radius: 4px;
      padding: 8px 10px;
      margin: 6px 0 10px 0;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    pre code {
      background: transparent;
      padding: 0;
      font-size: 8.0pt;
      line-height: 1.4;
      color: #0f172a;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 6px 0 10px 0;
      font-size: 8.0pt;
      line-height: 1.35;
    }
    thead {
      display: table-header-group;
    }
    tr {
      page-break-inside: avoid;
      break-inside: avoid;
    }
    th {
      background-color: #1e3a8a;
      color: #ffffff;
      font-weight: 600;
      text-align: left;
      padding: 6px 6px;
      border: 1px solid #1e3a8a;
      vertical-align: middle;
    }
    th code {
      background-color: rgba(255, 255, 255, 0.18);
      color: #ffffff;
    }
    td {
      padding: 4.5px 6px;
      border: 1px solid #cbd5e1;
      vertical-align: top;
      word-wrap: break-word;
    }
    tbody tr:nth-child(even) {
      background-color: #f8fafc;
    }
    img {
      max-width: 100%;
      height: auto;
      display: block;
      margin: 8px auto;
    }
    .badge {
      display: inline-block;
      padding: 1.5px 6px;
      border-radius: 999px;
      font-weight: 600;
      font-size: 7.5pt;
      white-space: nowrap;
    }
    .badge-pass {
      background-color: #dcfce7;
      color: #166534;
      border: 1px solid #86efac;
    }
    .badge-pending {
      background-color: #fef3c7;
      color: #92400e;
      border: 1px solid #fcd34d;
    }
    .badge-p0 {
      background-color: #fee2e2;
      color: #991b1b;
      border: 1px solid #fca5a5;
    }
    .badge-p1 {
      background-color: #dbeafe;
      color: #1e40af;
      border: 1px solid #93c5fd;
    }
    .badge-p2 {
      background-color: #e2e8f0;
      color: #334155;
      border: 1px solid #cbd5e1;
    }
    .doc-footer {
      margin-top: 10px;
      padding-top: 6px;
      border-top: 1px solid #cbd5e1;
      font-size: 8pt;
      color: #64748b;
      text-align: center;
    }
  </style>
</head>
<body>
  ${bodyHtml}
  <div class="doc-footer">
    ${escapeHtml(footerText)}
  </div>
</body>
</html>`;
}

async function runHeadlessPrint(browserPath, htmlFile, pdfFile, userDataDir) {
  const htmlUrl = pathToFileURL(htmlFile).href;
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-crash-reporter",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${userDataDir}`,
    "--no-pdf-header-footer",
    `--print-to-pdf=${pdfFile}`,
    htmlUrl,
  ];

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
      if (code === 0 || (existsSync(pdfFile) && stderr.length >= 0)) {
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

  const fallbackTitle = path.basename(opts.input, path.extname(opts.input));
  const resolvedTitle = opts.title || extractFirstHeading(markdown, fallbackTitle);
  const resolvedFooter =
    opts.footer || `Code Documentation Generator (Nhóm 2.1) — ${resolvedTitle}`;

  const rawBodyHtml = await marked.parse(markdown, { gfm: true, breaks: false });
  const bodyHtml = enhanceBadges(rawBodyHtml);
  const fullHtml = buildHtmlDocument({
    title: resolvedTitle,
    footerText: resolvedFooter,
    bodyHtml,
  });

  const outputDir = path.dirname(opts.output);
  await fs.mkdir(outputDir, { recursive: true });
  const tempDir = await fs.mkdtemp(path.join(outputDir, ".doc-pdf-tmp-"));
  const htmlPath = opts.keepHtml
    ? opts.output.replace(/\.pdf$/i, ".html")
    : path.join(tempDir, "document.html");
  const profileDir = path.join(tempDir, "browser-profile");

  try {
    await fs.writeFile(htmlPath, fullHtml, "utf-8");
    await runHeadlessPrint(browserPath, htmlPath, opts.output, profileDir);

    const stat = await fs.stat(opts.output);
    if (stat.size === 0) {
      throw new Error("File PDF tạo ra có kích thước 0 byte.");
    }

    console.log(`Đã xuất PDF chuẩn dự án thành công: ${opts.output} (${(stat.size / 1024).toFixed(1)} KB)`);
    if (opts.keepHtml) {
      console.log(`Đã giữ lại file HTML trung gian: ${htmlPath}`);
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("Xuất PDF thất bại:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
