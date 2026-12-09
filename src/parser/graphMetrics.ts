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

export interface BottomUpOrderResult {
  /** Thứ tự node_id từ hàm lá (không phụ thuộc hàm nào) -> hàm gọi tầng trên -> điểm vào */
  orderedNodeIds: string[];
  /** Danh sách node_id là hàm lá (không gọi hàm nào khác trong đồ thị) */
  leafNodeIds: string[];
  /** Các chu trình đệ quy / gọi vòng (A -> A hoặc A -> B -> A) đã được phát hiện và chặn vòng lặp */
  detectedCycles: string[][];
}

/**
 * Tìm một chu trình cụ thể bên trong một thành phần liên thông mạnh (SCC) có >= 2 nút.
 */
function extractRepresentativeCycle(
  sccNodes: string[],
  depsMap: Map<string, string[]>
): string[] {
  const sccSet = new Set(sccNodes);
  const start = [...sccNodes].sort((a, b) => a.localeCompare(b))[0]!;
  const pathStack: string[] = [];
  const indexInPath = new Map<string, number>();

  let current: string | undefined = start;
  while (current !== undefined) {
    const seenAt = indexInPath.get(current);
    if (seenAt !== undefined) {
      return [...pathStack.slice(seenAt), current];
    }
    indexInPath.set(current, pathStack.length);
    pathStack.push(current);

    const nextCandidates = (depsMap.get(current) ?? [])
      .filter((dep) => sccSet.has(dep))
      .sort((a, b) => a.localeCompare(b));
    current = nextCandidates[0];
  }

  return [...sccNodes, start];
}

/**
 * Tìm tất cả SCC theo thuật toán Tarjan trên tập nút còn lại.
 * Thứ tự trả về là reverse topological order: SCC đầu tiên luôn là sink SCC (nằm ở đáy đồ thị phụ thuộc).
 */
function findRemainingSccs(
  remaining: Set<string>,
  depsMap: Map<string, string[]>
): string[][] {
  let indexCounter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const sortedRemaining = [...remaining].sort((a, b) => a.localeCompare(b));

  function strongConnect(nodeId: string): void {
    indices.set(nodeId, indexCounter);
    lowlink.set(nodeId, indexCounter);
    indexCounter += 1;
    stack.push(nodeId);
    onStack.add(nodeId);

    const deps = (depsMap.get(nodeId) ?? []).filter((d) => remaining.has(d));
    for (const dep of deps) {
      if (!indices.has(dep)) {
        strongConnect(dep);
        lowlink.set(nodeId, Math.min(lowlink.get(nodeId)!, lowlink.get(dep)!));
      } else if (onStack.has(dep)) {
        lowlink.set(nodeId, Math.min(lowlink.get(nodeId)!, indices.get(dep)!));
      }
    }

    if (lowlink.get(nodeId) === indices.get(nodeId)) {
      const scc: string[] = [];
      let popped: string;
      do {
        popped = stack.pop()!;
        onStack.delete(popped);
        scc.push(popped);
      } while (popped !== nodeId);
      sccs.push(scc);
    }
  }

  for (const nodeId of sortedRemaining) {
    if (!indices.has(nodeId)) {
      strongConnect(nodeId);
    }
  }

  return sccs;
}

/**
 * Sắp xếp thứ tự xử lý tài liệu từ dưới lên (Bottom-Up):
 * hàm lá (leaf) -> hàm trung gian -> điểm vào (entry), đồng thời phát hiện và chặn vòng lặp
 * khi gặp hàm đệ quy trực tiếp (A -> A) hoặc đệ quy tương hỗ (A -> B -> A).
 */
