import fs from "node:fs/promises";
import path from "node:path";
import type { CodeMapNode } from "../../types/index.js";
import { wrapUntrustedSourceCode } from "../promptGuard.js";

const MAX_SNIPPET_LINES = 200;
const HEAD_KEEP_LINES = 140;
const TAIL_KEEP_LINES = 60;
const MAX_SNIPPET_CHARS = 12_000;

/**
 * Rút gọn an toàn các hàm/file mã nguồn quá dài (>200 dòng hoặc >12.000 ký tự)
 * bằng cách giữ lại phần đầu + phần cuối và chèn ghi chú số dòng đã ẩn để tránh tràn ngữ cảnh LLM.
 */
function truncateLongFunctionSnippet(sliceLines: string[]): string {
  let workingLines = sliceLines;
  if (workingLines.length > MAX_SNIPPET_LINES) {
    const omittedCount = workingLines.length - HEAD_KEEP_LINES - TAIL_KEEP_LINES;
    workingLines = [
      ...workingLines.slice(0, HEAD_KEEP_LINES),
      `// ... [đã rút gọn ${omittedCount} dòng ở giữa để tối ưu ngữ cảnh] ...`,
      ...workingLines.slice(-TAIL_KEEP_LINES),
    ];
  }

  const joined = workingLines.join("\n");
  if (joined.length <= MAX_SNIPPET_CHARS) {
    return joined;
  }

  const headChars = Math.floor(MAX_SNIPPET_CHARS * 0.7);
  const tailChars = Math.floor(MAX_SNIPPET_CHARS * 0.25);
  const omittedChars = joined.length - headChars - tailChars;
  return [
    joined.slice(0, headChars),
    `// ... [đã rút gọn ${omittedChars} ký tự ở giữa để tối ưu ngữ cảnh] ...`,
    joined.slice(-tailChars),
  ].join("\n");
}

/**
 * Công cụ Tool Calling #1: doc_ma_nguon_ham(node_id)
 * Đọc chính xác nội dung mã nguồn của một hàm dựa trên tọa độ dòng trong code_map.
 */
export async function doc_ma_nguon_ham(
  nodeId: string,
  codeMap: CodeMapNode[],
  repoDir: string
): Promise<{ found: boolean; content: string }> {
  const node = codeMap.find((item) => item.node_id === nodeId);
  if (!node) {
    return {
      found: false,
      content: `Không tìm thấy node_id "${nodeId}" trong code_map.`,
    };
  }

  try {
    const resolvedRepoRoot = path.resolve(repoDir);
    const absPath = path.resolve(resolvedRepoRoot, node.file_path);
    const relToRoot = path.relative(resolvedRepoRoot, absPath).replace(/\\/g, "/");
    if (relToRoot === ".." || relToRoot.startsWith("../") || path.isAbsolute(relToRoot)) {
      return {
        found: false,
        content: `Từ chối đọc file ngoài thư mục dự án (Path Traversal): "${node.file_path}".`,
      };
    }
    const raw = await fs.readFile(absPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    const startIdx = Math.max(0, node.start_line - 1);
    const endIdx = Math.min(lines.length, node.end_line);
    const snippet = truncateLongFunctionSnippet(lines.slice(startIdx, endIdx));
    const guarded = wrapUntrustedSourceCode(snippet, {
      filePath: node.file_path,
      startLine: node.start_line,
      endLine: node.end_line,
      symbolName: node.name,
    });

    return {
      found: true,
      content: [
        `// File: ${node.file_path} (dòng ${node.start_line}-${node.end_line})`,
        `// Symbol: ${node.name} (${node.node_id})`,
        guarded.sanitizedContent,
      ].join("\n"),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { found: false, content: `Lỗi đọc mã nguồn cho "${nodeId}": ${msg}` };
  }
}

const MAX_BATCH_NODES = 25;

/**
 * Đọc gộp mã nguồn thực tế của nhiều hàm trong 1 lượt gọi tool duy nhất,
 * giúp giảm mạnh số vòng hội thoại (multi-turn) và tiết kiệm token LLM.
 */
export async function doc_nhieu_ma_nguon_ham(
  nodeIds: string[],
  codeMap: CodeMapNode[],
  repoDir: string
): Promise<{
  found: boolean;
  found_count: number;
  missing_node_ids: string[];
  content: string;
}> {
  const uniqueIds = Array.from(
    new Set(nodeIds.map((id) => id.trim()).filter((id) => id.length > 0))
  ).slice(0, MAX_BATCH_NODES);

  if (uniqueIds.length === 0) {
    return {
      found: false,
      found_count: 0,
      missing_node_ids: [],
      content: "Danh sách node_ids rỗng.",
    };
  }

  const resolvedRepoRoot = path.resolve(repoDir);
  const fileLinesCache = new Map<string, string[] | null>();
  const blocks: string[] = [];
  const missingIds: string[] = [];
  let foundCount = 0;

  for (const nodeId of uniqueIds) {
    const node = codeMap.find((item) => item.node_id === nodeId);
    if (!node) {
      missingIds.push(nodeId);
      continue;
    }

    const absPath = path.resolve(resolvedRepoRoot, node.file_path);
    const relToRoot = path.relative(resolvedRepoRoot, absPath).replace(/\\/g, "/");
    if (relToRoot === ".." || relToRoot.startsWith("../") || path.isAbsolute(relToRoot)) {
      missingIds.push(nodeId);
      blocks.push(
        `// [TỪ CHỐI] Path Traversal cho "${nodeId}": "${node.file_path}".`
      );
      continue;
    }

    let lines = fileLinesCache.get(absPath);
    if (lines === undefined) {
      try {
        const raw = await fs.readFile(absPath, "utf-8");
        lines = raw.split(/\r?\n/);
      } catch {
        lines = null;
      }
      fileLinesCache.set(absPath, lines);
    }

    if (!lines) {
      missingIds.push(nodeId);
      blocks.push(`// [LỖI] Không đọc được file "${node.file_path}" cho "${nodeId}".`);
      continue;
    }

    const startIdx = Math.max(0, node.start_line - 1);
    const endIdx = Math.min(lines.length, node.end_line);
    const snippet = truncateLongFunctionSnippet(lines.slice(startIdx, endIdx));
    const guarded = wrapUntrustedSourceCode(snippet, {
      filePath: node.file_path,
      startLine: node.start_line,
      endLine: node.end_line,
      symbolName: node.name,
    });
    foundCount++;
    blocks.push(
      [
        `// File: ${node.file_path} (dòng ${node.start_line}-${node.end_line})`,
        `// Symbol: ${node.name} (${node.node_id})`,
        guarded.sanitizedContent,
      ].join("\n")
    );
  }

  return {
    found: foundCount > 0,
    found_count: foundCount,
    missing_node_ids: missingIds,
    content: blocks.length > 0 ? blocks.join("\n\n---\n\n") : "Không tìm thấy hàm nào trong code_map.",
  };
}
