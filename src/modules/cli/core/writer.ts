import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ASSETS, PREVIEW_DIR } from "../constants.js";
import type { PreviewSink } from "../types.js";

/** Ghi trang preview ra đĩa: index.html + các file web đi kèm (style.css, mermaid.min.js). */
export class PreviewWriter implements PreviewSink {
  constructor(private readonly assets: Record<string, URL | string> = ASSETS) {}

  /** Thư mục ghi preview: luôn là preview/ nằm cạnh file json (với job: data/jobs/<job_id>/preview/). */
  outDir(file: string): string {
    return path.join(path.dirname(file), PREVIEW_DIR);
  }

  /** Ghi index.html + chép file web vào cùng thư mục, trả về đường dẫn index.html. */
  async write(dir: string, html: string): Promise<string> {
    await mkdir(dir, { recursive: true });
    const out = path.join(dir, "index.html");
    await writeFile(out, html, "utf8");
    for (const [name, src] of Object.entries(this.assets)) await copyFile(src, path.join(dir, name));
    return out;
  }
}
