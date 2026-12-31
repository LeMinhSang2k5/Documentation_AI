import type { LocalJobResult } from "../../types/index.js";

/** Một tài liệu trong result.json. */
export type JobDocument = LocalJobResult["documents"][number];

/** Số liệu thực nghiệm pipeline ghi ra metrics.json (field nào thiếu thì trang hiện "—"). */
export interface JobMetrics {
  doc_granularity?: import("../../types/index.js").DocGranularity;
  fallback_docs_count?: number;
  dropped_mermaid_count?: number;
  reused_docs_count?: number;
  repo_url?: string;
  resolved_branch?: string;
  llm_provider?: string;
  llm_model?: string;
  total_tokens?: number;
  llm_calls_count?: number;
  hallucination_rate_percent?: number;
  mermaid_valid_before_percent?: number;
  mermaid_valid_percent?: number;
  changed_files_count?: number;
  primary_language?: string | null;
  languages?: Record<string, number>;
  frameworks?: string[];
}

/** Một job đã đọc xong: result.json + metrics.json (nếu có). */
export interface LoadedJob {
  file: string;
  job: LocalJobResult;
  metrics: JobMetrics | null;
}

/** Kết quả sinh preview của một job: thành công thì có `out`, lỗi thì có `error`. */
export type GenerateResult =
  | { ok: true; file: string; out: string }
  | { ok: false; file: string; error: string };

/** Nhóm của tài liệu khi xếp thứ tự, từ ngoài vào trong. */
export enum DocGroup {
  Overview = 1, // overview.md, README.md
  Folder = 2, //   tài liệu theo thư mục / file
  Feature = 3, //  tài liệu theo chức năng ("Feature: Auth")
}

/** Vị trí của tài liệu trong cây mã nguồn. */
export interface DocPlace {
  group: DocGroup;
  place: string[]; // vd ["src", "components"]
}

/** Nơi lấy job: tìm, xác định và đọc job. Hiện tại: thư mục data/jobs (JobReader). */
export interface JobSource {
  list(): Promise<string[]>;
  resolve(input: string): string;
  load(file: string): Promise<LoadedJob>;
}

/** Biến một job thành trang HTML. Hiện tại: PreviewRenderer. */
export interface PageRenderer {
  render(job: LocalJobResult, metrics: JobMetrics | null): Promise<string>;
}

/** Nơi ghi trang preview. Hiện tại: thư mục preview/ trên đĩa (PreviewWriter). */
export interface PreviewSink {
  outDir(file: string): string;
  write(dir: string, html: string): Promise<string>;
}
