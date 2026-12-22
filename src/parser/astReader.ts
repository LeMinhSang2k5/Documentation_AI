import fs from "node:fs/promises";
import path from "node:path";
import type { ParsedFile } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { enrichFunctionsWithComplexity } from "./complexity.js";
import { withGrammarParser } from "./core.js";
import { getAdapterForFile } from "./languages/registry.js";

/** Kích thước tối đa mặc định cho mỗi file mã nguồn đưa vào Tree-sitter WASM (1 MB). */
export const DEFAULT_MAX_SOURCE_FILE_BYTES = 1024 * 1024;

export interface ParseSourceOptions {
  /** Giới hạn kích thước tối đa (byte) cho mỗi file nguồn (mặc định: env MAX_SOURCE_FILE_BYTES hoặc 1 MB). */
  maxFileBytes?: number;
}

/**
 * Lỗi nghiệp vụ ném ra khi kích thước file/nội dung vượt ngưỡng an toàn cho Tree-sitter WASM (SEC-03).
 */
export class SourceFileTooLargeError extends Error {
  constructor(
    public readonly filePath: string,
    public readonly sizeBytes: number,
    public readonly maxBytes: number
  ) {
    super(
      `Source file "${filePath}" exceeds max allowed size (${sizeBytes} bytes > ${maxBytes} bytes)`
    );
    this.name = "SourceFileTooLargeError";
  }
}

export function resolveMaxSourceFileBytes(override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override > 0) {
    return override;
  }
  const raw = process.env.MAX_SOURCE_FILE_BYTES?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_MAX_SOURCE_FILE_BYTES;
}

export function normalizeRelativePath(repoRoot: string, targetFilePath: string): string {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedFile = path.isAbsolute(targetFilePath)
    ? path.resolve(targetFilePath)
    : path.resolve(resolvedRoot, targetFilePath);

  const relative = path.relative(resolvedRoot, resolvedFile);
  return relative.split(path.sep).join("/");
}

export async function parseSourceCode(
  sourceCode: string,
  relativeFilePath: string,
  options: ParseSourceOptions = {}
): Promise<ParsedFile> {
  const normalizedPath = relativeFilePath.split("\\").join("/");
  const maxBytes = resolveMaxSourceFileBytes(options.maxFileBytes);
  const sizeBytes = Buffer.byteLength(sourceCode, "utf-8");
  if (sizeBytes > maxBytes) {
    logger.warn("Skipping oversized source content before Tree-sitter parse", {
      file_path: normalizedPath,
      size_bytes: sizeBytes,
      max_bytes: maxBytes,
    });
    throw new SourceFileTooLargeError(normalizedPath, sizeBytes, maxBytes);
  }

  const adapter = getAdapterForFile(normalizedPath);

  return withGrammarParser(normalizedPath, (parser) => {
    let tree: ReturnType<typeof parser.parse> = null;
    try {
      tree = parser.parse(sourceCode);
      if (!tree) {
        throw new Error(`Tree-sitter returned null syntax tree for "${normalizedPath}"`);
      }

      const rootNode = tree.rootNode;
      const { imports, functions, route_mounts } = adapter.extract(rootNode);
      const enrichedFunctions = enrichFunctionsWithComplexity(rootNode, functions);

      return {
        file_path: normalizedPath,
        language: adapter.id,
        has_syntax_error: rootNode.hasError,
        imports,
        functions: enrichedFunctions,
        ...(route_mounts && route_mounts.length > 0 ? { route_mounts } : {}),
      };
    } finally {
      tree?.delete();
    }
  });
}

/**
 * Kiểm tra dung lượng `fs.stat()` trước khi đọc nội dung UTF-8 vào RAM (SEC-03A),
 * tách riêng khỏi bước parse để cho phép đọc I/O nhiều file song song theo batch.
 */
export async function readSourceFileChecked(
  repoRoot: string,
  targetFilePath: string,
  options: ParseSourceOptions = {}
): Promise<{ relativeFilePath: string; sourceCode: string; maxBytes: number }> {
  const resolvedRoot = path.resolve(repoRoot);
  const absoluteFilePath = path.isAbsolute(targetFilePath)
    ? path.resolve(targetFilePath)
    : path.resolve(resolvedRoot, targetFilePath);

  const relativeFilePath = normalizeRelativePath(resolvedRoot, absoluteFilePath);
  const maxBytes = resolveMaxSourceFileBytes(options.maxFileBytes);

  // Kiểm tra kích thước bằng stat() trước khi đọc file vào RAM để chống DoS bộ nhớ/CPU
  const stat = await fs.stat(absoluteFilePath);
  if (stat.size > maxBytes) {
    logger.warn("Skipping oversized source file before reading into memory", {
      file_path: relativeFilePath,
      size_bytes: stat.size,
      max_bytes: maxBytes,
    });
    throw new SourceFileTooLargeError(relativeFilePath, stat.size, maxBytes);
  }

  const sourceCode = await fs.readFile(absoluteFilePath, "utf-8");
  return { relativeFilePath, sourceCode, maxBytes };
}

export async function parseSourceFile(
  repoRoot: string,
  targetFilePath: string,
  options: ParseSourceOptions = {}
): Promise<ParsedFile> {
  const { relativeFilePath, sourceCode, maxBytes } = await readSourceFileChecked(
    repoRoot,
    targetFilePath,
    options
  );
  return parseSourceCode(sourceCode, relativeFilePath, { maxFileBytes: maxBytes });
}
