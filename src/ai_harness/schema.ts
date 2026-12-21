import { z } from "zod";

export const DocSpecItemSchema = z.object({
  key: z.string().min(1, "specs[].key không được để trống"),
  value: z.string().min(1, "specs[].value không được để trống"),
});

/**
 * Schema ép khuôn đầu ra của AI (Mục 3.2 tài liệu PDF + nâng cấp đặc tả chi tiết dạng list [<key, value>]):
 * Bắt buộc trả về JSON gồm title, specs ([{ key, value }]), markdown, mermaid_diagram, source_node_ids.
 */
export const AIDocumentOutputSchema = z.object({
  title: z.string().min(1, "title không được để trống"),
  specs: z
    .array(DocSpecItemSchema)
    .min(1, "specs phải chứa ít nhất 1 cặp { key, value } mô tả chi tiết")
    .optional()
    .default([]),
  markdown: z.string().min(1, "markdown không được để trống"),
  mermaid_diagram: z.string().nullable(),
  source_node_ids: z.array(z.string()),
});

export type AIDocumentOutput = z.infer<typeof AIDocumentOutputSchema>;

/** JSON Schema chuẩn truyền vào Gemini / OpenAI Structured Outputs */
export const AI_DOCUMENT_JSON_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "Tiêu đề ngắn gọn, rõ ràng của trang tài liệu kỹ thuật",
    },
    specs: {
      type: "array",
      description:
        "Danh sách đặc tả kỹ thuật chi tiết dạng cặp { key, value } (ví dụ: muc_dich, dau_vao_dau_ra, chi_tiet_ham, luong_xu_ly_chinh, phu_thuoc_ngoai, xu_ly_loi)",
      items: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description:
              "Tên thuộc tính đặc tả (VD: 'Mục đích nghiệp vụ', 'Đầu vào & Đầu ra', 'Chi tiết các hàm', 'Luồng xử lý chính', 'Phụ thuộc & Tác dụng phụ', 'Kiểm tra hợp lệ & Xử lý lỗi')",
          },
          value: {
            type: "string",
            description:
              "Nội dung phân tích chi tiết, cụ thể bám sát mã nguồn thật (chỉ bọc backtick tên hàm có trong code_map)",
          },
        },
        required: ["key", "value"],
        additionalProperties: false,
      },
    },
    markdown: {
      type: "string",
      description:
        "Nội dung tài liệu kỹ thuật đầy đủ định dạng Markdown bám sát code thật (tách riêng khỏi sơ đồ Mermaid)",
    },
    mermaid_diagram: {
      type: "string",
      nullable: true,
      description:
        "Mã sơ đồ Mermaid thuần túy (bắt đầu bằng sequenceDiagram hoặc flowchart TD/LR, không bọc trong ```mermaid)",
    },
    source_node_ids: {
      type: "array",
      items: { type: "string" },
      description: "Danh sách các node_id có thật từ code_map mà tài liệu này mô tả",
    },
  },
  required: ["title", "specs", "markdown", "mermaid_diagram", "source_node_ids"],
  additionalProperties: false,
} as const;

export const CodeMapNodeSchema = z.object({
  node_id: z.string().min(1),
  name: z.string().min(1),
  file_path: z.string().min(1),
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
  calls: z.array(z.string()),
});

export const DocItemSchema = z.object({
  doc_id: z.string().min(1),
  title: z.string().min(1),
  path: z.string().min(1),
  specs: z.array(DocSpecItemSchema).optional(),
  markdown: z.string().min(1),
  mermaid_diagram: z.string().nullable(),
  source_node_ids: z.array(z.string()),
});

