import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CodeMapNode } from "../types/index.js";

/** Độ dài mặc định (ký tự hex) của mỗi AST node hash lưu trong `metadata.node_hashes` (~18 KB cho 350 hàm). */
export const DEFAULT_NODE_HASH_HEX_LENGTH = 12;

/** Số file đọc đĩa song song mỗi đợt khi băm AST node hashes. */
const HASH_IO_CONCURRENCY = 8;

export interface FileNodeHashesResult {
  fileHeaderHash: string;
  nodeHashes: Record<string, string>;
}

/**
 * Chuẩn hóa đoạn mã nguồn trước khi băm SHA-256:
 * - Đưa line ending về `\n` (bất biến giữa Windows CRLF và Linux LF).
 * - Trim khoảng trắng đầu/cuối mỗi dòng và bỏ dòng hoàn toàn trống (không bị false-dirty khi format thụt lề / chèn Enter).
 * - **Giữ nguyên 100% comment / JSDoc** để thay đổi chú thích nghiệp vụ vẫn làm đổi hash và kích hoạt cập nhật tài liệu.
 */
export function normalizeCodeLinesForHash(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Tính `file_header_hash` và bảng `node_hash` cho toàn bộ các hàm (`CodeMapNode`) trong cùng 1 file:
 * - `file_header_hash = SHA-256(mọi dòng nằm ngoài thân tất cả các hàm trong file: imports, const, type, interface, class fields)`
 * - `node_hash = SHA-256(file_header_hash + "\n" + normalized_function_body).slice(0, hexLength)`
 *
 * Đặc tính:
 * - Sửa 1 hàm trong file 30 hàm -> chỉ đổi `node_hash` của đúng hàm đó (kể cả khi số dòng hàm bên dưới bị dịch chuyển!).
 * - Sửa `import`, `const`, `type`, `class field` đầu file -> đổi `file_header_hash` -> tự động làm mới toàn bộ hàm trong file.
 * - Sửa hàm lồng bên trong -> đổi cả hàm con lẫn hàm bao ngoài.
 */
export function computeFileNodeHashes(
  sourceCode: string,
  fileNodes: CodeMapNode[],
  hexLength: number = DEFAULT_NODE_HASH_HEX_LENGTH
): FileNodeHashesResult {
  const safeHexLen = Math.min(64, Math.max(8, Math.floor(hexLength)));
  const lines = sourceCode.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

  const inFunctionBody = new Uint8Array(lines.length);
  for (const node of fileNodes) {
    const startIdx = Math.max(0, node.start_line - 1);
    const endIdx = Math.min(lines.length, node.end_line);
    for (let i = startIdx; i < endIdx; i++) {
      inFunctionBody[i] = 1;
    }
  }

  const headerLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (inFunctionBody[i] === 0) {
      headerLines.push(lines[i]!);
    }
  }

  const fullHeaderHash = sha256Hex(normalizeCodeLinesForHash(headerLines.join("\n")));
  const nodeHashes: Record<string, string> = {};

  for (const node of fileNodes) {
    if (node.start_line < 1 || node.end_line < node.start_line || node.start_line > lines.length) {
      // Bỏ qua node có khoảng dòng không hợp lệ để planIncrementalNodeReuse fallback an toàn sang mức file
      continue;
    }
    const startIdx = node.start_line - 1;
    const endIdx = Math.min(lines.length, node.end_line);
    const bodyText = lines.slice(startIdx, endIdx).join("\n");
    const normalizedBody = normalizeCodeLinesForHash(bodyText);
    nodeHashes[node.node_id] = sha256Hex(`${fullHeaderHash}\n${normalizedBody}`).slice(0, safeHexLen);
  }

  return {
    fileHeaderHash: fullHeaderHash.slice(0, safeHexLen),
    nodeHashes,
  };
}

/**
 * Quét và băm toàn bộ `node_id` trong `codeMap` theo từng file trên đĩa (mỗi file đọc đúng 1 lần,
 * chặn Path Traversal thoát khỏi `repoDir`). Các file không đọc được được bỏ qua an toàn để
 * `planIncrementalNodeReuse` tự fallback về đánh dấu dirty theo mức file.
 */
export async function computeRepoNodeHashes(
  repoDir: string,
  codeMap: CodeMapNode[],
  hexLength: number = DEFAULT_NODE_HASH_HEX_LENGTH
): Promise<Record<string, string>> {
  if (codeMap.length === 0) return {};

  const resolvedRoot = path.resolve(repoDir);
  const nodesByFile = new Map<string, CodeMapNode[]>();
  for (const node of codeMap) {
    const list = nodesByFile.get(node.file_path) ?? [];
    list.push(node);
    nodesByFile.set(node.file_path, list);
  }

  const entries = Array.from(nodesByFile.entries());
  const allHashes: Record<string, string> = {};

  for (let i = 0; i < entries.length; i += HASH_IO_CONCURRENCY) {
    const slice = entries.slice(i, i + HASH_IO_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async ([filePath, fileNodes]) => {
        const absPath = path.resolve(resolvedRoot, filePath);
        const rel = path.relative(resolvedRoot, absPath).replace(/\\/g, "/");
        if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
          return null;
        }
        try {
          const raw = await fs.readFile(absPath, "utf-8");
          return computeFileNodeHashes(raw, fileNodes, hexLength).nodeHashes;
        } catch {
          return null;
        }
      })
    );

    for (const fileHashes of results) {
      if (!fileHashes) continue;
      Object.assign(allHashes, fileHashes);
    }
  }

  return allHashes;
}

/**
 * Trích xuất bảng `node_hashes` hợp lệ từ `metadata` của job `done` cũ trong Supabase/JobStore.
 * Trả về `null` nếu job cũ chưa có `node_hashes` (tương thích ngược 100% với bản ghi cũ).
 */
export function extractNodeHashesFromMetadata(
  metadata: unknown
): Record<string, string> | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>).node_hashes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const validated: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && /^[0-9a-f]{8,64}$/i.test(value)) {
      validated[key] = value.toLowerCase();
      count += 1;
    }
  }

  return count > 0 ? validated : null;
}
