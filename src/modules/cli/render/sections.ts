// Các phần của trang preview (hàm thuần: nhận dữ liệu, trả về HTML).
import type { CodeMapNode, LocalJobResult } from "../../../types/index.js";
import type { JobMetrics } from "../types.js";
import { escape, num, pct } from "../utils.js";
import { HTML } from "./templates.js";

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
