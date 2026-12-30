import type { CodeMapNode, DetectedProjectInfo, ParsedFile } from "../types/index.js";
import {
  parseSourceCode,
  parseSourceFile,
  readSourceFileChecked,
  SourceFileTooLargeError,
} from "./astReader.js";
import { buildCodeMap } from "./callGraph.js";
import { detectProjectInfo } from "./projectDetector.js";
import { filterExistingSourceFiles, scanRepositoryFiles } from "./scanner.js";

/** Số file đọc đĩa song song mỗi batch khi phân tích repo lớn (tránh đọc tuần tự từng file trên NTFS/Linux). */
export const DEFAULT_PARSE_IO_CONCURRENCY = 6;

export {
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  SourceFileTooLargeError,
  resolveMaxSourceFileBytes,
  readSourceFileChecked,
  parseSourceCode,
  parseSourceFile,
  normalizeRelativePath,
  type ParseSourceOptions,
} from "./astReader.js";
export { buildCodeMap, type BuildCodeMapOptions } from "./callGraph.js";
export {
  computeNodeCyclomaticComplexity,
  enrichFunctionsWithComplexity,
} from "./complexity.js";
export {
  computeCallGraphPageRank,
  findFileConnectedComponents,
  sortNodesBottomUp,
  type PageRankOptions,
  type ConnectedComponentsOptions,
  type BottomUpOrderResult,
} from "./graphMetrics.js";
export {
  initTreeSitter,
  loadLanguage,
  loadLanguageForFile,
  createParserForFile,
  withGrammarParser,
  clearParserPool,
  getSupportedExtensions,
  isSupportedSourceFile,
  resolveGrammarForFile,
} from "./core.js";
export { getAdapterForFile, getAdapterForGrammar } from "./languages/registry.js";
export { extractDomainStem, groupFilesByBusinessFeature } from "./featureGrouper.js";
export { detectProjectInfo } from "./projectDetector.js";
export {
  DEFAULT_NODE_HASH_HEX_LENGTH,
  normalizeCodeLinesForHash,
  computeFileNodeHashes,
  computeRepoNodeHashes,
  extractNodeHashesFromMetadata,
  type FileNodeHashesResult,
} from "./nodeHash.js";
export {
  DEFAULT_MAX_REPO_FILES,
  resolveMaxRepoFiles,
  scanRepositoryFiles,
  filterExistingSourceFiles,
  isScannableSourceFile,
  type ScanSourceOptions,
} from "./scanner.js";

/**
 * Đọc đĩa song song theo từng cụm nhỏ (`concurrency` file/lượt) rồi phân tích AST bằng Parser WASM tái sử dụng,
 * giữ đúng thứ tự file đầu vào và bỏ qua an toàn mọi `SourceFileTooLargeError`.
 */
async function parseSourceFilesInBatches(
  repoRoot: string,
  filePaths: string[],
  concurrency: number = DEFAULT_PARSE_IO_CONCURRENCY
): Promise<ParsedFile[]> {
  const results: ParsedFile[] = [];
  const batchSize = Math.max(1, Math.floor(concurrency));

  for (let i = 0; i < filePaths.length; i += batchSize) {
    const slice = filePaths.slice(i, i + batchSize);
    const loadedBatch = await Promise.all(
      slice.map(async (relativePath) => {
        try {
          return await readSourceFileChecked(repoRoot, relativePath);
        } catch (err) {
          if (err instanceof SourceFileTooLargeError) return null;
          throw err;
        }
      })
    );

    for (const item of loadedBatch) {
      if (!item) continue;
      try {
        const parsed = await parseSourceCode(item.sourceCode, item.relativeFilePath, {
          maxFileBytes: item.maxBytes,
        });
        results.push(parsed);
      } catch (err) {
        if (err instanceof SourceFileTooLargeError) continue;
        throw err;
      }
    }
  }

  return results;
}

export async function parseFiles(
  repoRoot: string,
  filePaths: string[]
): Promise<ParsedFile[]> {
  const validFiles = await filterExistingSourceFiles(repoRoot, filePaths);
  return parseSourceFilesInBatches(repoRoot, validFiles);
}

export async function parseRepository(repoRoot: string): Promise<ParsedFile[]> {
  const sourceFiles = await scanRepositoryFiles(repoRoot);
  return parseSourceFilesInBatches(repoRoot, sourceFiles);
}

export interface RepositoryCodeMapResult {
  projectInfo: DetectedProjectInfo;
  parsedFiles: ParsedFile[];
  codeMap: CodeMapNode[];
  fullCodeMap: CodeMapNode[];
  /** Các đường dẫn trong `changed_files` bị bỏ qua (không tồn tại/đã xóa, phi-code, thư mục bị loại, quá dung lượng hoặc auto-generated) */
  skippedChangedFiles: string[];
}

export async function analyzeRepositoryToCodeMap(
  repoRoot: string,
  changedFiles: string[] = []
): Promise<RepositoryCodeMapResult> {
  const allSourceFiles = await scanRepositoryFiles(repoRoot);
  const projectInfo = await detectProjectInfo(repoRoot, allSourceFiles);

  // Always build call graph with full repository symbol context so cross-file calls resolve accurately
  const allParsedFiles = await parseSourceFilesInBatches(repoRoot, allSourceFiles);

  const fullCodeMap = buildCodeMap(allParsedFiles, {
    pathAliases: projectInfo.path_aliases,
  });

  if (changedFiles.length === 0) {
    return {
      projectInfo,
      parsedFiles: allParsedFiles,
      codeMap: fullCodeMap,
      fullCodeMap,
      skippedChangedFiles: [],
    };
  }

  const validChanged = new Set(await filterExistingSourceFiles(repoRoot, changedFiles));
  const filteredParsed = allParsedFiles.filter((f) => validChanged.has(f.file_path));
  const filteredCodeMap = fullCodeMap.filter((node) => validChanged.has(node.file_path));

  const parsedPathSet = new Set(filteredParsed.map((f) => f.file_path));
  const skippedChangedFiles = Array.from(
    new Set(
      changedFiles
        .map((rawPath) => rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter((normalized) => normalized.length > 0 && !parsedPathSet.has(normalized))
    )
  ).sort((a, b) => a.localeCompare(b));

  return {
    projectInfo,
    parsedFiles: filteredParsed,
    codeMap: filteredCodeMap,
    fullCodeMap,
    skippedChangedFiles,
  };
}
