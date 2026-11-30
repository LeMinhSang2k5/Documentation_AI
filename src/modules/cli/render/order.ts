import type { LocalJobResult } from "../../../types/index.js";
import { DocGroup, type DocPlace, type JobDocument } from "../types.js";
import { slug } from "../utils.js";

/**
 * Xếp tài liệu từ ngoài vào trong:
 *   1. overview.md (outline cả dự án), cũng là tài liệu hiện ra khi mở trang; README.md ngay sau
 *   2. tài liệu theo thư mục / file, xếp như cây: cha trước con (src -> src/components -> src/components/auth)
 *   3. tài liệu theo chức năng ("Feature: Auth"...), không gắn với một thư mục nào, xếp sau cùng
 * Pipeline ghi path phẳng ("modules/src_components.md"), nên tìm lại thư mục thật bằng cách
 * so slug với các thư mục / file trong code_map.
 */
export class DocumentOrder {
  /** slug -> thư mục hoặc file thật trong code_map */
  private readonly places = new Map<string, string>();

  constructor(private readonly job: LocalJobResult) {
    for (const node of job.code_map) {
      const parts = node.file_path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const place = parts.slice(0, i).join("/");
        if (!this.places.has(slug(place))) this.places.set(slug(place), place);
      }
    }
  }

  /** Tài liệu đã xếp (danh sách bên trái và content dùng chung thứ tự này). */
  sorted(): JobDocument[] {
    return this.job.documents
      .map((doc) => ({ doc, ...this.locate(doc.path) }))
      .sort((a, b) => a.group - b.group || DocumentOrder.byTree(a.place, b.place) || a.doc.path.localeCompare(b.doc.path))
      .map(({ doc }) => doc);
  }

  /** Vị trí của một tài liệu: nhóm + đường dẫn trong cây. */
  locate(path: string): DocPlace {
    const name = (path.split("/").pop() || path).toLowerCase();
    if (name === "overview.md") return { group: DocGroup.Overview, place: [] };
    if (name === "readme.md") return { group: DocGroup.Overview, place: ["readme"] }; // giới thiệu dự án, ngay sau overview

    const inner = path.replace(/^modules\//, "").replace(/\.md$/i, "");
    if (inner.includes("/")) return { group: DocGroup.Folder, place: inner.split("/") }; // path đã có cấu trúc thật

    const found = this.places.get(slug(inner.replace(/_part\d+$/, ""))); // "src_components_part2" -> "src/components"
    return found ? { group: DocGroup.Folder, place: found.split("/") } : { group: DocGroup.Feature, place: [inner] };
  }

  /** So như duyệt cây: cùng cấp thì theo tên, thư mục cha đứng trước thư mục con. */
  private static byTree(a: string[], b: string[]): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const diff = (a[i] ?? "").localeCompare(b[i] ?? "");
      if (diff) return diff;
    }
    return a.length - b.length;
  }
}
