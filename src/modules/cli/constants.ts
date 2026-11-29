// Hằng số của module CLI: đường dẫn, chỗ chèn trong file mẫu, file web đi kèm.
import { createRequire } from "node:module";

/** Thư mục chứa các job: data/jobs/<job_id>/result.json */
export const DATA_DIR = "data/jobs";

/** Tên file kết quả của một job. */
export const RESULT_FILE = "result.json";

/** Số liệu thực nghiệm, nằm cạnh result.json. */
export const METRICS_FILE = "metrics.json";

/** Thư mục chứa trang preview, nằm cạnh file json (data/jobs/<job_id>/preview/). */
export const PREVIEW_DIR = "preview";

/** File mẫu của trang preview (khung HTML có các chỗ chèn). */
export const TEMPLATE = new URL("./assets/index.html", import.meta.url);

/** Chỗ chèn trong file mẫu. */
export const SLOTS = {
  sidebar: '<aside id="sidebar"></aside>',
  top: '<header id="top"></header>',
  docs: '<main id="docs"></main>',
} as const;

/** File web chép vào thư mục preview/ của mỗi job (để mở được cả khi offline). */
const require = createRequire(import.meta.url);
export const ASSETS: Record<string, URL | string> = {
  "style.css": new URL("./assets/style.css", import.meta.url),
  "mermaid.min.js": require.resolve("mermaid/dist/mermaid.min.js"),
};
