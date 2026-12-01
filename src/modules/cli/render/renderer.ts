import { readFile } from "node:fs/promises";
import { marked } from "marked";
import type { LocalJobResult } from "../../../types/index.js";
import { SLOTS, TEMPLATE } from "../constants.js";
import { TemplateSlotError } from "../errors.js";
import type { JobMetrics, PageRenderer } from "../types.js";
import { escape, mermaidLiveUrl } from "../utils.js";
import { DocumentOrder } from "./order.js";
import {
  renderExperiment,
  renderJobStats,
  renderMeta,
  renderSources,
  renderSpecs,
  renderTechStack,
  renderTitle,
} from "./sections.js";
import { HTML } from "./templates.js";

/** Render một job (+ metrics.json nếu có) thành trang HTML, dựa trên file mẫu assets/index.html. */
export class PreviewRenderer implements PageRenderer {
  constructor(private readonly template: URL | string = TEMPLATE) {}

  async render(job: LocalJobResult, metrics: JobMetrics | null = null): Promise<string> {
    const nodes = new Map(job.code_map.map((n) => [n.node_id, n]));

    // xếp tài liệu theo cấu trúc, từ ngoài vào trong (danh sách bên trái và content cùng một thứ tự)
    const ordered = new DocumentOrder(job).sorted();

    const files = ordered
      .map((doc) => HTML.file(escape(doc.doc_id), escape(doc.path.split("/").pop() || doc.path), escape(doc.path)))
      .join("");

    const docs = ordered
      .map((doc, i) =>
        HTML.doc(
          escape(doc.doc_id),
          escape(doc.title),
          escape(doc.path),
          marked.parse(doc.markdown, { async: false }),
          doc.mermaid_diagram ? HTML.diagram(escape(doc.mermaid_diagram), mermaidLiveUrl(doc.mermaid_diagram)) : "",
          renderSources(doc.source_node_ids, nodes),
          i > 0, // mặc định hiện tài liệu đầu tiên
          renderSpecs(doc.specs),
        ),
      )
      .join("\n");

    const top = HTML.top(renderJobStats(job, nodes) + renderExperiment(metrics) + renderTechStack(metrics, job));
    const title = renderTitle(job, metrics);
    const meta = renderMeta(job, metrics, title !== escape(job.job_id));

    const template = await this.loadTemplate();
    return template
      .replace("</head>", () => `${HTML.head}</head>`) // css vào <head>
      .replace(SLOTS.sidebar, () => HTML.sidebar(title, meta, files)) // tên dự án + thông tin job + danh sách tài liệu
      .replace(SLOTS.top, () => top) // số liệu ở đầu content
      .replace(SLOTS.docs, () => HTML.docs(docs)) // các tài liệu
      .replace("</body>", () => `${HTML.script}</body>`); // script cuối <body>
  }

  /** Đọc file mẫu; thiếu chỗ chèn thì báo lỗi thay vì ra trang trống. */
  private async loadTemplate(): Promise<string> {
    const template = await readFile(this.template, "utf8");
    for (const slot of Object.values(SLOTS)) {
      if (!template.includes(slot)) throw new TemplateSlotError(slot);
    }
    return template;
  }
}
