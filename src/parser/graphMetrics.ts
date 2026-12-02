import type { CodeMapNode } from "../types/index.js";

export interface PageRankOptions {
  dampingFactor?: number;
  maxIterations?: number;
  tolerance?: number;
}

export interface ConnectedComponentsOptions {
  /** Số file gọi vào tối thiểu để coi 1 file là tiện ích dùng chung (hub) */
  minHubInDegree?: number;
  /** Tỷ lệ file gọi vào trên tổng số file để coi là tiện ích dùng chung (0..1) */
  maxHubInDegreeRatio?: number;
}

/**
 * Tính điểm PageRank lặp trên đồ thị gọi hàm có hướng `code_map`.
 * Cạnh `A -> B` ("A gọi B") truyền trọng số sang các hàm lõi được nhiều nơi phụ thuộc.
 * Các nút cụt (không gọi đi đâu) phân phối đều trọng số về toàn đồ thị.
 * Trả về bản đồ xác suất (tổng ≈ 1.0).
 */
export function computeCallGraphPageRank(
  codeMap: CodeMapNode[],
  options: PageRankOptions = {}
): Map<string, number> {
  const n = codeMap.length;
  const ranks = new Map<string, number>();
  if (n === 0) return ranks;

  const damping = options.dampingFactor ?? 0.85;
  const maxIterations = options.maxIterations ?? 40;
  const tolerance = options.tolerance ?? 1e-6;

  const nodeIds = codeMap.map((node) => node.node_id);
  const validIds = new Set(nodeIds);

  // Danh sách cạnh đi ra đã loại trùng (bỏ tự gọi chính mình và ID ngoài đồ thị)
  const outNeighbors = new Map<string, string[]>();
  for (const node of codeMap) {
    const targets = new Set<string>();
    for (const targetId of node.calls) {
      if (targetId !== node.node_id && validIds.has(targetId)) {
        targets.add(targetId);
      }
    }
    outNeighbors.set(node.node_id, [...targets]);
  }

  const initialRank = 1 / n;
  for (const id of nodeIds) {
    ranks.set(id, initialRank);
  }

  for (let iter = 0; iter < maxIterations; iter++) {
    const nextRanks = new Map<string, number>();
    let danglingSum = 0;

    for (const id of nodeIds) {
      const out = outNeighbors.get(id)!;
      if (out.length === 0) {
        danglingSum += ranks.get(id) ?? 0;
      }
    }

    const baseScore = (1 - damping) / n + (damping * danglingSum) / n;
    for (const id of nodeIds) {
      nextRanks.set(id, baseScore);
    }

    for (const id of nodeIds) {
      const out = outNeighbors.get(id)!;
      if (out.length === 0) continue;
      const share = (damping * (ranks.get(id) ?? 0)) / out.length;
      for (const targetId of out) {
        nextRanks.set(targetId, (nextRanks.get(targetId) ?? 0) + share);
      }
    }

    let diff = 0;
    for (const id of nodeIds) {
      const prev = ranks.get(id) ?? 0;
      const curr = nextRanks.get(id) ?? 0;
      diff += Math.abs(curr - prev);
      ranks.set(id, curr);
    }

    if (diff < tolerance) {
      break;
    }
  }

  return ranks;
}

/**
 * Tìm các thành phần liên thông (Connected Components) vô hướng giữa các file dựa trên cạnh `calls` trong `codeMap`.
 * Các file tiện ích dùng chung bị gọi quá nhiều (VD: `logger`, `utils`) được phát hiện tự động
 * từ cấu trúc đồ thị (0% hard-code tên file) và loại khỏi cầu nối để tránh gom cả repo thành 1 cụm khổng lồ.
 */
export function findFileConnectedComponents(
  filePaths: string[],
  codeMap: CodeMapNode[],
  options: ConnectedComponentsOptions = {}
): string[][] {
  if (filePaths.length === 0) return [];

  const fileSet = new Set(filePaths);
  const nodeIdToFile = new Map<string, string>();
  for (const node of codeMap) {
    nodeIdToFile.set(node.node_id, node.file_path);
  }

  // Đếm số file gọi vào khác nhau của từng file đích để nhận diện hub dùng chung
  const callersByFile = new Map<string, Set<string>>();
  const directedEdges: Array<[string, string]> = [];

  for (const node of codeMap) {
    if (!fileSet.has(node.file_path)) continue;
    for (const targetId of node.calls) {
      const targetFile = nodeIdToFile.get(targetId);
      if (!targetFile || targetFile === node.file_path || !fileSet.has(targetFile)) continue;

      directedEdges.push([node.file_path, targetFile]);
      const callers = callersByFile.get(targetFile) ?? new Set<string>();
      callers.add(node.file_path);
      callersByFile.set(targetFile, callers);
    }
  }

  // Phát hiện hub dùng chung dựa thuần trên cấu trúc đồ thị (không hard-code tên file)
  const minHubInDegree = options.minHubInDegree ?? 4;
  const maxHubInDegreeRatio = options.maxHubInDegreeRatio ?? 0.45;
  const hubThreshold = Math.max(minHubInDegree, Math.ceil(filePaths.length * maxHubInDegreeRatio));
  const hubFiles = new Set<string>();

  if (filePaths.length >= 6) {
    for (const [targetFile, callers] of callersByFile.entries()) {
      if (callers.size >= hubThreshold) {
        hubFiles.add(targetFile);
      }
    }
  }

  const adj = new Map<string, Set<string>>();
  for (const fp of filePaths) {
    adj.set(fp, new Set<string>());
  }

  for (const [fromFile, toFile] of directedEdges) {
    if (hubFiles.has(fromFile) || hubFiles.has(toFile)) continue;
    adj.get(fromFile)!.add(toFile);
    adj.get(toFile)!.add(fromFile);
  }

  const visited = new Set<string>();
  const components: string[][] = [];

  for (const startFile of filePaths) {
    if (visited.has(startFile)) continue;

    const component: string[] = [];
    const queue: string[] = [startFile];
    visited.add(startFile);

    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const neighbor of adj.get(current) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
    }

    component.sort((a, b) => a.localeCompare(b));
    components.push(component);
  }

  components.sort((a, b) => b.length - a.length || (a[0] ?? "").localeCompare(b[0] ?? ""));
  return components;
}
