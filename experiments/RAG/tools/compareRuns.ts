/**
 * Đo lại các lượt chạy của runBenchmark.ts bằng CÙNG MỘT bộ kiểm tra cho cả module và node
 * (số tự báo cáo của pipeline tính khác nhau giữa 2 chế độ nên không so trực tiếp được).
 *
 * npx tsx experiments/RAG/tools/compareRuns.ts --out summary.json <runDir> [<runDir> ...]
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { kiem_tra_cu_phap_so_do_chuan, stripMarkdownFence } from "../../../src/ai_harness/tools/checkMermaid.js";
import { verifyDocument } from "../../../src/ai_harness/verifier.js";
import { analyzeRepositoryToCodeMap } from "../../../src/parser/index.js";
import type { DocItem, LocalJobResult } from "../../../src/types/index.js";

/** Hợp đồng GET /jobs/:job_id (status=done) với Nhóm 2.2; strict để bắt cả trường lạ. */
const Contract = z.strictObject({
  job_id: z.string().min(1),
  status: z.literal("done"),
  commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
  code_map: z.array(
    z.strictObject({
      node_id: z.string().min(1),
      name: z.string(),
      file_path: z.string(),
      start_line: z.number().int(),
      end_line: z.number().int(),
      calls: z.array(z.string()),
    })
  ),
  documents: z.array(
    z.strictObject({
      doc_id: z.string().min(1),
      title: z.string().min(1),
      path: z.string().endsWith(".md"),
      specs: z.array(z.strictObject({ key: z.string(), value: z.string() })).optional(),
      markdown: z.string().min(1),
      mermaid_diagram: z.string().nullable(),
      source_node_ids: z.array(z.string()),
    })
  ),
});

interface HttpRow {
  ms: number;
  status?: number;
  blocked?: string;
  model_version?: string;
  usage?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}
interface CallRow {
  mode: string;
  target?: string;
  attempt?: number;
  requested_nodes?: string[];
  prompt: string;
  raw?: string;
  error?: string;
  usage?: { promptTokens: number; completionTokens: number };
  tools?: Array<{ name: string; args: { node_id?: string; node_ids?: string[] } }>;
}
type Draft = Pick<DocItem, "markdown" | "mermaid_diagram" | "source_node_ids" | "specs">;

const jsonl = <T>(file: string): T[] =>
  fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
const pct = (a: number, b: number): number | null => (b ? Number(((a / b) * 100).toFixed(2)) : null);
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const textOf = (d: Draft): string =>
  [d.markdown, ...(d.specs ?? []).map((s) => `${s.key}: ${s.value}`)].join("\n");