export const LocalJobResultSchema = z.object({
  job_id: z.string().min(1),
  status: z.literal("done"),
  commit_sha: z.string().min(1),
  code_map: z.array(CodeMapNodeSchema),
  documents: z.array(DocItemSchema),
}).superRefine(({ code_map, documents }, ctx) => {
  // calls có thể trỏ ra ngoài changed_files, còn nguồn của tài liệu phải có trong kết quả.
  const nodeIds = new Set<string>();
  const docIds = new Set<string>();
  const paths = new Set<string>();
  for (const [i, node] of code_map.entries()) {
    if (nodeIds.has(node.node_id)) {
      ctx.addIssue({ code: "custom", path: ["code_map", i, "node_id"], message: "Trùng node_id" });
    }
    nodeIds.add(node.node_id);
  }
  for (const [i, doc] of documents.entries()) {
    if (docIds.has(doc.doc_id)) {
      ctx.addIssue({ code: "custom", path: ["documents", i, "doc_id"], message: "Trùng doc_id" });
    }
    if (paths.has(doc.path)) {
      ctx.addIssue({ code: "custom", path: ["documents", i, "path"], message: "Trùng đường dẫn" });
    }
    docIds.add(doc.doc_id);
    paths.add(doc.path);
    for (const [j, id] of doc.source_node_ids.entries()) {
      if (!nodeIds.has(id)) {
        ctx.addIssue({
          code: "custom", path: ["documents", i, "source_node_ids", j],
          message: "ID không có trong code_map",
        });
      }
    }
  }
});

export function validateFinalJobOutput(result: unknown): void {
  const parsed = LocalJobResultSchema.safeParse(result);
  if (!parsed.success) {
    // Không đưa dữ liệu thô từ LLM vào thông báo lỗi lưu trong job.
    const issue = parsed.error.issues[0]!;
    throw new Error(`INVALID_JOB_OUTPUT: ${issue.path.join(".")} (${issue.message})`);
  }
}

/**
 * Schema đầu ra cho từng `node_id` trong chế độ sinh tài liệu chi tiết theo từng hàm (`DOC_GRANULARITY=node`).
 * Mỗi phần tử ánh xạ 1-1 với một `node_id` trong lô, kèm `summary` 1–2 câu để bơm ngữ cảnh cho các lô phụ thuộc phía sau.
 */
export const AINodeDocItemSchema = z.object({
  node_id: z.string().min(1, "node_id không được để trống"),
  title: z.string().min(1, "title không được để trống"),
  summary: z.string().min(1, "summary không được để trống"),
  specs: z.array(DocSpecItemSchema).optional().default([]),
  markdown: z.string().min(1, "markdown không được để trống"),
  mermaid_diagram: z.string().nullable(),
});

export const AINodeBatchOutputSchema = z.object({
  items: z.array(AINodeDocItemSchema).min(1, "items phải chứa ít nhất 1 tài liệu hàm"),
});

export type AINodeDocItemOutput = z.infer<typeof AINodeDocItemSchema>;
export type AINodeBatchOutput = z.infer<typeof AINodeBatchOutputSchema>;

/** JSON Schema chuẩn ép LLM trả mảng tài liệu 1-1 theo từng `node_id` trong cùng 1 lượt gọi */
export const AI_NODE_BATCH_JSON_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      description: "Danh sách tài liệu chi tiết ánh xạ 1-1 với từng node_id được giao trong lô",
      items: {
        type: "object",
        properties: {
          node_id: {
            type: "string",
            description: "Mã node_id chính xác từ code_map của hàm đang mô tả",
          },
          title: {
            type: "string",
            description: "Tiêu đề ngắn gọn, rõ vai trò nghiệp vụ của hàm",
          },
          summary: {
            type: "string",
            description: "Tóm tắt súc tích 1–2 câu về chức năng & giá trị trả về (dùng làm ngữ cảnh cho hàm gọi tới nó)",
          },
          specs: {
            type: "array",
            description: "Danh sách cặp đặc tả kỹ thuật { key, value } bám sát mã nguồn thật của hàm",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                value: { type: "string" },
              },
              required: ["key", "value"],
              additionalProperties: false,
            },
          },
          markdown: {
            type: "string",
            description: "Nội dung tài liệu Markdown chi tiết cho riêng hàm này (không bọc khối ```mermaid)",
          },
          mermaid_diagram: {
            type: "string",
            nullable: true,
            description:
              "Mã Mermaid thuần túy (chỉ vẽ khi hàm phức tạp có nhiều nhánh/gọi nhiều hàm; hàm đơn giản bắt buộc trả null)",
          },
        },
        required: ["node_id", "title", "summary", "specs", "markdown", "mermaid_diagram"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;
