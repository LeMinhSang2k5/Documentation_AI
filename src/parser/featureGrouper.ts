import path from "node:path";
import type { CodeMapNode, ParsedFile } from "../types/index.js";
import { computeCallGraphPageRank, findFileConnectedComponents } from "./graphMetrics.js";

/**
 * Các hậu tố vai trò kiến trúc phổ quát (không phụ thuộc 1 framework cụ thể)
 * để rút ra tên miền nghiệp vụ (domain stem) từ tên file:
 * VD: AuthController.java, AuthService.java, AuthRequest.java, authService.js -> "auth"
 *     QuitPlanController.java, QuitPlanService.java, QuitPlanDAO.java -> "quit_plan"
 */
const ROLE_SUFFIX_WORDS = new Set([
  "controller",
  "controllers",
  "service",
  "services",
  "repository",
  "repositories",
  "reponsitory",
  "reponsitories",
  "dao",
  "model",
  "models",
  "entity",
  "entities",
  "dto",
  "dtos",
  "request",
  "requests",
  "response",
  "responses",
  "route",
  "routes",
  "router",
  "routers",
  "handler",
  "handlers",
  "page",
  "pages",
  "view",
  "views",
  "component",
  "components",
  "context",
  "hook",
  "hooks",
  "store",
  "slice",
  "reducer",
  "provider",
  "manager",
  "helper",
  "helpers",
  "util",
  "utils",
  "client",
  "api",
  "config",
  "filter",
  "guard",
  "middleware",
  "schema",
  "schemas",
  "exception",
  "exceptions",
  "scheduler",
  "modal",
  "widget",
  "section",
  "form",
  "card",
  "list",
  "detail",
  "item",
  "data",
  "types",
  "type",
  "interface",
  "migration",
]);

const GENERIC_NON_DOMAIN_STEMS = new Set([
  "",
  "index",
  "main",
  "app",
  "root",
  "common",
  "shared",
  "base",
  "core",
  "default",
  "global",
  "custom",
  "application",
  "server",
  "client",
  "api",
  "web",
  "http",
]);

function splitIdentifierWords(baseName: string): string[] {
  return baseName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

function singularizeWord(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ses") || word.endsWith("xes") || word.endsWith("ches") || word.endsWith("shes")) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Rút ra domain stem nghiệp vụ từ tên file (VD: `useTasks.js` -> `task`, `AuthController.java` -> `auth`).
 * Trả về `null` nếu file mang tên chung chung (vd `index.ts`, `App.jsx`, `client.js`).
 */
export function extractDomainStem(filePath: string): string | null {
  const baseName = path.posix.basename(filePath, path.posix.extname(filePath));
  const words = splitIdentifierWords(baseName);
  if (words.length === 0) return null;

  // Bỏ tiền tố React hook `use` (vd `useTasks` -> `tasks`, `useAuth` -> `auth`)
  let start = 0;
  if (words[0] === "use" && words.length > 1) {
    start = 1;
  }

  // Bỏ các hậu tố vai trò kiến trúc ở cuối (vd `QuitPlanController` -> `quit_plan`, `AuthRequestDto` -> `auth`)
  let end = words.length;
  while (end > start && ROLE_SUFFIX_WORDS.has(words[end - 1]!)) {
    end -= 1;
  }

  // Bỏ thêm chữ số ở cuối nếu có (vd `LayLaiMatKhau1`, `LayLaiMatKhau2` -> `lay_lai_mat_khau`)
  while (end > start && /^\d+$/.test(words[end - 1]!)) {
    end -= 1;
  }

  const stemWords = words.slice(start, end).map(singularizeWord);
  if (stemWords.length === 0) return null;

  const stem = stemWords.join("_");
  if (GENERIC_NON_DOMAIN_STEMS.has(stem) || stem.length < 3) {
    return null;
  }

  return stem;
}

function toFeatureTitle(stem: string): string {
  return stem
    .split("_")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ""))
    .join(" ");
}

/**
 * Gom file theo **Chức năng nghiệp vụ (Feature Module)** kết hợp 3 tín hiệu không hardcode framework:
 * 1. Domain stem chung giữa các tầng (Controller + Service + Repository + Model + Frontend Page/Hook/Context).
 * 2. Đồ thị gọi hàm (`code_map.calls`): file lẻ liên kết trực tiếp với Feature đã xác nhận sẽ tự gắn vào Feature mạnh nhất.
 * 3. Phân cụm đồ thị liên thông (**Connected Components**): các file còn lại dù khác Domain Stem nhưng gọi nhau chặt chẽ
 *    trên `code_map` vẫn được gom chung thành 1 cụm chức năng nghiệp vụ (đặt tên theo file có PageRank/độ trung tâm cao nhất).
 * 4. Các file hạ tầng độc lập còn lại rơi về thư mục gốc qua `fallbackFolderKey`.
 */
