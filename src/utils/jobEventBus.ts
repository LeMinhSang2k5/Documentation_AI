import { EventEmitter } from "node:events";
import type { JobProgress, JobRecord } from "../types/index.js";

/** Thay đổi nhỏ gọn của một job, đủ để giao diện biết cần cập nhật gì (không kèm tài liệu hay code_map). */
export interface JobEvent {
  job_id: string;
  status: JobRecord["status"];
  progress: JobProgress | null;
}

/** Sự kiện nội bộ kèm chủ sở hữu để lọc quyền; `ownerUserId` không được gửi ra client. */
export interface OwnedJobEvent {
  event: JobEvent;
  ownerUserId: string | null;
}

const emitter = new EventEmitter();
// Mỗi tab portal đang mở là một listener nên không giới hạn số lượng
emitter.setMaxListeners(0);

/** Chủ sở hữu của các job đang chạy, vì tiến độ trong hàng đợi chỉ biết `job_id`. */
const runningOwners = new Map<string, string | null>();

/** Gọi sau khi đã ghi DB thành công, để client nạp lại là thấy ngay trạng thái mới. */
export function publishJobRecord(
  job: Pick<JobRecord, "job_id" | "status" | "owner_user_id" | "metadata">
): void {
  const ownerUserId =
    job.owner_user_id ?? (job.metadata?.owner_user_id as string | undefined) ?? null;
  if (job.status === "processing") runningOwners.set(job.job_id, ownerUserId);
  else runningOwners.delete(job.job_id);
  emitter.emit("job", {
    event: { job_id: job.job_id, status: job.status, progress: null },
    ownerUserId,
  } satisfies OwnedJobEvent);
}

/** Bỏ qua job không còn chạy, để tiến độ đến muộn không làm job đã xong hiện lại là đang chạy. */
export function publishJobProgress(jobId: string, progress: JobProgress): void {
  const ownerUserId = runningOwners.get(jobId);
  if (ownerUserId === undefined) return;
  emitter.emit("job", {
    event: { job_id: jobId, status: "processing", progress },
    ownerUserId,
  } satisfies OwnedJobEvent);
}

/** Đăng ký nhận sự kiện job; `onClose` được gọi khi server sắp tắt. Trả về hàm hủy đăng ký. */
export function subscribeJobEvents(handlers: {
  onJob: (event: OwnedJobEvent) => void;
  onClose: () => void;
}): () => void {
  emitter.on("job", handlers.onJob);
  emitter.on("close", handlers.onClose);
  return () => {
    emitter.off("job", handlers.onJob);
    emitter.off("close", handlers.onClose);
  };
}

/** Đóng mọi kết nối đang nghe, nếu không mỗi tab đang mở sẽ bắt server chờ hết thời hạn mới tắt được. */
export function closeJobEventStreams(): void {
  emitter.emit("close");
}
