// Các phần của trang preview (hàm thuần: nhận dữ liệu, trả về HTML).
import { marked } from "marked";
import type { CodeMapNode, DocItem, DocSpecItem, LocalJobResult } from "../../../types/index.js";
import type { JobMetrics } from "../types.js";
import { escape, num, pct, sanitizeHtml } from "../utils.js";
import { HTML } from "./templates.js";

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".java": "java",
  ".cs": "csharp",
  ".go": "go",
  ".rs": "rust",
  ".php": "php",
  ".rb": "ruby",
  ".kt": "kotlin",
  ".cpp": "cpp",
  ".c": "c",
};

function inferLanguagesFromCodeMap(codeMap: CodeMapNode[]): Record<string, number> {
  const uniqueFiles = new Set(codeMap.map((n) => n.file_path));
  const counts: Record<string, number> = {};
  for (const fp of uniqueFiles) {
    const dot = fp.lastIndexOf(".");
    const ext = dot >= 0 ? fp.slice(dot).toLowerCase() : "";
    const lang = EXT_TO_LANG[ext];
    if (lang) {
      counts[lang] = (counts[lang] ?? 0) + 1;
    }
  }
  return counts;
}

/** Nhóm "Công nghệ": hiển thị ngôn ngữ chính, phân bố ngôn ngữ và frameworks (có suy luận dự phòng từ code_map cho job cũ). */
export function renderTechStack(m: JobMetrics | null, job: LocalJobResult): string {
  const languages =
    m?.languages && Object.keys(m.languages).length > 0
      ? m.languages
      : inferLanguagesFromCodeMap(job.code_map);
  const sortedLangs = Object.entries(languages).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const primaryLang = m?.primary_language ?? sortedLangs[0]?.[0] ?? null;
  const frameworks = m?.frameworks ?? [];

  if (!primaryLang && sortedLangs.length === 0 && frameworks.length === 0) {
    return "";
  }

  const tags: string[] = [];
  if (primaryLang) {
    tags.push(HTML.techTag(`Ngôn ngữ chính: ${escape(primaryLang)}`, "primary"));
  }
  for (const [lang, count] of sortedLangs) {
    tags.push(HTML.techTag(`${escape(lang)} (${num(count)})`, "lang"));
  }
  for (const fw of frameworks) {
    tags.push(HTML.techTag(escape(fw), "framework"));
  }

  return HTML.techRow("Công nghệ", tags.join(""));
}

/** Bảng đặc tả Key-Value (doc.specs) của từng tài liệu (có lọc Stored XSS SEC-02). */
export function renderSpecs(specs?: DocSpecItem[]): string {
  if (!specs || specs.length === 0) return "";
  const rows = specs
    .map((item) => {
      const valueHtml = sanitizeHtml(marked.parseInline(item.value, { async: false }));
      return HTML.specRow(escape(item.key), valueHtml);
    })
    .join("");
  return HTML.specs(rows);
}

/** Nhóm "Kết quả job": số liệu đọc được từ result.json (số sơ đồ vẽ được do trình duyệt đếm sau khi vẽ). */
export function renderJobStats(job: LocalJobResult, nodes: Map<string, CodeMapNode>): string {
  const diagramCount = job.documents.filter((d) => d.mermaid_diagram).length;
  const fileCount = new Set(job.code_map.map((n) => n.file_path)).size;
  const missing = job.documents.flatMap((d) => d.source_node_ids).filter((id) => !nodes.has(id)).length;

  const items = [
    HTML.stat("Tài liệu", num(job.documents.length)),
    HTML.stat("Sơ đồ vẽ được", `…/${diagramCount}`, false, "metric-diagrams"),
    HTML.stat("Hàm/lớp", num(job.code_map.length)),
    HTML.stat("File", num(fileCount)),
    HTML.stat("source_node_ids lỗi", num(missing), missing > 0),
  ].join("");
  return HTML.stats("Kết quả job", items);
}