export function sortNodesBottomUp(codeMap: CodeMapNode[]): BottomUpOrderResult {
  if (codeMap.length === 0) {
    return { orderedNodeIds: [], leafNodeIds: [], detectedCycles: [] };
  }

  const validIds = new Set(codeMap.map((n) => n.node_id));
  const depsMap = new Map<string, string[]>();
  const callersMap = new Map<string, string[]>();
  const unprocessedDeps = new Map<string, number>();
  const detectedCycles: string[][] = [];
  const leafNodeIds: string[] = [];

  for (const node of codeMap) {
    callersMap.set(node.node_id, []);
  }

  for (const node of codeMap) {
    const uniqueDeps = new Set<string>();
    let hasSelfRecursion = false;

    for (const targetId of node.calls) {
      if (targetId === node.node_id) {
        hasSelfRecursion = true;
        continue;
      }
      if (validIds.has(targetId)) {
        uniqueDeps.add(targetId);
      }
    }

    if (hasSelfRecursion) {
      detectedCycles.push([node.node_id, node.node_id]);
    }

    const depList = [...uniqueDeps].sort((a, b) => a.localeCompare(b));
    depsMap.set(node.node_id, depList);
    unprocessedDeps.set(node.node_id, depList.length);

    if (depList.length === 0) {
      leafNodeIds.push(node.node_id);
    }

    for (const targetId of depList) {
      callersMap.get(targetId)!.push(node.node_id);
    }
  }

  leafNodeIds.sort((a, b) => a.localeCompare(b));

  const orderedNodeIds: string[] = [];
  const remaining = new Set<string>(validIds);
  const readyQueue: string[] = [...leafNodeIds];
  const recordedCycleKeys = new Set<string>(
    detectedCycles.map((c) => c.join("->"))
  );

  const emitNode = (nodeId: string): void => {
    if (!remaining.has(nodeId)) return;
    remaining.delete(nodeId);
    orderedNodeIds.push(nodeId);

    const callers = (callersMap.get(nodeId) ?? []).sort((a, b) => a.localeCompare(b));
    for (const callerId of callers) {
      if (!remaining.has(callerId)) continue;
      const nextCount = (unprocessedDeps.get(callerId) ?? 1) - 1;
      unprocessedDeps.set(callerId, nextCount);
      if (nextCount === 0) {
        readyQueue.push(callerId);
      }
    }
  };

  while (remaining.size > 0) {
    while (readyQueue.length > 0) {
      readyQueue.sort((a, b) => a.localeCompare(b));
      const nextId = readyQueue.shift()!;
      emitNode(nextId);
    }

    if (remaining.size === 0) break;

    // Tất cả nút còn lại đều phụ thuộc vào ít nhất 1 chu trình.
    // Tìm sink SCC ở đáy đồ thị phụ thuộc để ghi nhận chu trình và phá vòng an toàn.
    const sccs = findRemainingSccs(remaining, depsMap);
    const sinkCycleScc = sccs.find((scc) => scc.length >= 2);

    if (sinkCycleScc) {
      const cycleTrace = extractRepresentativeCycle(sinkCycleScc, depsMap);
      const cycleKey = cycleTrace.join("->");
      if (!recordedCycleKeys.has(cycleKey)) {
        recordedCycleKeys.add(cycleKey);
        detectedCycles.push(cycleTrace);
      }

      // Xuất toàn bộ các nút trong sink SCC này trước khi mở khóa các hàm gọi từ bên ngoài chu trình
      const orderedSccNodes = [...sinkCycleScc].sort(
        (a, b) =>
          (unprocessedDeps.get(a) ?? 0) - (unprocessedDeps.get(b) ?? 0) ||
          a.localeCompare(b)
      );
      for (const sccNodeId of orderedSccNodes) {
        emitNode(sccNodeId);
      }
    } else {
      // Fallback an toàn (không thể xảy ra trong đồ thị hữu hạn có out-degree >= 1)
      const fallbackId = [...remaining].sort((a, b) => a.localeCompare(b))[0]!;
      emitNode(fallbackId);
    }
  }

  return {
    orderedNodeIds,
    leafNodeIds,
    detectedCycles,
  };
}
