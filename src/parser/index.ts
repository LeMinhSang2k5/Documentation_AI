import type { CodeMapNode, DetectedProjectInfo, ParsedFile } from "../types/index.js";
import { parseSourceFile, SourceFileTooLargeError } from "./astReader.js";
import { buildCodeMap } from "./callGraph.js";
import { detectProjectInfo } from "./projectDetector.js";
import { filterExistingSourceFiles, scanRepositoryFiles } from "./scanner.js";

export {
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  SourceFileTooLargeError,
  resolveMaxSourceFileBytes,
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
  getSupportedExtensions,
  isSupportedSourceFile,
  resolveGrammarForFile,
} from "./core.js";
export { getAdapterForFile, getAdapterForGrammar } from "./languages/registry.js";
export { extractDomainStem, groupFilesByBusinessFeature } from "./featureGrouper.js";
export { detectProjectInfo } from "./projectDetector.js";
export {
  scanRepositoryFiles,
  filterExistingSourceFiles,
  isScannableSourceFile,
  type ScanSourceOptions,
} from "./scanner.js";

export async function parseFiles(
  repoRoot: string,
  filePaths: string[]
): Promise<ParsedFile[]> {
  const validFiles = await filterExistingSourceFiles(repoRoot, filePaths);
  const results: ParsedFile[] = [];

  for (const relativePath of validFiles) {
    try {
      const parsed = await parseSourceFile(repoRoot, relativePath);
      results.push(parsed);
    } catch (err) {
      if (err instanceof SourceFileTooLargeError) continue;
      throw err;
    }
  }

  return results;
}

export async function parseRepository(repoRoot: string): Promise<ParsedFile[]> {
  const sourceFiles = await scanRepositoryFiles(repoRoot);
  const results: ParsedFile[] = [];

  for (const relativePath of sourceFiles) {
    try {
      const parsed = await parseSourceFile(repoRoot, relativePath);
      results.push(parsed);
    } catch (err) {
      if (err instanceof SourceFileTooLargeError) continue;
      throw err;
    }
  }

  return results;
}

export interface RepositoryCodeMapResult {
  projectInfo: DetectedProjectInfo;
  parsedFiles: ParsedFile[];
  codeMap: CodeMapNode[];
  fullCodeMap: CodeMapNode[];
}

export async function analyzeRepositoryToCodeMap(
  repoRoot: string,
  changedFiles: string[] = []
): Promise<RepositoryCodeMapResult> {
  const allSourceFiles = await scanRepositoryFiles(repoRoot);
  const projectInfo = await detectProjectInfo(repoRoot, allSourceFiles);

  // Always build call graph with full repository symbol context so cross-file calls resolve accurately
  const allParsedFiles: ParsedFile[] = [];
  for (const relativePath of allSourceFiles) {
    try {
      const parsed = await parseSourceFile(repoRoot, relativePath);
      allParsedFiles.push(parsed);
    } catch (err) {
      if (err instanceof SourceFileTooLargeError) continue;
      throw err;
    }
  }

  const fullCodeMap = buildCodeMap(allParsedFiles, {
    pathAliases: projectInfo.path_aliases,
  });

  if (changedFiles.length === 0) {
    return {
      projectInfo,
      parsedFiles: allParsedFiles,
      codeMap: fullCodeMap,
      fullCodeMap,
    };
  }

  const validChanged = new Set(await filterExistingSourceFiles(repoRoot, changedFiles));
  const filteredParsed = allParsedFiles.filter((f) => validChanged.has(f.file_path));
  const filteredCodeMap = fullCodeMap.filter((node) => validChanged.has(node.file_path));

  return {
    projectInfo,
    parsedFiles: filteredParsed,
    codeMap: filteredCodeMap,
    fullCodeMap,
  };
}
