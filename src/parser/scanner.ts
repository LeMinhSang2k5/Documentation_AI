import fs from "node:fs/promises";
import path from "node:path";
import { logger } from "../utils/logger.js";
import { normalizeRelativePath, resolveMaxSourceFileBytes } from "./astReader.js";
import { isSupportedSourceFile } from "./core.js";

export interface ScanSourceOptions {
  /** Giới hạn kích thước tối đa (byte) cho mỗi file nguồn (mặc định: env MAX_SOURCE_FILE_BYTES hoặc 1 MB). */
  maxFileBytes?: number;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".github",
  ".vscode",
  ".idea",
  ".next",
  ".nuxt",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "public",
  "doc",
  "docs",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  "venv",
  "env",
  "site-packages",
  "bin",
  "obj",
  "target",
  "vendor",
  ".gradle",
]);

const IGNORED_FILE_PATTERNS = [
  /\.d\.ts$/i,
  /\.test\.[^.]+$/i,
  /\.spec\.[^.]+$/i,
  /^test_.*\.py$/i,
  /_test\.py$/i,
  /_test\.go$/i,
  /Tests?\.cs$/i,
  /Tests?\.java$/i,
  /\.min\.js$/i,
  /\.config\.[^.]+$/i,
];

export function isScannableSourceFile(relativePath: string): boolean {
  const normalized = relativePath.split("\\").join("/");
  const segments = normalized.split("/");
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) {
    return false;
  }

  const baseName = path.posix.basename(normalized);
  if (!isSupportedSourceFile(baseName)) {
    return false;
  }

  return !IGNORED_FILE_PATTERNS.some((pattern) => pattern.test(baseName));
}

export async function scanRepositoryFiles(
  repoRoot: string,
  options: ScanSourceOptions = {}
): Promise<string[]> {
  const resolvedRoot = path.resolve(repoRoot);
  const maxFileBytes = resolveMaxSourceFileBytes(options.maxFileBytes);
  const results: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(currentDir, entry.name));
        continue;
      }

      if (!entry.isFile()) continue;

      const absPath = path.join(currentDir, entry.name);
      const relPath = normalizeRelativePath(resolvedRoot, absPath);
      if (!isScannableSourceFile(relPath)) continue;

      try {
        const stat = await fs.stat(absPath);
        if (stat.size > maxFileBytes) {
          logger.warn("Skipping oversized source file during repository scan", {
            file_path: relPath,
            size_bytes: stat.size,
            max_bytes: maxFileBytes,
          });
          continue;
        }
      } catch {
        continue;
      }

      results.push(relPath);
    }
  }

  await walk(resolvedRoot);
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function filterExistingSourceFiles(
  repoRoot: string,
  filePaths: string[],
  options: ScanSourceOptions = {}
): Promise<string[]> {
  const resolvedRoot = path.resolve(repoRoot);
  const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
  const maxFileBytes = resolveMaxSourceFileBytes(options.maxFileBytes);
  const matched: string[] = [];

  for (const rawPath of filePaths) {
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!isScannableSourceFile(normalized)) continue;

    const absPath = path.resolve(resolvedRoot, normalized);
    if (!isPathInsideRoot(resolvedRoot, absPath)) {
      continue;
    }

    try {
      // Dùng lstat để từ chối symlink, kết hợp realpath chống thoát khỏi repoRoot qua thư mục symlink
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }

      if (stat.size > maxFileBytes) {
        logger.warn("Skipping oversized changed_files entry", {
          file_path: normalized,
          size_bytes: stat.size,
          max_bytes: maxFileBytes,
        });
        continue;
      }

      const realPath = await fs.realpath(absPath);
      if (!isPathInsideRoot(realRoot, realPath)) {
        continue;
      }

      matched.push(normalizeRelativePath(resolvedRoot, absPath));
    } catch {
      // File may have been deleted in the commit
    }
  }

  return Array.from(new Set(matched)).sort((a, b) => a.localeCompare(b));
}
