import { createRequire } from "node:module";
import path from "node:path";
import { Language, Parser } from "web-tree-sitter";

const require = createRequire(import.meta.url);

export type SupportedGrammar =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "c_sharp"
  | "java"
  | "go"
  | "php"
  | "rust"
  | "ruby"
  | "kotlin"
  | "cpp"
  | "c";

const GRAMMAR_WASM_SPECIFIERS: Record<SupportedGrammar, string> = {
  typescript: "tree-sitter-wasms/out/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-wasms/out/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-wasms/out/tree-sitter-javascript.wasm",
  python: "tree-sitter-wasms/out/tree-sitter-python.wasm",
  c_sharp: "tree-sitter-wasms/out/tree-sitter-c_sharp.wasm",
  java: "tree-sitter-wasms/out/tree-sitter-java.wasm",
  go: "tree-sitter-wasms/out/tree-sitter-go.wasm",
  php: "tree-sitter-wasms/out/tree-sitter-php.wasm",
  rust: "tree-sitter-wasms/out/tree-sitter-rust.wasm",
  ruby: "tree-sitter-wasms/out/tree-sitter-ruby.wasm",
  kotlin: "tree-sitter-wasms/out/tree-sitter-kotlin.wasm",
  cpp: "tree-sitter-wasms/out/tree-sitter-cpp.wasm",
  c: "tree-sitter-wasms/out/tree-sitter-c.wasm",
};

const EXTENSION_TO_GRAMMAR: Record<string, SupportedGrammar> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".cs": "c_sharp",
  ".java": "java",
  ".go": "go",
  ".php": "php",
  ".rs": "rust",
  ".rb": "ruby",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".c": "c",
  ".h": "c",
};

export function getSupportedExtensions(): string[] {
  return Object.keys(EXTENSION_TO_GRAMMAR);
}

export function isSupportedSourceFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in EXTENSION_TO_GRAMMAR;
}

let initPromise: Promise<void> | null = null;
const languageCache = new Map<SupportedGrammar, Promise<Language>>();

function resolveCoreWasmPath(): string {
  return require.resolve("web-tree-sitter/tree-sitter.wasm");
}

function resolveGrammarWasmPath(grammar: SupportedGrammar): string {
  return require.resolve(GRAMMAR_WASM_SPECIFIERS[grammar]);
}

export function resolveGrammarForFile(filePath: string): SupportedGrammar {
  const ext = path.extname(filePath).toLowerCase();
  const grammar = EXTENSION_TO_GRAMMAR[ext];

  if (!grammar) {
    const supported = Object.keys(EXTENSION_TO_GRAMMAR).join(", ");
    throw new Error(
      `Unsupported file extension "${ext || "(none)"}" for "${filePath}". Supported extensions: ${supported}`
    );
  }

  return grammar;
}

export async function initTreeSitter(): Promise<void> {
  if (!initPromise) {
    const coreWasmPath = resolveCoreWasmPath();
    initPromise = Parser.init({
      locateFile(scriptName: string, scriptDirectory: string): string {
        if (scriptName === "tree-sitter.wasm") {
          return coreWasmPath;
        }
        return path.join(scriptDirectory, scriptName);
      },
    }).catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
  }

  await initPromise;
}

export async function loadLanguage(grammar: SupportedGrammar): Promise<Language> {
  await initTreeSitter();

  const cached = languageCache.get(grammar);
  if (cached) {
    return cached;
  }

  const wasmPath = resolveGrammarWasmPath(grammar);
  const loadPromise = Language.load(wasmPath).catch((err: unknown) => {
    languageCache.delete(grammar);
    throw err;
  });
  languageCache.set(grammar, loadPromise);
  return loadPromise;
}

export async function loadLanguageForFile(filePath: string): Promise<Language> {
  const grammar = resolveGrammarForFile(filePath);
  return loadLanguage(grammar);
}

const MAX_POOLED_PARSERS_PER_GRAMMAR = 4;
const parserPool = new Map<SupportedGrammar, Parser[]>();

export async function createParserForFile(filePath: string): Promise<Parser> {
  const language = await loadLanguageForFile(filePath);
  const parser = new Parser();
  parser.setLanguage(language);
  return parser;
}

/**
 * Mượn một `Parser` WASM tái sử dụng theo từng ngữ pháp để tránh cấp phát/hủy `new Parser()` liên tục
 * cho hàng trăm file cùng ngôn ngữ, nhưng vẫn bảo đảm không hai lệnh `.parse()` nào dùng chung 1 instance.
 */
export async function withGrammarParser<T>(
  filePath: string,
  fn: (parser: Parser) => T
): Promise<T> {
  const grammar = resolveGrammarForFile(filePath);
  const bucket = parserPool.get(grammar);
  let parser = bucket?.pop();

  if (!parser) {
    const language = await loadLanguage(grammar);
    parser = new Parser();
    parser.setLanguage(language);
  }

  try {
    return fn(parser);
  } finally {
    try {
      parser.reset();
      const targetBucket = parserPool.get(grammar) ?? [];
      if (targetBucket.length < MAX_POOLED_PARSERS_PER_GRAMMAR) {
        targetBucket.push(parser);
        parserPool.set(grammar, targetBucket);
      } else {
        parser.delete();
      }
    } catch {
      try {
        parser.delete();
      } catch {
        // Ignore WASM cleanup error
      }
    }
  }
}

/** Giải phóng toàn bộ Parser đang giữ trong pool (phục vụ kiểm thử hoặc dọn tài nguyên). */
export function clearParserPool(): void {
  for (const bucket of parserPool.values()) {
    for (const parser of bucket) {
      try {
        parser.delete();
      } catch {
        // Ignore WASM cleanup error
      }
    }
  }
  parserPool.clear();
}
