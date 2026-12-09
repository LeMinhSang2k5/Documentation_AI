import type { CodeMapNode, ParsedFile, ParsedFunction } from "../types/index.js";
import { getAdapterForFile } from "./languages/registry.js";

/**
 * Common standard-library / built-in method names across JS/TS, Python, C#, Java, Go.
 * Excluded from loose single-name fallback to prevent false-positive edges
 * (e.g. `map.get(k)` being falsely linked to `SupabaseJobStore.get`).
 */
const COMMON_BUILTIN_METHODS = new Set([
  "get",
  "set",
  "has",
  "delete",
  "add",
  "remove",
  "clear",
  "map",
  "filter",
  "reduce",
  "forEach",
  "find",
  "some",
  "every",
  "push",
  "pop",
  "shift",
  "unshift",
  "slice",
  "splice",
  "split",
  "join",
  "trim",
  "replace",
  "match",
  "test",
  "exec",
  "includes",
  "startsWith",
  "endsWith",
  "indexOf",
  "toLowerCase",
  "toUpperCase",
  "toString",
  "valueOf",
  "keys",
  "values",
  "entries",
  "sort",
  "reverse",
  "concat",
  "flat",
  "flatMap",
  "then",
  "catch",
  "finally",
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "parse",
  "stringify",
  "resolve",
  "reject",
  "all",
  "race",
  "assign",
  "freeze",
  "from",
  "isArray",
  "now",
  "append",
  "extend",
  "items",
  "format",
  "strip",
  "lower",
  "upper",
  "read",
  "write",
  "close",
  "open",
  "send",
  "status",
  "json",
  "end",
  "next",
  "use",
  "listen",
  "on",
  "emit",
  "off",
  "once",
  "ToString",
  "Equals",
  "GetHashCode",
  "Add",
  "Remove",
  "Contains",
  "Count",
  "ToList",
  "FirstOrDefault",
  "Select",
  "Where",
]);

function toSlug(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function createNodeId(filePath: string, fnName: string, usedIds: Set<string>): string {
  const withoutExt = filePath.replace(/\.[^/.]+$/, "");
  const filePart = toSlug(withoutExt);
  const fnPart = toSlug(fnName);
  const baseId = `fn_${filePart}_${fnPart}`;

  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }

  let suffix = 2;
  while (usedIds.has(`${baseId}_${suffix}`)) {
    suffix += 1;
  }
  const uniqueId = `${baseId}_${suffix}`;
  usedIds.add(uniqueId);
  return uniqueId;
}

const HTTP_ROUTE_NAME_RE =
  /^(?:([A-Za-z_$][\w$.]*)\.)?(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ALL)\s+(\/.*)$/;

/**
 * Nối tiền tố mount của router (vd: "/api/projects") với đường dẫn route cục bộ (vd: "/", "/:id").
 * Tránh lặp dấu gạch chéo kép "//" hoặc bỏ sót tiền tố gốc.
 */
function joinRoutePrefix(prefix: string, routePath: string): string {
  const cleanPrefix = prefix.trim().replace(/\/+$/, "");
  const cleanRoute = routePath.trim();
  if (!cleanPrefix) {
    return cleanRoute || "/";
  }
  if (!cleanRoute || cleanRoute === "/") {
    return cleanPrefix;
  }
  return `${cleanPrefix}/${cleanRoute.replace(/^\/+/, "")}`;
}

/**
 * Áp tiền tố mount vào tên node HTTP Route (vd: "GET /" + "/api/projects" -> "GET /api/projects").
 * Chỉ áp dụng cho node route gốc (`is_exported = true`), không làm sai lệch hàm thường hoặc hàm lồng.
 */
function applyMountPrefixToRouteName(fn: ParsedFunction, mountPrefix: string): string {
  if (!fn.is_exported || !mountPrefix || mountPrefix === "/") {
    return fn.name;
  }
  const match = HTTP_ROUTE_NAME_RE.exec(fn.name);
  if (!match) {
    return fn.name;
  }
  const [, ownerPrefix, method, routePath] = match;
  if (!method || !routePath) {
    return fn.name;
  }
  const fullPath = joinRoutePrefix(mountPrefix, routePath);
  return ownerPrefix ? `${ownerPrefix}.${method} ${fullPath}` : `${method} ${fullPath}`;
}