export function groupFilesByBusinessFeature(
  parsedFiles: ParsedFile[],
  codeMap: CodeMapNode[],
  fallbackFolderKey: (filePath: string) => string
): Map<string, ParsedFile[]> {
  // Bước 1: Nhóm sơ bộ theo domain stem
  const stemToFiles = new Map<string, ParsedFile[]>();
  const fileToStem = new Map<string, string | null>();
  const fileByPath = new Map<string, ParsedFile>();

  for (const file of parsedFiles) {
    fileByPath.set(file.file_path, file);
    const stem = extractDomainStem(file.file_path);
    fileToStem.set(file.file_path, stem);
    if (stem) {
      const list = stemToFiles.get(stem) ?? [];
      list.push(file);
      stemToFiles.set(stem, list);
    }
  }

  // Chỉ công nhận Feature Cluster từ Domain Stem khi có >= 2 file cùng domain
  const confirmedFeatureByFile = new Map<string, string>();
  const usedLabels = new Set<string>();
  for (const [stem, files] of stemToFiles.entries()) {
    if (files.length >= 2) {
      const featureLabel = `Feature: ${toFeatureTitle(stem)}`;
      usedLabels.add(featureLabel);
      for (const f of files) {
        confirmedFeatureByFile.set(f.file_path, featureLabel);
      }
    }
  }

  // Bước 2: Xây đồ thị file-to-file từ `code_map.calls` để gắn các file liên quan trực tiếp vào Feature đã có
  const nodeIdToFile = new Map<string, string>();
  for (const node of codeMap) {
    nodeIdToFile.set(node.node_id, node.file_path);
  }

  const fileNeighbors = new Map<string, Map<string, number>>();
  const addEdge = (a: string, b: string): void => {
    if (a === b) return;
    const mapA = fileNeighbors.get(a) ?? new Map<string, number>();
    mapA.set(b, (mapA.get(b) ?? 0) + 1);
    fileNeighbors.set(a, mapA);
  };

  for (const node of codeMap) {
    for (const targetId of node.calls) {
      const targetFile = nodeIdToFile.get(targetId);
      if (targetFile && targetFile !== node.file_path) {
        addEdge(node.file_path, targetFile);
        addEdge(targetFile, node.file_path);
      }
    }
  }

  const assignedFeatureByFile = new Map<string, string>(confirmedFeatureByFile);
  const unassignedFiles: ParsedFile[] = [];

  for (const file of parsedFiles) {
    if (assignedFeatureByFile.has(file.file_path)) continue;

    const neighbors = fileNeighbors.get(file.file_path);
    let assignedKey: string | null = null;

    if (neighbors) {
      const featureWeights = new Map<string, number>();
      for (const [neighborFile, weight] of neighbors.entries()) {
        const neighborFeature = confirmedFeatureByFile.get(neighborFile);
        if (neighborFeature) {
          featureWeights.set(
            neighborFeature,
            (featureWeights.get(neighborFeature) ?? 0) + weight
          );
        }
      }

      // Bỏ qua nếu file là tiện ích dùng chung nối đều tới >= 3 Feature khác nhau
      const sortedFeatures = [...featureWeights.entries()].sort((a, b) => b[1] - a[1]);
      const top = sortedFeatures[0];
      const isSharedCrossFeatureHub =
        sortedFeatures.length >= 3 &&
        top !== undefined &&
        sortedFeatures[2] !== undefined &&
        top[1] === sortedFeatures[2][1];

      if (top && top[1] >= 1 && !isSharedCrossFeatureHub) {
        assignedKey = top[0];
      }
    }

    if (assignedKey) {
      assignedFeatureByFile.set(file.file_path, assignedKey);
    } else {
      unassignedFiles.push(file);
    }
  }

  // Bước 3: Phân cụm đồ thị Connected Components cho các file chưa được gán Feature
  // (VD: checkout.ts -> stripeGateway.ts -> invoiceBuilder.ts khác tên stem nhưng gọi nhau chặt)
  if (unassignedFiles.length >= 2) {
    const unassignedPaths = unassignedFiles.map((f) => f.file_path);
    const components = findFileConnectedComponents(unassignedPaths, codeMap);
    const pageRanks = computeCallGraphPageRank(codeMap);

    const fileRankSum = new Map<string, number>();
    for (const node of codeMap) {
      fileRankSum.set(
        node.file_path,
        (fileRankSum.get(node.file_path) ?? 0) + (pageRanks.get(node.node_id) ?? 0)
      );
    }

    for (const component of components) {
      if (component.length < 2) continue;

      // Chọn tên cụm theo file đại diện có Domain Stem hợp lệ và điểm PageRank cao nhất
      const rankedCandidates = [...component].sort(
        (a, b) =>
          (fileRankSum.get(b) ?? 0) - (fileRankSum.get(a) ?? 0) ||
          (fileNeighbors.get(b)?.size ?? 0) - (fileNeighbors.get(a)?.size ?? 0) ||
          a.localeCompare(b)
      );

      let chosenStem: string | null = null;
      for (const fp of rankedCandidates) {
        const stem = fileToStem.get(fp);
        if (stem) {
          chosenStem = stem;
          break;
        }
      }

      const rawBaseName = path.posix.basename(
        rankedCandidates[0]!,
        path.posix.extname(rankedCandidates[0]!)
      );
      const titleBase = chosenStem ? toFeatureTitle(chosenStem) : toFeatureTitle(splitIdentifierWords(rawBaseName).join("_") || "Cluster");
      let clusterLabel = `Feature: ${titleBase}`;
      let suffix = 2;
      while (usedLabels.has(clusterLabel)) {
        clusterLabel = `Feature: ${titleBase} ${suffix}`;
        suffix += 1;
      }
      usedLabels.add(clusterLabel);

      for (const fp of component) {
        assignedFeatureByFile.set(fp, clusterLabel);
      }
    }
  }

  // Bước 4: Gom bucket cuối cùng (file độc lập không liên kết rơi về fallbackFolderKey)
  const buckets = new Map<string, ParsedFile[]>();
  for (const file of parsedFiles) {
    const assignedKey =
      assignedFeatureByFile.get(file.file_path) ?? fallbackFolderKey(file.file_path);
    const list = buckets.get(assignedKey) ?? [];
    list.push(file);
    buckets.set(assignedKey, list);
  }

  return buckets;
}
