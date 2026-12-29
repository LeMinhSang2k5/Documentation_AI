export type JobStatus = "processing" | "done" | "failed";

/** Độ mịn của tài liệu đầu ra: `module` (1 Feature = 1 DocItem) hoặc `node` (1 node_id = 1 DocItem). */
export type DocGranularity = "module" | "node";

export interface CodeMapNode {
  node_id: string;
  name: string;
  file_path: string;
  start_line: number;
  end_line: number;
  calls: string[];
}

export interface DocSpecItem {
  key: string;
  value: string;
}

export interface DocItem {
  doc_id: string;
  title: string;
  path: string;
  specs?: DocSpecItem[];
  markdown: string;
  mermaid_diagram: string | null;
  source_node_ids: string[];
}

export interface JobError {
  code: string;
  message: string;
}

/** Các giai đoạn thực thi thực tế của một job phân tích đang chạy nền. */
export type JobProgressStage =
  | "queued"
  | "cloning"
  | "parsing"
  | "generating_docs"
  | "generating_overview"
  | "saving";

/** Tiến độ trực tiếp (đọc từ RAM, 0 query DB) trả về trong `GET /api/v1/docs/jobs/:job_id` khi `status === "processing"`. */
export interface JobProgress {
  /** Phần trăm tiến độ hoàn thành thực tế (0..99 khi đang chạy). */
  percent: number;
  /** Giai đoạn hiện tại trong pipeline. */
  stage: JobProgressStage;
  /** Mô tả ngắn gọn bằng tiếng Việt để hiển thị trực tiếp lên UI. */
  message: string;
  /** Số bước (lô / module) đã hoàn thành trong giai đoạn sinh tài liệu. */
  completed_steps: number;
  /** Tổng số bước (lô / module) cần xử lý (0 khi chưa tới giai đoạn sinh tài liệu). */
  total_steps: number;
  /** Thời gian đã chạy tính bằng giây (đồng hồ đếm tiến, chính xác 100%). */
  elapsed_seconds: number;
}

export interface AnalyzeRequest {
  repo_url: string;
  branch: string;
  commit_sha: string | null;
  changed_files: string[];
  /** Tùy chọn độ mịn tài liệu cho từng job (`module` | `node`); bỏ trống sẽ lấy mặc định từ biến môi trường DOC_GRANULARITY */
  granularity?: DocGranularity;
  /** Bỏ qua cache commit `done` và bỏ qua Auto-Incremental AST Hash để phân tích lại toàn bộ từ đầu (mặc định `false`) */
  force_refresh?: boolean;
}

export interface SampleOutputData {
  job_id?: string;
  status?: "done";
  commit_sha: string;
  code_map: CodeMapNode[];
  documents: DocItem[];
}

export interface LocalJobResult {
  job_id: string;
  status: "done";
  commit_sha: string;
  code_map: CodeMapNode[];
  documents: DocItem[];
}

export interface JobRecord {
  job_id: string;
  repo_url: string;
  branch: string;
  commit_sha: string | null;
  changed_files: string[];
  status: JobStatus;
  result_path: string | null;
  code_map: CodeMapNode[] | null;
  documents: DocItem[] | null;
  metadata: Record<string, unknown>;
  error: JobError | null;
  api_key_id?: string | null;
  owner_user_id?: string | null;
  created_at: string;
  updated_at: string;
}

// --- Portal & Multi-Tenant API Key Types ---

export type PortalUserRole = "admin" | "developer" | "viewer";

export type ApiKeyType = "service" | "sandbox" | "readonly";

export type ApiKeyScope = "docs:analyze" | "docs:read";

export interface PortalProfile {
  user_id: string;
  email: string;
  full_name: string;
  role: PortalUserRole;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ApiKeyRecord {
  id: string;
  owner_user_id: string;
  owner_email?: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  key_type: ApiKeyType;
  scopes: ApiKeyScope[];
  rate_limit_per_min: number;
  daily_job_quota: number;
  is_active: boolean;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export type PublicApiKeyRecord = Omit<ApiKeyRecord, "key_hash">;

export interface AuthenticatedApiKeyContext {
  source: "env" | "db";
  keyId: string | null;
  ownerUserId: string | null;
  name: string;
  keyType: ApiKeyType;
  scopes: ApiKeyScope[];
  rateLimitPerMin: number | null;
  dailyJobQuota: number | null;
}

export interface PortalAuditLog {
  id: number;
  actor_user_id: string | null;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface PortalUsageOverview {
  total_jobs: number;
  done_jobs: number;
  failed_jobs: number;
  processing_jobs: number;
  total_tokens: number;
  avg_hallucination_rate: number;
  avg_mermaid_valid_rate: number;
  active_api_keys: number;
  daily_jobs_today: number;
  daily_trend: Array<{
    date: string;
    total: number;
    done: number;
    failed: number;
    tokens: number;
  }>;
}

export type NewJobRecord = Omit<JobRecord, "created_at" | "updated_at">;

export type JobPatch = Partial<
  Pick<
    JobRecord,
    | "commit_sha"
    | "status"
    | "result_path"
    | "code_map"
    | "documents"
    | "metadata"
    | "error"
  >
>;

// --- Parser Types (Tree-sitter -> code_map contract) ---

export interface ParsedFunction {
  name: string;
  kind: "function" | "method" | "arrow_function";
  class_name?: string;
  start_line: number;
  end_line: number;
  params: string[];
  is_exported: boolean;
  raw_calls: string[];
  /** Độ phức tạp nhánh rẽ (McCabe Cyclomatic Complexity) tính trực tiếp từ AST Tree-sitter (mặc định = 1) */
  cyclomatic_complexity?: number;
}

export interface ParsedImport {
  source: string;
  imported_names: string[];
  /** Map local alias -> original exported name (e.g. `import { foo as bar }` -> `{ bar: "foo" }`) */
  aliases?: Record<string, string>;
  default_import?: string;
  namespace_import?: string;
}

export interface ParsedRouteMount {
  /** Tiền tố đường dẫn được gắn vào sub-router (ví dụ: "/api/projects", "/v1") */
  prefix: string;
  /** Tên định danh biến router hoặc hàm factory tạo router (ví dụ: "projectsRouter", "createDocsRouter") */
  target: string;
  /** Đường dẫn module trực tiếp nếu gắn inline bằng require("./routes/projects") */
  module_source?: string;
}

export interface ParsedFile {
  file_path: string;
  language?: string;
  has_syntax_error: boolean;
  imports: ParsedImport[];
  functions: ParsedFunction[];
  /** Danh sách các lệnh mount router theo prefix (vd: app.use("/api/projects", projectsRouter)) */
  route_mounts?: ParsedRouteMount[];
}

export interface DetectedProjectInfo {
  languages: Record<string, number>;
  primary_language: string | null;
  frameworks: string[];
  path_aliases: Record<string, string[]>;
}