/**
 * Suy luận tiền tố mount đầy đủ cho từng file sub-router trong toàn repo dựa trên `route_mounts` và `imports`.
 * Hỗ trợ nhiều tầng mount lồng nhau (`app.use("/api", apiRouter)` -> `router.use("/projects", projectsRouter)`),
 * router factory (`app.use("/api/v1/docs", createDocsRouter(...))`), inline `require(...)` và barrel re-export.
 */
function computeFileMountPrefixes(
  parsedFiles: ParsedFile[],
  allFilePaths: Set<string>,
  fileMap: Map<string, ParsedFile>,
  pathAliases?: Record<string, string[]>
): Map<string, string> {
  const incomingMount = new Map<string, { parentFile: string; prefix: string }>();

  function resolveImportPath(fromFilePath: string, importSource: string): string | null {
    try {
      const adapter = getAdapterForFile(fromFilePath);
      return (
        adapter.resolveImportTarget?.({
          fromFilePath,
          importSource,
          allFilePaths,
          pathAliases,
        }) ?? null
      );
    } catch {
      return null;
    }
  }

  function hasOwnRoutesOrMounts(file: ParsedFile): boolean {
    if (file.route_mounts && file.route_mounts.length > 0) return true;
    return file.functions.some((fn) => fn.is_exported && HTTP_ROUTE_NAME_RE.test(fn.name));
  }

  for (const file of parsedFiles) {
    if (!file.route_mounts || file.route_mounts.length === 0) continue;

    for (const mount of file.route_mounts) {
      let targetFile: string | null = null;
      let exportedLookupName: string | null = null;

      if (mount.module_source) {
        targetFile = resolveImportPath(file.file_path, mount.module_source);
      } else {
        const parts = mount.target.split(".");
        const rootId = parts[0];
        const memberId = parts[1];
        if (rootId) {
          for (const imp of file.imports) {
            if (imp.imported_names.includes(rootId)) {
              targetFile = resolveImportPath(file.file_path, imp.source);
              exportedLookupName = imp.aliases?.[rootId] ?? rootId;
              break;
            }
            if (imp.default_import === rootId || imp.namespace_import === rootId) {
              targetFile = resolveImportPath(file.file_path, imp.source);
              exportedLookupName = memberId ?? null;
              break;
            }
          }
        }
      }

      // Hỗ trợ 1 bước xuyên qua barrel file (`export { projectsRouter } from "./projects"`)
      if (targetFile && exportedLookupName) {
        const candidateFile = fileMap.get(targetFile);
        if (candidateFile && !hasOwnRoutesOrMounts(candidateFile)) {
          for (const reImp of candidateFile.imports) {
            if (reImp.imported_names.includes(exportedLookupName)) {
              const forwarded = resolveImportPath(candidateFile.file_path, reImp.source);
              if (forwarded) {
                targetFile = forwarded;
                break;
              }
            }
          }
        }
      }

      if (targetFile && targetFile !== file.file_path && !incomingMount.has(targetFile)) {
        incomingMount.set(targetFile, {
          parentFile: file.file_path,
          prefix: mount.prefix,
        });
      }
    }
  }

  const resolvedPrefixCache = new Map<string, string>();
  function resolveFullPrefix(filePath: string, visiting = new Set<string>()): string {
    const cached = resolvedPrefixCache.get(filePath);
    if (cached !== undefined) return cached;
    if (visiting.has(filePath)) return "";

    const incoming = incomingMount.get(filePath);
    if (!incoming) {
      resolvedPrefixCache.set(filePath, "");
      return "";
    }

    visiting.add(filePath);
    const parentPrefix = resolveFullPrefix(incoming.parentFile, visiting);
    visiting.delete(filePath);

    const combined = joinRoutePrefix(parentPrefix, incoming.prefix);
    resolvedPrefixCache.set(filePath, combined);
    return combined;
  }

  for (const filePath of incomingMount.keys()) {
    resolveFullPrefix(filePath);
  }

  return resolvedPrefixCache;
}

interface IndexedFunction {
  nodeId: string;
  filePath: string;
  displayName: string;
  fn: ParsedFunction;
}

export interface BuildCodeMapOptions {
  pathAliases?: Record<string, string[]>;
}

