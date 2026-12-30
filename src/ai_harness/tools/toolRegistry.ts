import type { FunctionDeclaration } from "@google/genai";
import type { ToolExecutionContext } from "../harnessTypes.js";
import { kiem_tra_cu_phap_so_do_chuan } from "./checkMermaid.js";
import { doc_ma_nguon_ham, doc_nhieu_ma_nguon_ham } from "./readSource.js";
import { xem_ham_lien_quan } from "./relatedFunctions.js";

export const HARNESS_TOOL_SCHEMAS = [
  {
    name: "doc_ma_nguon_ham",
    description:
      "Đọc nội dung mã nguồn thực tế (từ start_line đến end_line) của một hoặc nhiều hàm/lớp trong dự án dựa theo node_id trong code_map. Ưu tiên truyền mảng node_ids để đọc gộp các hàm nghiệp vụ chính trong 1 lượt duy nhất (tránh gọi lẻ nhiều lượt); vẫn hỗ trợ node_id đơn lẻ.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        node_id: {
          type: "string",
          description: "Mã node_id đơn lẻ của một hàm/lớp trong code_map",
        },
        node_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Danh sách các node_id cần đọc gộp trong cùng 1 lượt (ưu tiên dùng khi cần đọc từ 2 hàm trở lên, tối đa 25 hàm/lượt)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xem_ham_lien_quan",
    description:
      "Tra cứu danh sách các hàm mà node_id đang gọi tới (callsTo) và các hàm từ nơi khác gọi tới nó (calledBy) dựa trên code_map toàn dự án.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        node_id: {
          type: "string",
          description: "Mã node_id chính xác của hàm/lớp cần tra cứu liên kết gọi hàm",
        },
      },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "kiem_tra_cu_phap_so_do",
    description:
      "Kiểm tra mã sơ đồ Mermaid xem có hợp lệ cú pháp không trước khi chốt kết quả. Nếu trả về valid=false, hãy đọc mảng errors để sửa ngay.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        mermaid_code: {
          type: "string",
          description:
            "Chuỗi mã sơ đồ Mermaid thuần túy (bắt đầu bằng sequenceDiagram hoặc flowchart TD/LR, không bọc ```mermaid)",
        },
      },
      required: ["mermaid_code"],
      additionalProperties: false,
    },
  },
] as const;

export const HARNESS_GEMINI_TOOL_DECLARATIONS: FunctionDeclaration[] = HARNESS_TOOL_SCHEMAS.map(
  (tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parametersJsonSchema,
  })
);

export const HARNESS_OPENAI_TOOLS = HARNESS_TOOL_SCHEMAS.map((tool) => ({
  type: "function" as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.parametersJsonSchema,
  },
}));

/** Lọc danh sách FunctionDeclaration cho Gemini theo `allowedTools` (mặc định trả toàn bộ 3 tool). */
export function getHarnessGeminiTools(allowedTools?: readonly string[]): FunctionDeclaration[] {
  if (!allowedTools || allowedTools.length === 0) {
    return HARNESS_GEMINI_TOOL_DECLARATIONS;
  }
  const allowSet = new Set(allowedTools);
  return HARNESS_GEMINI_TOOL_DECLARATIONS.filter((decl) => decl.name && allowSet.has(decl.name));
}

/** Lọc danh sách tool OpenAI-compatible theo `allowedTools` (mặc định trả toàn bộ 3 tool). */
export function getHarnessOpenAITools(allowedTools?: readonly string[]) {
  if (!allowedTools || allowedTools.length === 0) {
    return HARNESS_OPENAI_TOOLS;
  }
  const allowSet = new Set(allowedTools);
  return HARNESS_OPENAI_TOOLS.filter((tool) => allowSet.has(tool.function.name));
}

