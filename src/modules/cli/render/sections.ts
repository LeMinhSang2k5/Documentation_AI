// Các phần của trang preview (hàm thuần: nhận dữ liệu, trả về HTML).
import { marked } from "marked";
import type { CodeMapNode, DocSpecItem, LocalJobResult } from "../../../types/index.js";
import type { JobMetrics } from "../types.js";
import { escape, num, pct } from "../utils.js";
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

/** Bảng đặc tả Key-Value (doc.specs) của từng tài liệu. */
export function renderSpecs(specs?: DocSpecItem[]): string {
  if (!specs || specs.length === 0) return "";
  const rows = specs
    .map((item) => {
      const valueHtml = marked.parseInline(item.value, { async: false });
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
    HTML.stat("Hallucination Rate", pct(m.hallucination_rate_percent), (m.hallucination_rate_percent ?? 0) > 0),
    HTML.stat("Sơ đồ trước sửa", pct(m.mermaid_valid_before_percent)),
    HTML.stat(
      "Sơ đồ sau sửa",
      pct(m.mermaid_valid_percent),
      m.mermaid_valid_percent !== undefined && m.mermaid_valid_percent < 100,
    ),
    HTML.stat("Token", num(m.total_tokens)),
    HTML.stat("Gọi AI", num(m.llm_calls_count)),
    HTML.stat("changed_files", num(m.changed_files_count)),
  ].join("");

  // LLM mock: gắn nhãn "mock" cạnh tiêu đề (tên LLM nằm ở sidebar)
  const badge = m.llm_provider === "mock" ? HTML.badge("mock", "LLM mock: số liệu giả lập, không phản ánh AI thật") : "";
  return HTML.stats("Thực nghiệm", items, "", badge);
}

/** Tiêu đề sidebar: tên dự án GitHub từ repo_url (metrics.json), không có thì dùng job_id. */
export function renderTitle(job: LocalJobResult, m: JobMetrics | null): string {
  const match = m?.repo_url?.match(/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i);
  if (!match || !m?.repo_url) return escape(job.job_id);
  return HTML.repo(escape(m.repo_url), escape(match[1]!), escape(match[2]!));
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

/** Bảng mã nguồn của một tài liệu. */
export function renderSources(ids: string[], nodes: Map<string, CodeMapNode>): string {
  if (ids.length === 0) return "";
  const rows = ids
    .map((id) => {
      const n = nodes.get(id);
      return n
        ? HTML.sourceRow(escape(n.name), escape(n.file_path), `${n.start_line}–${n.end_line}`)
        : HTML.sourceMissing(escape(id));
    })
    .join("");
  return HTML.sources(ids.length, rows);
}
