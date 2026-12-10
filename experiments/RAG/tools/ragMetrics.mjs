/**
 * Đo các chỉ số dùng trong báo cáo RAG (bổ sung cho compareRuns.ts).
 *
 * Với mọi lượt:   số tài liệu, độ dài tài liệu (ký tự), số hàm/tài liệu.
 * Với lượt node:  Graph-Lookup (callee nhận tóm tắt hay chỉ chữ ký, ngữ cảnh ngắn hơn
 *                 bao nhiêu so với gửi nguyên mã nguồn callee), số lần retry,
 *                 token bị bỏ phí do 1 lượt gọi gửi 2 request tới Gemini.
 *
 * Cách dùng:
 *   node experiments/RAG/tools/ragMetrics.mjs <runDir> [<runDir> ...]
 *   node experiments/RAG/tools/ragMetrics.mjs --json out.json <runDir> ...
 * runDir là thư mục --out của runBenchmark.ts (cần run.json, result.json,
 * calls.jsonl, http.jsonl và repos/<job_id>/).
 */
import fs from "node:fs";
import path from "node:path";

const GRAPH = "(GRAPH-LOOKUP) ===";
const SOURCE = "=== MÃ NGUỒN THỰC TẾ CỦA CÁC HÀM TRONG LÔ ===";
const FEEDBACK = "=== PHẢN HỒI SỬA LỖI";

const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const readRows = (f) =>
  fs.existsSync(f)
    ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const between = (text, start, end) => {
  const i = text.indexOf(start);
  if (i < 0) return "";
  const from = i + start.length;
  const j = end ? text.indexOf(end, from) : -1;
  return text.slice(from, j > 0 ? j : undefined);
};
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function docMetrics(result) {
  const docs = result.documents.filter((d) => d.doc_id !== "doc_overview");
  const lengths = docs
    .map((d) => [d.markdown, ...(d.specs ?? []).map((s) => `${s.key}: ${s.value}`)].join("\n").length)
    .sort((a, b) => a - b);
  return {
    docs: docs.length,
    avg_doc_chars: Math.round(avg(lengths)),
    median_doc_chars: lengths[lengths.length >> 1] ?? 0,
    avg_functions_per_doc: +avg(docs.map((d) => d.source_node_ids.length)).toFixed(1),
  };
}

/**
 * Bản clone repo cần để đo độ dài mã nguồn callee. Ưu tiên clone của chính lượt chạy
 * (<runDir>/repos/<job_id>), sau đó tới bản dùng chung `_repos/<tên-repo>@<sha7>`
 * nằm ở thư mục cha hoặc ông của runDir.
 */
function findRepoDir(dir, run) {
  const own = path.join(dir, "repos", run.job_id);
  if (fs.existsSync(own)) return own;
  const key = `${path.basename(run.repo_url).replace(/\.git$/, "")}@${run.resolved_commit.slice(0, 7)}`;
  for (const root of [path.dirname(dir), path.dirname(path.dirname(dir))]) {
    const shared = path.join(root, "_repos", key);
    if (fs.existsSync(shared)) return shared;
  }
  throw new Error(`Không tìm thấy mã nguồn cho ${dir}: cần ${own} hoặc _repos/${key}`);
}

function graphLookupMetrics(dir, run, result, calls) {
  const byId = new Map(result.code_map.map((n) => [n.node_id, n]));
  const repoDir = findRepoDir(dir, run);
  const sourceLength = (n) =>
    fs
      .readFileSync(path.join(repoDir, n.file_path), "utf8")
      .split(/\r?\n/)
      .slice(n.start_line - 1, n.end_line)
      .join("\n").length;

  const summaries = new Map();
  let batches = 0, batchesWithCallees = 0, callees = 0, calleesWithSummary = 0;
  let contextChars = 0, fullSourceChars = 0, promptChars = 0;
  let retries = 0, retriesResendFullSource = 0, firstSource = "";

  for (const c of calls.filter((x) => x.mode === "node_batch")) {
    const source = between(c.prompt, SOURCE, FEEDBACK).trim();
    if (c.attempt === 0) {
      batches++;
      firstSource = source;
      promptChars += c.prompt.length;
      const own = new Set(c.requested_nodes);
      const external = new Set(
        [...own].flatMap((id) => byId.get(id)?.calls ?? []).filter((id) => !own.has(id) && byId.has(id))
      );
      if (external.size > 0) {
        batchesWithCallees++;
        contextChars += between(c.prompt, GRAPH, SOURCE).length;
        for (const id of external) {
          callees++;
          fullSourceChars += sourceLength(byId.get(id));
          if (summaries.has(id)) calleesWithSummary++;
        }
      }
    } else {
      retries++;
      if (source === firstSource) retriesResendFullSource++;
    }
    try {
      const parsed = JSON.parse(c.raw.trim().replace(/^```(?:json)?\s*|```\s*$/g, ""));
      for (const item of parsed.items ?? []) summaries.set(item.node_id, item.summary);
    } catch {
      /* lượt lỗi JSON: bỏ qua */
    }
  }

  return {
    batches,
    batches_with_callees: batchesWithCallees,
    callees,
    callees_with_ready_summary: calleesWithSummary,
    context_chars: contextChars,
    full_callee_source_chars: fullSourceChars,
    context_shorter_than_source_pct: fullSourceChars ? +((1 - contextChars / fullSourceChars) * 100).toFixed(1) : null,
    context_share_of_prompt_pct: promptChars ? +((contextChars / promptChars) * 100).toFixed(1) : null,
    retries,
    retries_resend_full_source: retriesResendFullSource,
  };
}

/** Lượt gọi không dùng tool nhưng có 2 request HTTP 200: request đầu bị bỏ phí. */
function doubleRequestWaste(calls, http) {
  const ok = http.filter((h) => h.status === 200 && h.usage);
  const total = ok.reduce((a, h) => a + h.usage.promptTokenCount + h.usage.candidatesTokenCount, 0);
  let noToolCalls = 0, doubled = 0, wasted = 0;
  for (const c of calls.filter((x) => x.usage && !(x.tools ?? []).length)) {
    noToolCalls++;
    const inside = ok.filter((h) => h.at >= c.at && h.at <= c.at + c.ms);
    if (inside.length === 2) {
      doubled++;
      wasted += inside[0].usage.promptTokenCount + inside[0].usage.candidatesTokenCount;
    }
  }
  return {
    http_total_tokens: total,
    no_tool_calls: noToolCalls,
    double_request_calls: doubled,
    wasted_tokens: wasted,
    wasted_share_pct: total ? +((wasted / total) * 100).toFixed(1) : 0,
  };
}

const args = process.argv.slice(2);
let jsonOut = null;
if (args[0] === "--json") {
  jsonOut = args[1];
  args.splice(0, 2);
}
if (args.length === 0) {
  console.error("Usage: node experiments/RAG/tools/ragMetrics.mjs [--json out.json] <runDir> ...");
  process.exit(1);
}

const rows = [];
for (const dir of args) {
  const run = readJson(path.join(dir, "run.json"));
  const result = readJson(path.join(dir, "result.json"));
  const calls = readRows(path.join(dir, "calls.jsonl"));
  const http = readRows(path.join(dir, "http.jsonl"));
  const row = { run: path.basename(dir), mode: run.mode, ...docMetrics(result), ...doubleRequestWaste(calls, http) };
  if (run.mode === "node") Object.assign(row, graphLookupMetrics(dir, run, result, calls));
  rows.push(row);
  console.log(JSON.stringify(row));
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 2) + "\n");
