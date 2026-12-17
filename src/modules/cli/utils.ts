// Hàm tiện ích nhỏ, thuần (không đọc / ghi file, không giữ trạng thái).
import { deflateSync } from "node:zlib";

/** Đổi ký tự đặc biệt để chữ không bị hiểu nhầm thành thẻ HTML. */
export function escape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Làm sạch HTML sinh ra từ `marked.parse` / `marked.parseInline` (SEC-02):
 * - Gỡ bỏ thẻ thực thi nguy hiểm (`script`, `iframe`, `object`, `embed`, `style`, `form`, `meta`, `link`).
 * - Gỡ bỏ thuộc tính sự kiện inline (`onload=`, `onerror=`, `onclick=...`).
 * - Vô hiệu hóa giao thức `javascript:`, `vbscript:`, `data:text/html` trong `href`/`src`.
 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/<\s*(script|iframe|object|embed|style|form|meta|link)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*(script|iframe|object|embed|style|form|meta|link)\b[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(
      /(\s(?:href|src)\s*=\s*)(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi,
      '$1"#blocked"'
    );
}

/** Số kiểu Việt Nam (67.403), thiếu thì "—". */
export const num = (v?: number): string => (v === undefined ? "—" : v.toLocaleString("vi-VN"));

/** Phần trăm, thiếu thì "—". */
export const pct = (v?: number): string => (v === undefined ? "—" : `${v}%`);

/**
 * Link mở sơ đồ trên mermaid.live (định dạng "pako" của link chia sẻ mermaid.live:
 * JSON trạng thái -> nén zlib -> base64url). Mã sơ đồ nằm sau dấu #, mở trang mới thấy ngay sơ đồ để sửa.
 */
export function mermaidLiveUrl(code: string): string {
  const state = { code, mermaid: JSON.stringify({ theme: "dark" }), autoSync: true, updateDiagram: true };
  const data = deflateSync(Buffer.from(JSON.stringify(state), "utf8"), { level: 9 }).toString("base64url");
  return `https://mermaid.live/edit#pako:${data}`;
}

/** Slug giống slugifyId của pipeline (src/api/jobQueue.ts): "src/components" -> "src_components". */
export function slug(text: string): string {
  return text
    .replace(/\.[^.]+$/, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}
