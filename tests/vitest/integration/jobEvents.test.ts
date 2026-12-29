import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobQueue } from "../../../src/api/jobQueue.js";
import { createApp } from "../../../src/index.js";
import type { ApiKeyStore } from "../../../src/storage/apiKeyStore.js";
import { SupabaseJobStore, type JobStore } from "../../../src/storage/jobStore.js";
import type { JobProgress, PortalUserRole } from "../../../src/types/index.js";
import {
  closeJobEventStreams,
  publishJobProgress,
  publishJobRecord,
} from "../../../src/utils/jobEventBus.js";

const PROGRESS = {
  percent: 40,
  stage: "generating",
  message: "Đang sinh tài liệu",
  completed_steps: 2,
  total_steps: 5,
  elapsed_seconds: 7,
} as unknown as JobProgress;

const ROLES: Record<string, PortalUserRole> = { admin: "admin", alice: "developer", bob: "viewer" };

describe("GET /api/v1/portal/events", () => {
  let server: http.Server;
  let base: string;
  const controllers: AbortController[] = [];

  beforeEach(async () => {
    const apiKeyStore = {
      ensureProfile: async (id: string) => profile(id),
      findActiveByHash: async () => null,
    } as unknown as ApiKeyStore;
    const app = createApp({} as JobStore, { enqueue: () => undefined } as JobQueue, {
      apiKeyStore,
      verifyPortalJwt: async (token) =>
        ROLES[token] ? { id: token, email: `${token}@example.test` } : null,
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const c of controllers.splice(0)) c.abort();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function profile(id: string) {
    return { user_id: id, email: `${id}@example.test`, role: ROLES[id], is_active: true };
  }

  /** Mở stream và trả về hàm đọc toàn bộ nội dung nhận được đến lúc điều kiện đúng. */
  async function open(user: string) {
    const controller = new AbortController();
    controllers.push(controller);
    const res = await fetch(`${base}/api/v1/portal/events`, {
      headers: { Authorization: `Bearer ${user}`, "Accept-Encoding": "gzip" },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const state = { text: "", ended: false };
    void (async () => {
      const decoder = new TextDecoder();
      const reader = res.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        state.text += decoder.decode(value, { stream: true });
      }
      state.ended = true;
    })().catch(() => undefined);
    await expect.poll(() => state.text).toContain(": connected");
    return state;
  }

  const events = (text: string) =>
    [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);

  it("từ chối khi không có JWT hợp lệ", async () => {
    const res = await fetch(`${base}/api/v1/portal/events`, {
      headers: { Authorization: "Bearer nobody" },
    });
    expect(res.status).toBe(401);
  });

  it("chủ job và admin nhận sự kiện, người khác không nhận gì", async () => {
    const [admin, alice, bob] = await Promise.all([open("admin"), open("alice"), open("bob")]);

    publishJobRecord({ job_id: "j1", status: "processing", metadata: { owner_user_id: "alice" } });
    publishJobProgress("j1", PROGRESS);
    publishJobRecord({ job_id: "j1", status: "done", metadata: { owner_user_id: "alice" } });
    // Mốc để biết stream của bob đã nhận hết những gì được phép
    publishJobRecord({ job_id: "j2", status: "failed", metadata: { owner_user_id: "bob" } });

    await expect.poll(() => events(bob.text).length).toBeGreaterThan(0);
    await expect.poll(() => events(admin.text).length).toBe(4);
    expect(events(bob.text)).toEqual([{ job_id: "j2", status: "failed", progress: null }]);
    expect(events(alice.text)).toEqual([
      { job_id: "j1", status: "processing", progress: null },
      { job_id: "j1", status: "processing", progress: PROGRESS },
      { job_id: "j1", status: "done", progress: null },
    ]);
    // Không để lộ chủ sở hữu ra ngoài
    expect(admin.text).not.toContain("alice");
  });

  it("job không có chủ chỉ admin thấy, và tiến độ đến sau khi job xong bị bỏ qua", async () => {
    const [admin, alice] = await Promise.all([open("admin"), open("alice")]);
    publishJobRecord({ job_id: "j3", status: "processing", metadata: {} });
    publishJobRecord({ job_id: "j3", status: "done", metadata: {} });
    publishJobProgress("j3", PROGRESS);
    publishJobRecord({ job_id: "j4", status: "done", metadata: { owner_user_id: "alice" } });

    await expect.poll(() => events(alice.text).length).toBe(1);
    await expect.poll(() => events(admin.text).length).toBe(3);
    expect(events(admin.text).map((e) => [e.job_id, e.status])).toEqual([
      ["j3", "processing"],
      ["j3", "done"],
      ["j4", "done"],
    ]);
  });

  it("đóng stream khi server tắt để không phải chờ hết thời hạn", async () => {
    const alice = await open("alice");
    closeJobEventStreams();
    await expect.poll(() => alice.ended).toBe(true);
  });

  it("SupabaseJobStore phát sự kiện sau khi ghi DB, và không phát khi ghi lỗi", async () => {
    const alice = await open("alice");
    let failing = false;
    const row = { job_id: "j5", status: "done", metadata: { owner_user_id: "alice" } };
    const single = async () =>
      failing ? { data: null, error: { message: "down" } } : { data: row, error: null };
    const client = {
      from: () => ({ update: () => ({ eq: () => ({ select: () => ({ single }) }) }) }),
    } as unknown as SupabaseClient;
    const store = new SupabaseJobStore(client);

    failing = true;
    await expect(store.update("j5", { status: "done" })).rejects.toThrow("down");
    failing = false;
    await store.update("j5", { status: "done" });

    await expect.poll(() => events(alice.text).length).toBe(1);
    expect(events(alice.text)[0]).toEqual({ job_id: "j5", status: "done", progress: null });
  });
});
