import { z } from "zod";
import { parseSafeGithubRepoUrl } from "../utils/gitClient.js";

/**
 * Kiểm tra một phần tử đường dẫn file trong `changed_files` có an toàn hay không (chống Path Traversal):
 * - Cấm chuỗi rỗng hoặc bắt đầu bằng `/` hoặc `\` (đường dẫn tuyệt đối).
 * - Cấm dấu gạch chéo ngược `\` và ký tự null `\0`.
 * - Mọi phân đoạn sau khi tách theo `/` không được rỗng (`//`), `.` hoặc `..`.
 */
function isSafeRelativeFilePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith("/") || filePath.startsWith("\\")) {
    return false;
  }
  if (filePath.includes("\\") || filePath.includes("\0")) {
    return false;
  }
  const segments = filePath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/**
 * Schema Zod xác thực và chuẩn hóa request body cho `POST /api/v1/docs/analyze`.
 * Chặn triệt để SSRF (chỉ chấp nhận HTTPS GitHub), injection tham số Git và Path Traversal.
 */
export const analyzeRequestSchema = z.object({
  // Bắt buộc là chuỗi URL GitHub HTTPS hợp lệ dạng https://github.com/<owner>/<repo>
  repo_url: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? "repo_url is required"
          : "repo_url must be a string",
    })
    .trim()
    .min(1, "repo_url cannot be empty")
    .refine((val) => parseSafeGithubRepoUrl(val) !== null, {
      message: "repo_url must be a valid HTTPS GitHub repository URL (https://github.com/<owner>/<repo>)",
    }),

  // Tên nhánh Git tùy chọn (mặc định "main"); chặn ".." và ký tự "-" ở đầu để chống tiêm cờ lệnh git
  branch: z
    .string({ error: "branch must be a string" })
    .trim()
    .min(1, "branch cannot be empty")
    .max(200, "branch name is too long")
    .refine((val) => !val.includes("..") && !val.startsWith("-"), {
      message: "branch contains invalid characters",
    })
    .optional()
    .default("main"),

  // Mã commit SHA tùy chọn (6-64 ký tự hex; đầy đủ là 40 với repo SHA-1, 64 với repo SHA-256); tự chuẩn hóa chuỗi rỗng "" thành null
  commit_sha: z.preprocess(
    (val) => (val === "" ? null : val),
    z
      .union([
        z
          .string()
          .trim()
          .regex(/^[0-9a-fA-F]{6,64}$/, "commit_sha must be a 6-64 character hex SHA"),
        z.null(),
      ])
      .optional()
      .default(null)
  ),

  // Danh sách đường dẫn tương đối các file cần phân tích (mặc định [] = quét toàn bộ repo)
  changed_files: z
    .array(
      z
        .string({ error: "changed_files items must be strings" })
        .trim()
        .refine(isSafeRelativeFilePath, {
          message: "Each changed_files item must be a relative path using '/' without leading '/' or '..'",
        })
    )
    .optional()
    .default([]),

  // Độ mịn tài liệu tùy chọn cho từng request ("module" hoặc "node"); bỏ trống dùng mặc định DOC_GRANULARITY trên server
  granularity: z
    .enum(["module", "node"], {
      error: "granularity must be either 'module' or 'node'",
    })
    .optional(),

  // Bỏ qua cache job `done` và AST hash reuse để ép quét sạch toàn bộ từ đầu (mặc định false)
  force_refresh: z
    .boolean({
      error: "force_refresh must be a boolean",
    })
    .optional(),
});

/** Kiểu TypeScript suy diễn tự động từ `analyzeRequestSchema` sau khi đã validate & gán mặc định. */
export type ValidatedAnalyzeRequest = z.infer<typeof analyzeRequestSchema>;