async function measure(runDir: string) {
  const read = <T>(f: string): T => JSON.parse(fs.readFileSync(path.join(runDir, f), "utf8")) as T;
  const run = read<Record<string, unknown> & { mode: string; job_id: string; status: string; wall_ms: number }>("run.json");
  const http = jsonl<HttpRow>(path.join(runDir, "http.jsonl"));
  const calls = jsonl<CallRow>(path.join(runDir, "calls.jsonl"));
  const gem = http.filter((h) => !h.blocked && h.status !== undefined); // bỏ dòng ghi chú (blocked, transport_retry)
  const cost = {
    llm_calls: calls.length,
    http_requests: gem.length,
    http_429: gem.filter((h) => h.status === 429).length,
    http_503: gem.filter((h) => h.status === 503).length,
    http_timeout_or_network: gem.filter((h) => h.status === 0).length,
    models_served: [...new Set(gem.map((h) => h.model_version).filter(Boolean))],
    prompt_tokens: sum(gem.map((h) => h.usage?.promptTokenCount ?? 0)),
    cached_prompt_tokens: sum(gem.map((h) => h.usage?.cachedContentTokenCount ?? 0)),
    completion_tokens: sum(gem.map((h) => h.usage?.candidatesTokenCount ?? 0)),
    thought_tokens: sum(gem.map((h) => h.usage?.thoughtsTokenCount ?? 0)),
    wall_seconds: Math.round(run.wall_ms / 1000),
    llm_busy_seconds: Math.round(sum(gem.map((h) => h.ms)) / 1000),
  };
  if (run.status !== "done") return { run: path.basename(runDir), ...run, cost };

  const result = read<LocalJobResult>("result.json");
  const repoDir = path.join(runDir, "repos", run.job_id);
  const { parsedFiles, fullCodeMap } = await analyzeRepositoryToCodeMap(repoDir, []);
  // Cùng 1 nguồn đối chiếu cho cả 2 chế độ: toàn bộ file mà parser đã đọc
  const allSource = parsedFiles.map((f) => fs.readFileSync(path.join(repoDir, f.file_path), "utf8")).join("\n");

  const check = async (docs: Draft[]) => {
    let referenced = 0;
    const fake: string[] = [];
    let docsWithFake = 0;
    let diagrams = 0;
    let validDiagrams = 0;
    for (const d of docs) {
      const diagram = d.mermaid_diagram ? stripMarkdownFence(d.mermaid_diagram) : null;
      if (diagram) {
        diagrams += 1;
        if ((await kiem_tra_cu_phap_so_do_chuan(diagram)).valid) validDiagrams += 1;
      }
      const v = verifyDocument(d, fullCodeMap, fullCodeMap, allSource, { valid: true, errors: [], mermaidLiveUrl: "" });
      referenced += v.referencedSymbolCount;
      fake.push(...v.hallucinatedSymbols);
      if (v.hallucinatedSymbols.length) docsWithFake += 1;
    }
    return {
      docs: docs.length,
      referenced_symbols: referenced,
      hallucinated_symbols: fake.length,
      hallucination_percent: pct(fake.length, referenced),
      hallucinated_list: fake,
      docs_with_hallucination: docsWithFake,
      real_diagrams: diagrams,
      valid_diagrams: validDiagrams,
      valid_diagram_percent: pct(validDiagrams, diagrams),
    };
  };

  const content = result.documents.filter((d) => d.doc_id !== "doc_overview");
  const ids = new Set(result.code_map.map((n) => n.node_id));
  const claimed = new Set(content.flatMap((d) => d.source_node_ids));
  // "Có nhắc tên": tên hàm xuất hiện nguyên văn trong chính tài liệu nhận là bao phủ nó
  const named = result.code_map.filter((n) => {
    const short = n.name.split(".").pop() ?? n.name;
    return content.some((d) => d.source_node_ids.includes(n.node_id) && `${d.title}\n${textOf(d)}`.includes(short));
  });

  // Bản nháp đầu tiên (trước mọi lần retry), đọc lại từ phản hồi thô của LLM
  const drafts: Draft[] = [];
  let unparsableFirstDrafts = 0;
  for (const c of calls.filter((x) => x.target !== "overview.md" && (x.attempt ?? 0) === 0)) {
    try {
      const json = JSON.parse(stripMarkdownFence((c.raw ?? "").trim().replace(/^```json\s*|```\s*$/g, ""))) as
        | Draft
        | { items: Array<Draft & { node_id: string }> };
      if ("items" in json) drafts.push(...json.items.map((i) => ({ ...i, source_node_ids: [i.node_id] })));
      else drafts.push(json);
    } catch {
      unparsableFirstDrafts += 1;
    }
  }

  const batchFirst = new Map<string, number>();
  let currentBatch: string[] = [];
  const retries: Array<{ target?: string; attempt: number; batch_nodes: number; retried_nodes: number; prompt_tokens?: number; completion_tokens?: number; first_prompt_tokens?: number; first_completion_tokens?: number }> = [];
  let firstUsage: CallRow["usage"];
  for (const c of calls.filter((x) => x.mode === "node_batch")) {
    if (c.attempt === 0) {
      currentBatch = c.requested_nodes ?? [];
      batchFirst.set(currentBatch.join(), currentBatch.length);
      firstUsage = c.usage;
    } else {
      retries.push({
        target: c.target,
        attempt: c.attempt ?? 0,
        batch_nodes: currentBatch.length,
        retried_nodes: c.requested_nodes?.length ?? 0,
        prompt_tokens: c.usage?.promptTokens,
        completion_tokens: c.usage?.completionTokens,
        first_prompt_tokens: firstUsage?.promptTokens,
        first_completion_tokens: firstUsage?.completionTokens,
      });
    }
  }

  const tools: Record<string, number> = {};
  let nodeReads = 0;
  const readIds = new Set<string>();
  let readsAlreadyInPrompt = 0;
  for (const c of calls) {
    for (const t of c.tools ?? []) {
      tools[t.name] = (tools[t.name] ?? 0) + 1;
      if (t.name !== "doc_ma_nguon_ham") continue;
      for (const id of t.args.node_ids ?? (t.args.node_id ? [t.args.node_id] : [])) {
        nodeReads += 1;
        readIds.add(id);
        if (c.requested_nodes?.includes(id)) readsAlreadyInPrompt += 1;
      }
    }
  }

  const api = read<unknown>("api-response.json");
  const parsed = Contract.safeParse(api);
  const paths = result.documents.map((d) => d.path);
  return {
    run: path.basename(runDir),
    ...run,
    frameworks: read<{ frameworks: string[] }>("metrics.json").frameworks,
    coverage: {
      code_map_nodes: ids.size,
      documents: result.documents.length,
      content_documents: content.length,
      claimed_nodes: claimed.size,
      claimed_percent: pct([...claimed].filter((id) => ids.has(id)).length, ids.size),
      named_nodes: named.length,
      named_percent: pct(named.length, ids.size),
      not_claimed: [...ids].filter((id) => !claimed.has(id)),
      invalid_source_node_ids: result.documents.flatMap((d) => d.source_node_ids).filter((id) => !ids.has(id)).length,
      content_chars: sum(content.map((d) => textOf(d).length)),
      chars_per_code_map_node: Math.round(sum(content.map((d) => textOf(d).length)) / ids.size),
      static_fallback_docs: content.filter((d) => d.markdown.includes("- **Phụ thuộc:** ") && d.markdown.includes("- **Tệp nguồn:** ")).length,
    },
    first_draft: { ...(await check(drafts)), unparsable_calls: unparsableFirstDrafts },
    final: await check(content),
    cost,
    tools: { by_name: tools, node_source_reads: nodeReads, distinct_nodes_read: readIds.size, reads_already_in_prompt: readsAlreadyInPrompt },
    node_batches: run.mode === "node" ? { batches: batchFirst.size, retries } : undefined,
    contract: {
      schema_ok: parsed.success,
      schema_issues: parsed.success ? [] : parsed.error.issues.slice(0, 5),
      api_equals_result_json: JSON.stringify(api) === JSON.stringify(result),
      markdown_with_mermaid_fence: result.documents.filter((d) => /```mermaid/i.test(d.markdown)).length,
      duplicate_doc_ids: result.documents.length - new Set(result.documents.map((d) => d.doc_id)).size,
      duplicate_paths: paths.length - new Set(paths).size,
    },
  };
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
if (!values.out || positionals.length === 0) throw new Error("Cần --out <file> và ít nhất 1 thư mục lượt chạy");
const rows = [];
for (const dir of positionals) rows.push(await measure(path.resolve(dir)));
fs.writeFileSync(values.out, JSON.stringify(rows, null, 2));
console.log(`Đã ghi ${rows.length} lượt vào ${values.out}`);