export function buildCodeMap(
  parsedFiles: ParsedFile[],
  options: BuildCodeMapOptions = {}
): CodeMapNode[] {
  const usedIds = new Set<string>();
  const allFilePaths = new Set(parsedFiles.map((file) => file.file_path));
  const fileMap = new Map(parsedFiles.map((file) => [file.file_path, file]));
  const mountPrefixByFile = computeFileMountPrefixes(
    parsedFiles,
    allFilePaths,
    fileMap,
    options.pathAliases
  );

  const indexedAll: IndexedFunction[] = [];
  const byFile = new Map<string, IndexedFunction[]>();
  const bySimpleName = new Map<string, IndexedFunction[]>();
  const byClassAndMethod = new Map<string, IndexedFunction[]>();

  for (const file of parsedFiles) {
    const fileItems: IndexedFunction[] = [];
    const mountPrefix = mountPrefixByFile.get(file.file_path) ?? "";

    for (const fn of file.functions) {
      const displayName = applyMountPrefixToRouteName(fn, mountPrefix);
      const nodeId = createNodeId(file.file_path, displayName, usedIds);
      const item: IndexedFunction = {
        nodeId,
        filePath: file.file_path,
        displayName,
        fn,
      };
      indexedAll.push(item);
      fileItems.push(item);

      const simpleName = fn.name.includes(".")
        ? fn.name.slice(fn.name.lastIndexOf(".") + 1)
        : fn.name;

      const list = bySimpleName.get(simpleName) ?? [];
      list.push(item);
      bySimpleName.set(simpleName, list);

      if (fn.class_name) {
        const key = `${fn.class_name}.${simpleName}`;
        const classList = byClassAndMethod.get(key) ?? [];
        classList.push(item);
        byClassAndMethod.set(key, classList);
      }
    }

    byFile.set(file.file_path, fileItems);
  }

  // Cache phân giải đường dẫn import 1 lần cho mỗi file thay vì chạy lại cho từng lời gọi hàm
  const resolvedImportsByFile = new Map<
    string,
    Array<{ imp: ParsedFile["imports"][number]; targetItems: IndexedFunction[] }>
  >();

  function getResolvedImports(filePath: string) {
    const cached = resolvedImportsByFile.get(filePath);
    if (cached) return cached;

    const currentFile = fileMap.get(filePath);
    if (!currentFile || currentFile.imports.length === 0) {
      resolvedImportsByFile.set(filePath, []);
      return [];
    }

    let adapter: ReturnType<typeof getAdapterForFile> | null = null;
    try {
      adapter = getAdapterForFile(filePath);
    } catch {
      adapter = null;
    }

    const resolved: Array<{ imp: ParsedFile["imports"][number]; targetItems: IndexedFunction[] }> =
      [];
    if (adapter?.resolveImportTarget) {
      for (const imp of currentFile.imports) {
        const targetFile = adapter.resolveImportTarget({
          fromFilePath: filePath,
          importSource: imp.source,
          allFilePaths,
          pathAliases: options.pathAliases,
        });
        if (!targetFile) continue;
        const targetItems = byFile.get(targetFile) ?? [];
        if (targetItems.length > 0) {
          resolved.push({ imp, targetItems });
        }
      }
    }

    resolvedImportsByFile.set(filePath, resolved);
    return resolved;
  }

  function resolveSingleCall(
    caller: IndexedFunction,
    rawCall: string
  ): string | null {
    const sameFileItems = byFile.get(caller.filePath) ?? [];

    // 1. Same-class method call: `this.methodName` (also normalized from Python `self.methodName`)
    if (rawCall.startsWith("this.") && caller.fn.class_name) {
      const methodName = rawCall.slice("this.".length).split(".")[0];
      if (methodName) {
        const expected = `${caller.fn.class_name}.${methodName}`;
        const hit = sameFileItems.find((item) => item.fn.name === expected);
        if (hit && hit.nodeId !== caller.nodeId) {
          return hit.nodeId;
        }
      }
    }

    // 2. Direct function, nested function, or constructor call in same file
    const isNewCall = rawCall.startsWith("new ");
    const normalizedCall = isNewCall
      ? rawCall.slice("new ".length)
      : rawCall;

    const sameFileHit =
      sameFileItems.find(
        (item) =>
          item.fn.name === normalizedCall ||
          item.fn.name === `${caller.fn.name}.${normalizedCall}`
      ) ??
      sameFileItems.find(
        (item) =>
          item.fn.class_name === normalizedCall &&
          (item.fn.name.endsWith(".constructor") || item.fn.name.endsWith(".__init__"))
      ) ??
      (isNewCall
        ? sameFileItems.find((item) => item.fn.class_name === normalizedCall)
        : undefined);
    if (sameFileHit && sameFileHit.nodeId !== caller.nodeId) {
      return sameFileHit.nodeId;
    }

    // 3. Cross-file resolution via cached language adapter import resolution
    const resolvedImports = getResolvedImports(caller.filePath);
    if (resolvedImports.length > 0) {
      const callParts = normalizedCall.split(".");
      const rootIdentifier = callParts[0];
      const memberName = callParts[1];

      for (const { imp, targetItems } of resolvedImports) {
        // Named import match (with alias support): `import { foo as bar } from "./x"` -> `bar()`
        if (rootIdentifier && imp.imported_names.includes(rootIdentifier)) {
          const originalName = imp.aliases?.[rootIdentifier] ?? rootIdentifier;
          if (memberName) {
            const classMethodHit = targetItems.find(
              (item) => item.fn.name === `${originalName}.${memberName}`
            );
            if (classMethodHit) return classMethodHit.nodeId;
          }
          const directHit = targetItems.find(
            (item) =>
              item.fn.name === originalName ||
              (item.fn.class_name === originalName &&
                item.fn.name.endsWith(".constructor")) ||
              (item.fn.class_name === originalName &&
                item.fn.name.endsWith(".__init__"))
          );
          if (directHit) return directHit.nodeId;
        }

        // Default or namespace import match: `import api from "./client"` -> `api.getTasks()` or `api()`
        if (
          rootIdentifier &&
          (imp.default_import === rootIdentifier ||
            imp.namespace_import === rootIdentifier)
        ) {
          if (memberName) {
            const memberHit = targetItems.find(
              (item) =>
                item.fn.name === memberName ||
                item.fn.name.endsWith(`.${memberName}`)
            );
            if (memberHit) return memberHit.nodeId;
          } else {
            const defaultHit =
              targetItems.find((item) => item.fn.name === "default") ??
              targetItems.find((item) => item.fn.is_exported) ??
              targetItems[0];
            if (defaultHit) return defaultHit.nodeId;
          }
        }
      }
    }

    // 4. Exact ClassName.MethodName match (useful for C# / Java / static calls)
    const exactClassHits = byClassAndMethod.get(normalizedCall);
    if (exactClassHits && exactClassHits.length === 1) {
      const only = exactClassHits[0];
      if (only && only.nodeId !== caller.nodeId) {
        return only.nodeId;
      }
    }

    // 5. Safe member/function fallback (skipping common built-in method names to prevent false positives)
    if (normalizedCall.includes(".")) {
      const methodPart = normalizedCall.split(".").at(-1);
      if (
        methodPart &&
        methodPart !== "constructor" &&
        methodPart !== "__init__" &&
        !COMMON_BUILTIN_METHODS.has(methodPart)
      ) {
        const candidates = bySimpleName.get(methodPart);
        if (candidates && candidates.length === 1) {
          const only = candidates[0];
          if (only && only.nodeId !== caller.nodeId) {
            return only.nodeId;
          }
        }
      }
    } else if (!COMMON_BUILTIN_METHODS.has(normalizedCall)) {
      const candidates = bySimpleName.get(normalizedCall);
      if (candidates && candidates.length === 1) {
        const only = candidates[0];
        if (only && only.nodeId !== caller.nodeId) {
          return only.nodeId;
        }
      }
    }

    return null;
  }

  return indexedAll.map((item) => {
    const resolvedCalls = new Set<string>();
    for (const rawCall of item.fn.raw_calls) {
      const targetNodeId = resolveSingleCall(item, rawCall);
      if (targetNodeId) {
        resolvedCalls.add(targetNodeId);
      }
    }

    return {
      node_id: item.nodeId,
      name: item.displayName,
      file_path: item.filePath,
      start_line: item.fn.start_line,
      end_line: item.fn.end_line,
      calls: Array.from(resolvedCalls),
    };
  });
}