/** Nhóm "Thực nghiệm": chỉ số từ metrics.json (3 chỉ số đề bài yêu cầu + thông tin LLM). */
export function renderExperiment(m: JobMetrics | null): string {
  if (!m) return HTML.stats("Thực nghiệm", "", "Chưa có số liệu. Chạy lại job để pipeline ghi metrics.json.");

  const items = [
    HTML.stat("Chế độ tài liệu", m.doc_granularity === "node" ? "Node" : m.doc_granularity === "module" ? "Module" : "—"),
    HTML.stat("Hallucination Rate", pct(m.hallucination_rate_percent), (m.hallucination_rate_percent ?? 0) > 0),
    HTML.stat("Sơ đồ trước sửa", pct(m.mermaid_valid_before_percent)),
    HTML.stat(
      "Sơ đồ sau sửa",
      pct(m.mermaid_valid_percent),
      m.mermaid_valid_percent !== undefined && m.mermaid_valid_percent < 100,
    ),
    HTML.stat("Tài liệu dự phòng", num(m.fallback_docs_count), (m.fallback_docs_count ?? 0) > 0),
    HTML.stat("Sơ đồ bị loại", num(m.dropped_mermaid_count), (m.dropped_mermaid_count ?? 0) > 0),
    ...(m.reused_docs_count != null ? [HTML.stat("Tài liệu tái sử dụng", num(m.reused_docs_count))] : []),
    HTML.stat("Token", num(m.total_tokens)),
    HTML.stat("Gọi AI", num(m.llm_calls_count)),
    HTML.stat("changed_files", num(m.changed_files_count)),
  ].join("");

  // LLM mock: gắn nhãn "mock" cạnh tiêu đề (tên LLM nằm ở sidebar)
  const badge = m.llm_provider === "mock" ? HTML.badge("mock", "LLM mock: số liệu giả lập, không phản ánh AI thật") : "";
  return HTML.stats("Thực nghiệm", items, "", badge);
}

/** Tiêu đề sidebar: tên dự án GitHub từ repo_url (chỉ chấp nhận https://github.com/... theo SEC-12). */
export function renderTitle(job: LocalJobResult, m: JobMetrics | null): string {
  const rawUrl = m?.repo_url?.trim();
  const match = rawUrl?.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!match || !rawUrl) return escape(job.job_id);
  return HTML.repo(escape(rawUrl), escape(match[1]!), escape(match[2]!));
}

/** Các dòng thông tin job ở sidebar: nhánh + commit, LLM, job_id (job_id chỉ hiện khi tiêu đề là tên dự án). */
export function renderMeta(job: LocalJobResult, m: JobMetrics | null, hasRepo: boolean): string {
  const lines: string[] = [];
  const branch = m?.resolved_branch ? `Nhánh <code>${escape(m.resolved_branch)}</code>` : "";
  const commit = job.commit_sha ? `commit <code>${escape(job.commit_sha.slice(0, 7))}</code>` : "";
  lines.push([branch, commit].filter(Boolean).join(", ").replace(/^c/, "C") || "Chưa có commit");
  if (m?.llm_provider) lines.push(`LLM ${escape([m.llm_provider, m.llm_model].filter(Boolean).join(" · "))}`);
  if (hasRepo) lines.push(`<span class="job-id">${escape(job.job_id)}</span>`);
  return lines.map(HTML.meta).join("");
}

/** Bảng mã nguồn của một tài liệu (kèm link nhảy sang tài liệu riêng của hàm nếu có). */
export function renderSources(
  ids: string[],
  nodes: Map<string, CodeMapNode>,
  nodeToDocId?: Map<string, string>,
  currentDocId?: string
): string {
  if (ids.length === 0) return "";
  const rows = ids
    .map((id) => {
      const n = nodes.get(id);
      if (!n) return HTML.sourceMissing(escape(id));
      const targetDocId = nodeToDocId?.get(id);
      const safeName = escape(n.name);
      const nameCell =
        targetDocId && targetDocId !== currentDocId
          ? `<a href="#${escape(targetDocId)}">${safeName}</a>`
          : safeName;
      return HTML.sourceRow(nameCell, escape(n.file_path), `${n.start_line}–${n.end_line}`);
    })
    .join("");
  return HTML.sources(ids.length, rows);
}

interface SidebarTreeDir {
  name: string;
  dirs: Map<string, SidebarTreeDir>;
  files: Array<{ doc: DocItem; displayName: string }>;
}

function countTreeDocs(dir: SidebarTreeDir): number {
  let total = dir.files.length;
  for (const child of dir.dirs.values()) {
    total += countTreeDocs(child);
  }
  return total;
}

function renderTreeDir(dir: SidebarTreeDir, depth: number): string {
  // Gộp gọn chuỗi thư mục chỉ có 1 thư mục con duy nhất (VD: src -> modules -> cli thành "src/modules/cli")
  let current = dir;
  let label = dir.name;
  while (current.files.length === 0 && current.dirs.size === 1) {
    const onlyChild = current.dirs.values().next().value!;
    label = `${label}/${onlyChild.name}`;
    current = onlyChild;
  }

  const childrenParts: string[] = [];
  for (const childDir of current.dirs.values()) {
    childrenParts.push(renderTreeDir(childDir, depth + 1));
  }
  for (const item of current.files) {
    const searchStr = `${item.displayName} ${item.doc.title} ${item.doc.path}`.toLowerCase();
    childrenParts.push(
      HTML.file(
        escape(item.doc.doc_id),
        escape(item.displayName),
        escape(item.doc.path),
        escape(searchStr)
      )
    );
  }

  // Mặc định mở sẵn cấp gốc khi repo nhỏ (<= 25 doc), gập gọn khi repo lớn (400+ doc) cho dễ demo
  const totalCount = countTreeDocs(current);
  const openByDefault = depth === 0 && totalCount <= 25;
  return HTML.folder(escape(label), totalCount, childrenParts.join(""), openByDefault);
}