export async function executeHarnessTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<Record<string, unknown>> {
  if (ctx.allowedTools && ctx.allowedTools.length > 0 && !ctx.allowedTools.includes(toolName)) {
    return {
      error: `Công cụ "${toolName}" không được bật trong chế độ hiện tại. Chỉ được phép gọi: ${ctx.allowedTools.join(", ")}.`,
    };
  }

  switch (toolName) {
    case "doc_ma_nguon_ham": {
      const maxNodesLimit =
        ctx.maxExternalNodesPerCall !== undefined &&
        Number.isInteger(ctx.maxExternalNodesPerCall) &&
        ctx.maxExternalNodesPerCall > 0
          ? Math.min(25, ctx.maxExternalNodesPerCall)
          : 25;

      // Hỗ trợ đọc gộp nhiều node_id trong 1 lượt gọi để tiết kiệm token multi-turn
      if (Array.isArray(args.node_ids) && args.node_ids.length > 0) {
        const rawIds = Array.from(
          new Set(
            args.node_ids
              .filter((item): item is string => typeof item === "string")
              .map((item) => item.trim())
              .filter((item) => item.length > 0)
          )
        );
        if (rawIds.length === 0) {
          return { found: false, error: "Mảng node_ids không chứa chuỗi hợp lệ." };
        }

        // Internal-Node Tool Guard: chặn gửi lặp mã nguồn các node đã được bơm sẵn trong prompt
        const prepackedSkipped = ctx.prepackedNodeIds
          ? rawIds.filter((id) => ctx.prepackedNodeIds!.has(id))
          : [];
        const externalCandidates = ctx.prepackedNodeIds
          ? rawIds.filter((id) => !ctx.prepackedNodeIds!.has(id))
          : rawIds;

        if (externalCandidates.length === 0 && prepackedSkipped.length > 0) {
          return {
            found: true,
            found_count: 0,
            prepacked_skipped: prepackedSkipped,
            content: `Mã nguồn của ${prepackedSkipped.join(", ")} đã có sẵn trong mục MÃ NGUỒN NỘI BỘ ở trên; không cần đọc lại. Hãy xuất JSON tài liệu ngay.`,
          };
        }

        const effectiveIds = externalCandidates.slice(0, maxNodesLimit);
        const cappedCount = Math.max(0, externalCandidates.length - effectiveIds.length);

        if (!ctx.repoDir) {
          const blocks: string[] = [];
          const missingIds: string[] = [];
          let foundCount = 0;
          for (const id of effectiveIds) {
            const node = ctx.codeMap.find((item) => item.node_id === id);
            if (node) {
              foundCount++;
              blocks.push(
                `// Symbol: ${node.name} (${node.file_path}:${node.start_line}-${node.end_line})\n// Calls: ${node.calls.join(", ") || "none"}`
              );
            } else {
              missingIds.push(id);
            }
          }
          const guardNote =
            prepackedSkipped.length > 0
              ? `\n// [Tool Guard] Đã bỏ qua node nội bộ đã có sẵn: ${prepackedSkipped.join(", ")}`
              : "";
          const capNote =
            cappedCount > 0
              ? `\n// [Tool Guard] Đã giới hạn tối đa ${maxNodesLimit} hàm ngoài/lượt (bỏ qua ${cappedCount} hàm dư).`
              : "";
          return {
            found: foundCount > 0,
            found_count: foundCount,
            missing_node_ids: missingIds,
            ...(prepackedSkipped.length > 0 ? { prepacked_skipped: prepackedSkipped } : {}),
            ...(cappedCount > 0 ? { capped_count: cappedCount } : {}),
            content:
              blocks.length > 0
                ? `${blocks.join("\n\n---\n\n")}${guardNote}${capNote}`
                : "Không tìm thấy node_id nào trong code_map.",
          };
        }
        const readRes = await doc_nhieu_ma_nguon_ham(effectiveIds, ctx.codeMap, ctx.repoDir);
        const notes: string[] = [];
        if (prepackedSkipped.length > 0) {
          notes.push(`// [Tool Guard] Đã bỏ qua node nội bộ đã có sẵn: ${prepackedSkipped.join(", ")}`);
        }
        if (cappedCount > 0) {
          notes.push(`// [Tool Guard] Đã giới hạn tối đa ${maxNodesLimit} hàm ngoài/lượt (bỏ qua ${cappedCount} hàm dư).`);
        }
        return {
          ...readRes,
          ...(prepackedSkipped.length > 0 ? { prepacked_skipped: prepackedSkipped } : {}),
          ...(cappedCount > 0 ? { capped_count: cappedCount } : {}),
          ...(notes.length > 0
            ? { content: `${readRes.content}\n${notes.join("\n")}` }
            : {}),
        };
      }

      const nodeId = typeof args.node_id === "string" ? args.node_id.trim() : "";
      if (!nodeId) {
        return { found: false, error: "Thiếu tham số node_id hoặc node_ids." };
      }
      if (ctx.prepackedNodeIds?.has(nodeId)) {
        return {
          found: true,
          prepacked_skipped: [nodeId],
          content: `Mã nguồn của ${nodeId} đã có sẵn trong mục MÃ NGUỒN NỘI BỘ ở trên; không cần đọc lại. Hãy xuất JSON tài liệu ngay.`,
        };
      }
      if (!ctx.repoDir) {
        const node = ctx.codeMap.find((item) => item.node_id === nodeId);
        return node
          ? {
              found: true,
              content: `// Symbol: ${node.name} (${node.file_path}:${node.start_line}-${node.end_line})\n// Calls: ${node.calls.join(", ") || "none"}`,
            }
          : { found: false, content: `Không tìm thấy node_id "${nodeId}" trong code_map.` };
      }
      return doc_ma_nguon_ham(nodeId, ctx.codeMap, ctx.repoDir);
    }

    case "xem_ham_lien_quan": {
      const nodeId = typeof args.node_id === "string" ? args.node_id.trim() : "";
      if (!nodeId) {
        return { found: false, error: "Thiếu tham số node_id kiểu chuỗi." };
      }
      const res = xem_ham_lien_quan(nodeId, ctx.codeMap);
      return {
        found: res.found,
        node: res.node ?? null,
        callsTo: res.callsTo,
        calledBy: res.calledBy,
      };
    }

    case "kiem_tra_cu_phap_so_do": {
      const mermaidCode = typeof args.mermaid_code === "string" ? args.mermaid_code : "";
      const check = await kiem_tra_cu_phap_so_do_chuan(mermaidCode);
      return {
        valid: check.valid,
        diagramType: check.diagramType ?? null,
        errors: check.errors,
      };
    }

    default:
      return {
        error: `Công cụ không tồn tại: "${toolName}". Chỉ hỗ trợ doc_ma_nguon_ham, xem_ham_lien_quan, kiem_tra_cu_phap_so_do.`,
      };
  }
}
