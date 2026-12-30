import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeIncrementalOverviewDiffSummary,
  LLMClient,
  patchOverviewDocumentWithSelfCheck,
  validateFinalJobOutput,
} from "../../../../src/ai_harness/index.js";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
import { SupabaseJobStore } from "../../../../src/storage/jobStore.js";
import type {
  AnalyzeRequest,
  CodeMapNode,
  DocItem,
  JobRecord,
} from "../../../../src/types/index.js";

const mockCloneGithubRepository = vi.fn();
const mockIsCommitAncestor = vi.fn();

vi.mock("../../../../src/utils/gitClient.js", async () => {
  const actual = await vi.importActual<typeof import("../../../../src/utils/gitClient.js")>(
    "../../../../src/utils/gitClient.js"
  );
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
    isCommitAncestor: (...args: unknown[]) => mockIsCommitAncestor(...args),
  };
});

import { TreeSitterJobQueue } from "../../../../src/api/jobQueue.js";

function createInMemorySupabaseMock() {
  const rows = new Map<string, JobRecord>();
  const client = {
    from(_table: string) {
      return {
        insert(payload: Omit<JobRecord, "created_at" | "updated_at">) {
          return {
            select(_cols: string) {
              return {
                async single() {
                  const now = new Date().toISOString();
                  const record: JobRecord = { ...payload, created_at: now, updated_at: now };
                  rows.set(payload.job_id, structuredClone(record));
                  return { data: structuredClone(record), error: null };
                },
              };
            },
          };
        },
        select(_cols: string) {
          return {
            eq(col: string, val: string) {
              return {
                async maybeSingle() {
                  const found = col === "job_id" ? (rows.get(val) ?? null) : null;
                  return { data: found ? structuredClone(found) : null, error: null };
                },
                order(_orderCol: string, _opts?: { ascending?: boolean }) {
                  return {
                    async limit(n: number) {
                      const matched = [...rows.values()]
                        .filter((r) => (r as unknown as Record<string, unknown>)[col] === val)
                        .sort((a, b) => b.created_at.localeCompare(a.created_at))
                        .slice(0, n)
                        .map((r) => structuredClone(r));
                      return { data: matched, error: null };
                    },
                  };
                },
              };
            },
          };
        },
        update(patch: Partial<JobRecord>) {
          return {
            eq(col: string, val: string) {
              return {
                select(_cols: string) {
                  return {
                    async single() {
                      const existing = col === "job_id" ? rows.get(val) : undefined;
                      if (!existing) return { data: null, error: { message: "Not found" } };
                      const updated: JobRecord = {
                        ...existing,
                        ...patch,
                        updated_at: new Date().toISOString(),
                      };
                      rows.set(val, structuredClone(updated));
                      return { data: structuredClone(updated), error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  } as unknown as SupabaseClient;

  return { client, rows };
}

async function waitForTerminal(store: SupabaseJobStore, jobId: string): Promise<JobRecord> {
  for (let i = 0; i < 120; i++) {
    const rec = await store.get(jobId);
    if (rec && rec.status !== "processing") return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

const PREVIOUS_OVERVIEW_DOC: DocItem = {
  doc_id: "doc_overview",
  title: "Kiến trúc tổng quan hệ thống Demo",
  path: "overview.md",
  specs: [
    { key: "Tổng quan hệ thống", value: "Hệ thống gồm phân hệ Auth và Billing." },
    { key: "Thành phần lõi (Core Engine)", value: "Bao gồm `loginUser` ở auth và `chargeOrder` ở billing." },
  ],
  markdown: "## Tổng quan\nHệ thống có `loginUser` và `chargeOrder`.",
  mermaid_diagram: 'flowchart LR\n  Auth["Auth"] --> Billing["Billing"]',
  source_node_ids: ["fn_src_auth_login_user", "fn_src_billing_charge_order"],
};

describe("Đầu việc #5b: Incremental Overview Patch + git merge-base --is-ancestor + commit_timestamp", () => {
  let tmpRoot: string;
  let reposDir: string;
  let fileStorage: LocalFileStorage;

  beforeEach(async () => {
    delete process.env.SKIP_OVERVIEW_ON_DELTA;
    mockCloneGithubRepository.mockReset();
    mockIsCommitAncestor.mockReset();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-inc-overview-"));
    reposDir = path.join(tmpRoot, "repos");
    fileStorage = new LocalFileStorage(tmpRoot);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("phân loại chuẩn addedFiles, modifiedFiles, deletedFiles và skippedChangedFiles", () => {
    const prevNodes: CodeMapNode[] = [
      { node_id: "fn_auth", name: "loginUser", file_path: "src/auth.ts", start_line: 1, end_line: 10, calls: [] },
      { node_id: "fn_bill", name: "chargeOrder", file_path: "src/billing.ts", start_line: 1, end_line: 10, calls: [] },
    ];
    const currNodes: CodeMapNode[] = [
      { node_id: "fn_auth", name: "loginUser", file_path: "src/auth.ts", start_line: 1, end_line: 12, calls: [] },
      { node_id: "fn_notify", name: "sendNotice", file_path: "src/notify.ts", start_line: 1, end_line: 10, calls: [] },
    ];

    const summary = computeIncrementalOverviewDiffSummary({
      baseCommitSha: "1".repeat(40),
      targetCommitSha: "2".repeat(40),
      previousCodeMap: prevNodes,
      currentFullCodeMap: currNodes,
      requestedChangedFiles: [
        "src/auth.ts",
        "src/notify.ts",
        "src/billing.ts",
        "docs/spec.docx",
        "tests/auth.test.ts",
      ],
      skippedChangedFiles: ["docs/spec.docx", "src/billing.ts", "tests/auth.test.ts"],
    });

    expect(summary.addedFiles).toEqual(["src/notify.ts"]);
    expect(summary.modifiedFiles).toEqual(["src/auth.ts"]);
    expect(summary.deletedFiles).toEqual(["src/billing.ts"]);
    expect(summary.skippedChangedFiles).toEqual(["docs/spec.docx", "src/billing.ts", "tests/auth.test.ts"]);
  });

  it("tái sử dụng thẳng overview.md cũ (0 token LLM) khi toàn bộ changed_files là .docx/dataset/tests và khóa chặt source_node_ids", async () => {
    const llm = new LLMClient({ provider: "mock" });
    const generateSpy = vi.spyOn(llm, "generate");

    const fullNodes: CodeMapNode[] = [
      { node_id: "fn_src_auth_login_user", name: "loginUser", file_path: "src/auth.ts", start_line: 1, end_line: 10, calls: [] },
    ];

    const res = await patchOverviewDocumentWithSelfCheck({
      llm,
      repoUrl: "https://github.com/example/demo",
      branch: "main",
      commitSha: "2".repeat(40),
      previousOverviewDoc: PREVIOUS_OVERVIEW_DOC,
      diffSummary: {
        baseCommitSha: "1".repeat(40),
        targetCommitSha: "2".repeat(40),
        addedFiles: [],
        modifiedFiles: [],
        deletedFiles: [],
        skippedChangedFiles: ["dataset/sample.py", "docs/report.docx", "tests/unit.test.ts"],
      },
      changedModuleDocs: [],
      scopedCodeMap: [],
      fullRepoCodeMap: fullNodes,
    });

    expect(res.reusedWithoutLlm).toBe(true);
    expect(res.attemptsUsed).toBe(0);
    expect(res.totalTokens).toBe(0);
    expect(generateSpy).not.toHaveBeenCalled();
    expect(res.document.source_node_ids).toEqual([]);
    expect(res.document.markdown).toContain("loginUser");

    // Xác nhận 100% pass validateFinalJobOutput dù code_map rỗng
    expect(() =>
      validateFinalJobOutput({
        job_id: "doc_job_zero_token",
        status: "done",
        commit_sha: "2".repeat(40),
        code_map: [],
        documents: [res.document],
      })
    ).not.toThrow();
  });

  it("hậu kiểm 2 tầng: cho phép giữ tên hàm của module không đổi trong fullRepoCodeMap, chặn hàm bịa và khóa source_node_ids thuộc scopedCodeMap", async () => {
    const llm = new LLMClient({ provider: "mock" });
    const fullNodes: CodeMapNode[] = [
      { node_id: "fn_src_auth_login_user", name: "loginUser", file_path: "src/auth.ts", start_line: 1, end_line: 10, calls: [] },
      { node_id: "fn_src_notify_send_notice", name: "sendNotice", file_path: "src/notify.ts", start_line: 1, end_line: 12, calls: ["fn_src_auth_login_user"] },
    ];
    const scopedNodes = [fullNodes[1]!];

    // Lượt 1 cố tình bịa hàm `GhostService.fake()` và gắn source_node_ids ngoài phạm vi -> phải retry
    // Lượt 2 sửa sạch: nhắc cả `loginUser` (từ fullRepoCodeMap) lẫn `sendNotice`, nhưng source_node_ids chỉ có `fn_src_notify_send_notice`
    const generateSpy = vi
      .spyOn(llm, "generate")
      .mockResolvedValueOnce({
        rawText: JSON.stringify({
          title: "Kiến trúc cập nhật",
          specs: [{ key: "Tổng quan", value: "Gọi `GhostService.fake()`" }],
          markdown: "## Tổng quan\nCó `loginUser` và `GhostService.fake()`.",
          mermaid_diagram: 'flowchart LR\n  Auth["Auth"] --> Notify["Notify"]',
          source_node_ids: ["fn_src_auth_login_user"],
        }),
        provider: "mock",
        model: "mock-v1",
        latencyMs: 5,
        usage: { promptTokens: 50, completionTokens: 40, totalTokens: 90 },
      })
      .mockResolvedValueOnce({
        rawText: JSON.stringify({
          title: "Kiến trúc tổng quan hệ thống Demo (đã cập nhật Notify)",
          specs: [
            { key: "Tổng quan hệ thống", value: "Gồm Auth (`loginUser`) và phân hệ mới Notify (`sendNotice`)." },
          ],
          markdown: "## Tổng quan\nGiữ nguyên `loginUser` và bổ sung `sendNotice`, đã gỡ bỏ Billing.",
          mermaid_diagram: 'flowchart LR\n  Auth["Auth"] --> Notify["Notify"]',
          source_node_ids: ["fn_src_notify_send_notice"],
        }),
        provider: "mock",
        model: "mock-v1",
        latencyMs: 5,
        usage: { promptTokens: 60, completionTokens: 50, totalTokens: 110 },
      });

    const res = await patchOverviewDocumentWithSelfCheck({
      llm,
      repoUrl: "https://github.com/example/demo",
      branch: "main",
      commitSha: "2".repeat(40),
      previousOverviewDoc: PREVIOUS_OVERVIEW_DOC,
      diffSummary: {
        baseCommitSha: "1".repeat(40),
        targetCommitSha: "2".repeat(40),
        addedFiles: ["src/notify.ts"],
        modifiedFiles: [],
        deletedFiles: ["src/billing.ts"],
        skippedChangedFiles: ["src/billing.ts"],
      },
      changedModuleDocs: [
        {
          doc_id: "doc_notify",
          title: "Notify Service",
          path: "functions/src/notify.ts/sendNotice.md",
          markdown: "Gửi thông báo.",
          mermaid_diagram: null,
          source_node_ids: ["fn_src_notify_send_notice"],
        },
      ],
      scopedCodeMap: scopedNodes,
      fullRepoCodeMap: fullNodes,
      maxRetries: 2,
    });

    expect(generateSpy).toHaveBeenCalledTimes(2);
    expect(res.usedFallback).toBe(false);
    expect(res.reusedWithoutLlm).toBe(false);
    expect(res.attemptsUsed).toBe(2);
    expect(res.document.markdown).toContain("loginUser");
    expect(res.document.markdown).toContain("sendNotice");
    expect(res.document.source_node_ids).toEqual(["fn_src_notify_send_notice"]);

    expect(() =>
      validateFinalJobOutput({
        job_id: "doc_job_patch_ok",
        status: "done",
        commit_sha: "2".repeat(40),
        code_map: scopedNodes,
        documents: [res.document],
      })
    ).not.toThrow();
  });

  it("chạy E2E qua TreeSitterJobQueue: forward abc1->abc2 dùng llm_incremental_patch; reverse out-of-order abc2->abc1 KHÔNG patch ngược và giữ abc2 là mốc mới nhất", async () => {
    const { client } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, fileStorage);
    const queue = new TreeSitterJobQueue(jobStore, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      interDocDelayMs: 0,
    });

    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    const sha3 = "3".repeat(40);

    // Tạo job baseline full ở commit sha1 (2026-12-20)
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, dir: string) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "auth.ts"),
        "export function loginUser(id: string) { return id.trim(); }\n"
      );
      return {
        repoDir: dir,
        branch: "main",
        commitSha: sha1,
        commitTimestamp: "2026-12-20T10:00:00.000Z",
      };
    });

    const jBase = "doc_job_base_sha1";
    const basePayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/order-test",
      branch: "main",
      commit_sha: sha1,
      changed_files: [],
      granularity: "node",
    };
    await jobStore.create({
      job_id: jBase,
      repo_url: basePayload.repo_url,
      branch: basePayload.branch,
      commit_sha: sha1,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });
    queue.enqueue(jBase, basePayload);
    const baseDone = await waitForTerminal(jobStore, jBase);
    expect(baseDone.status).toBe("done");
    expect(baseDone.metadata.commit_timestamp).toBe("2026-12-20T10:00:00.000Z");

    // Chạy delta forward sha1 -> sha2 (isCommitAncestor = true, thêm src/notify.ts)
    mockIsCommitAncestor.mockResolvedValueOnce(true);
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, dir: string) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "auth.ts"),
        "export function loginUser(id: string) { return id.trim(); }\n"
      );
      await fs.writeFile(
        path.join(dir, "src", "notify.ts"),
        "export function sendNotice(msg: string) { return msg.toUpperCase(); }\n"
      );
      return {
        repoDir: dir,
        branch: "main",
        commitSha: sha2,
        commitTimestamp: "2026-12-25T10:00:00.000Z",
      };
    });

    const jForward = "doc_job_delta_forward";
    const forwardPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/order-test",
      branch: "main",
      commit_sha: sha2,
      changed_files: ["src/notify.ts"],
      granularity: "node",
    };
    await jobStore.create({
      job_id: jForward,
      repo_url: forwardPayload.repo_url,
      branch: forwardPayload.branch,
      commit_sha: sha2,
      changed_files: forwardPayload.changed_files,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });
    queue.enqueue(jForward, forwardPayload);
    const forwardDone = await waitForTerminal(jobStore, jForward);
    expect(forwardDone.status).toBe("done");
    expect(forwardDone.metadata.overview_mode).toBe("llm_incremental_patch");
    expect(forwardDone.metadata.overview_base_commit).toBe(sha1);
    expect(forwardDone.metadata.commit_timestamp).toBe("2026-12-25T10:00:00.000Z");

    // Giả lập thêm 1 job full ở sha2 (mới hơn: 2026-12-25), rồi chạy lại commit CŨ sha3 (2026-12-10, out-of-order!)
    const jFullSha2 = "doc_job_full_sha2";
    await jobStore.create({
      job_id: jFullSha2,
      repo_url: basePayload.repo_url,
      branch: "main",
      commit_sha: sha2,
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: baseDone.code_map,
      documents: baseDone.documents,
      metadata: {
        doc_granularity: "node",
        resolved_branch: "main",
        commit_timestamp: "2026-12-25T10:00:00.000Z",
      },
      error: null,
    });

    // Reverse / Out-of-order: sha2 KHÔNG phải tổ tiên của sha3 -> isCommitAncestor = false
    mockIsCommitAncestor.mockResolvedValueOnce(false);
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, dir: string) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "auth.ts"),
        "export function loginUser(id: string) { return id; }\n"
      );
      return {
        repoDir: dir,
        branch: "main",
        commitSha: sha3,
        commitTimestamp: "2026-12-10T10:00:00.000Z",
      };
    });

    const jReverse = "doc_job_delta_reverse";
    const reversePayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/order-test",
      branch: "main",
      commit_sha: sha3,
      changed_files: ["src/auth.ts"],
      granularity: "node",
    };
    await jobStore.create({
      job_id: jReverse,
      repo_url: reversePayload.repo_url,
      branch: reversePayload.branch,
      commit_sha: sha3,
      changed_files: reversePayload.changed_files,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });
    queue.enqueue(jReverse, reversePayload);
    const reverseDone = await waitForTerminal(jobStore, jReverse);
    expect(reverseDone.status).toBe("done");
    expect(reverseDone.metadata.overview_mode).toBe("llm_bottom_up");
    expect(reverseDone.metadata.overview_base_commit).toBeUndefined();

    // Kể cả khi chạy thêm 1 full job cho commit cũ sha3 sau sha2, findLatestDoneJob vẫn phải chọn sha2 (commit_timestamp mới hơn)!
    await jobStore.create({
      job_id: "doc_job_full_old_sha3",
      repo_url: basePayload.repo_url,
      branch: "main",
      commit_sha: sha3,
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: baseDone.code_map,
      documents: baseDone.documents,
      metadata: {
        doc_granularity: "node",
        resolved_branch: "main",
        commit_timestamp: "2026-12-10T10:00:00.000Z",
      },
      error: null,
    });
    const latestMain = await jobStore.findLatestDoneJob(basePayload.repo_url, "node", "main");
    expect(latestMain?.commit_sha).toBe(sha2);
    // Đổi sang branch khác không tồn tại -> không lấy nhầm mốc của "main"
    const latestOther = await jobStore.findLatestDoneJob(basePayload.repo_url, "node", "feature-x");
    expect(latestOther).toBeNull();
  });

  it("chạy delta trên CÙNG commit với job full-repo đã xong -> tái sử dụng thẳng overview.md toàn dự án (0 token, không thu hẹp overview)", async () => {
    const { client } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, fileStorage);
    const queue = new TreeSitterJobQueue(jobStore, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      allowMockFallback: true,
      interDocDelayMs: 0,
      docGranularity: "node",
    });

    const sameSha = "a".repeat(40);
    const repoUrl = "https://github.com/example/same-commit-repo";

    // Job nền full-repo đã hoàn tất tại commit `sameSha` với overview đầy đủ toàn dự án
    const fullRepoOverview: DocItem = {
      doc_id: "doc_overview",
      title: "Kiến trúc toàn dự án SameCommitRepo (181 files)",
      path: "overview.md",
      specs: [
        { key: "Tổng quan hệ thống", value: "Kiến trúc đầy đủ gồm Auth, Billing và Membership." },
      ],
      markdown: "## Tổng quan\nHệ thống đầy đủ gồm Auth, Billing và Membership.",
      mermaid_diagram: 'flowchart LR\n  Auth["Auth"] --> Billing["Billing"]',
      source_node_ids: ["fn_src_auth_login_user"],
    };

    await jobStore.create({
      job_id: "doc_job_full_same_sha",
      repo_url: repoUrl,
      branch: "main",
      commit_sha: sameSha,
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: [
        {
          node_id: "fn_src_auth_login_user",
          name: "loginUser",
          file_path: "src/auth.ts",
          start_line: 1,
          end_line: 10,
          calls: [],
        },
        {
          node_id: "fn_src_billing_charge",
          name: "charge",
          file_path: "src/billing.ts",
          start_line: 1,
          end_line: 10,
          calls: [],
        },
      ],
      documents: [fullRepoOverview],
      metadata: {
        doc_granularity: "node",
        resolved_branch: "main",
        commit_timestamp: "2026-12-28T10:00:00.000Z",
        overview_module_edges_count: 14,
      },
      error: null,
    });

    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, dir: string) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "auth.ts"),
        "export function loginUser(id: string) { return id; }\n"
      );
      await fs.writeFile(
        path.join(dir, "src", "billing.ts"),
        "export function charge(amount: number) { return amount * 2; }\n"
      );
      return {
        repoDir: dir,
        branch: "main",
        commitSha: sameSha,
        commitTimestamp: "2026-12-28T10:00:00.000Z",
      };
    });

    const deltaJobId = "doc_job_delta_same_sha";
    const deltaPayload: AnalyzeRequest = {
      repo_url: repoUrl,
      branch: "main",
      commit_sha: sameSha,
      changed_files: ["src/billing.ts"],
      granularity: "node",
    };
    await jobStore.create({
      job_id: deltaJobId,
      repo_url: repoUrl,
      branch: "main",
      commit_sha: sameSha,
      changed_files: deltaPayload.changed_files,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });

    queue.enqueue(deltaJobId, deltaPayload);
    const done = await waitForTerminal(jobStore, deltaJobId);

    expect(done.status).toBe("done");
    expect(done.metadata.overview_mode).toBe("reused_previous_overview");
    expect(done.metadata.overview_base_commit).toBe(sameSha);
    expect(done.metadata.overview_module_edges_count).toBe(14);
    // Không cần gọi isCommitAncestor vì cùng 1 commit SHA
    expect(mockIsCommitAncestor).not.toHaveBeenCalled();

    const overviewDoc = (done.documents ?? []).find((d) => d.doc_id === "doc_overview");
    expect(overviewDoc?.title).toBe("Kiến trúc toàn dự án SameCommitRepo (181 files)");
    expect(overviewDoc?.markdown).toContain("Auth, Billing và Membership");
    // source_node_ids phải được khóa trong scopedCodeMap (chỉ chứa node của src/billing.ts) để pass validateFinalJobOutput
    const codeMapIds = new Set((done.code_map ?? []).map((n) => n.node_id));
    expect(overviewDoc?.source_node_ids.every((id) => codeMapIds.has(id))).toBe(true);
  });
});