/**
 * Xây cây thư mục gập/mở cho thanh sidebar từ danh sách `ordered` DocItem.
 * - Ghim các tài liệu gốc (`overview.md`, không có `/`) lên trên cùng.
 * - Tự rút gọn tiền tố chung `functions/` khi ở chế độ `node` để cây bắt đầu gọn ngay từ `src/...`.
 */
export function renderSidebarTree(ordered: DocItem[]): string {
  const rootFiles: DocItem[] = [];
  const nestedDocs: DocItem[] = [];

  for (const doc of ordered) {
    const cleanPath = doc.path.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanPath.includes("/")) {
      rootFiles.push(doc);
    } else {
      nestedDocs.push(doc);
    }
  }

  const stripFunctionsPrefix =
    nestedDocs.length > 0 && nestedDocs.every((d) => d.path.replace(/\\/g, "/").startsWith("functions/"));

  const rootDir: SidebarTreeDir = { name: "", dirs: new Map(), files: [] };

  for (const doc of nestedDocs) {
    let relPath = doc.path.replace(/\\/g, "/").replace(/^\/+/, "");
    if (stripFunctionsPrefix && relPath.startsWith("functions/")) {
      relPath = relPath.slice("functions/".length);
    }
    const parts = relPath.split("/").filter(Boolean);
    const fileName = parts.pop() || relPath;
    let cursor = rootDir;
    for (const seg of parts) {
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = { name: seg, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    cursor.files.push({ doc, displayName: fileName });
  }

  const htmlParts: string[] = [];
  for (const doc of rootFiles) {
    const displayName = doc.path.split("/").pop() || doc.path;
    const searchStr = `${displayName} ${doc.title} ${doc.path}`.toLowerCase();
    htmlParts.push(
      HTML.file(escape(doc.doc_id), escape(displayName), escape(doc.path), escape(searchStr))
    );
  }
  for (const childDir of rootDir.dirs.values()) {
    htmlParts.push(renderTreeDir(childDir, 0));
  }
  for (const item of rootDir.files) {
    const searchStr = `${item.displayName} ${item.doc.title} ${item.doc.path}`.toLowerCase();
    htmlParts.push(
      HTML.file(
        escape(item.doc.doc_id),
        escape(item.displayName),
        escape(item.doc.path),
        escape(searchStr)
      )
    );
  }

  return htmlParts.join("");
}

/**
 * Xây cụm điều hướng nhảy chéo giữa các hàm liên quan (`Gọi tới` / `Được gọi bởi`)
 * cho từng tài liệu dựa trên `code_map[].calls` và ánh xạ `node_id -> doc_id`.
 */
export function renderRelations(
  doc: DocItem,
  nodes: Map<string, CodeMapNode>,
  calledByMap: Map<string, string[]>,
  nodeToDocId: Map<string, string>
): string {
  if (doc.path === "overview.md" || doc.source_node_ids.length === 0) {
    return "";
  }

  const selfIds = new Set(doc.source_node_ids);
  const outgoingIds = new Set<string>();
  const incomingIds = new Set<string>();

  for (const id of doc.source_node_ids) {
    const node = nodes.get(id);
    if (!node) continue;
    for (const targetId of node.calls) {
      if (!selfIds.has(targetId) && nodes.has(targetId)) {
        outgoingIds.add(targetId);
      }
    }
    for (const callerId of calledByMap.get(id) ?? []) {
      if (!selfIds.has(callerId) && nodes.has(callerId)) {
        incomingIds.add(callerId);
      }
    }
  }

  if (outgoingIds.size === 0 && incomingIds.size === 0) {
    return "";
  }

  const renderChipList = (ids: Set<string>): string =>
    Array.from(ids)
      .slice(0, 20)
      .map((id) => {
        const n = nodes.get(id)!;
        const targetDocId = nodeToDocId.get(id);
        const hint = escape(`${n.file_path}:${n.start_line}`);
        const label = escape(n.name);
        return targetDocId && targetDocId !== doc.doc_id
          ? HTML.relationChipLink(escape(targetDocId), label, hint)
          : HTML.relationChipStatic(label, hint);
      })
      .join("");

  const groups: string[] = [];
  if (outgoingIds.size > 0) {
    groups.push(HTML.relationGroup(`Gọi tới (${outgoingIds.size}) →`, renderChipList(outgoingIds)));
  }
  if (incomingIds.size > 0) {
    groups.push(HTML.relationGroup(`← Được gọi bởi (${incomingIds.size})`, renderChipList(incomingIds)));
  }

  return HTML.relations(groups.join(""));
}
