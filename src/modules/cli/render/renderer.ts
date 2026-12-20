import { readFile } from "node:fs/promises";
import { marked } from "marked";
import type { LocalJobResult } from "../../../types/index.js";
import { SLOTS, TEMPLATE } from "../constants.js";
import { TemplateSlotError } from "../errors.js";
import type { JobMetrics, PageRenderer } from "../types.js";
import { escape, mermaidLiveUrl, sanitizeHtml } from "../utils.js";
import { DocumentOrder } from "./order.js";
import {
  renderExperiment,
  renderJobStats,
  renderMeta,
  renderRelations,
  renderSidebarTree,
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

    // xếp tài liệu theo cấu trúc, từ ngoài vào trong (sidebar cây thư mục & content cùng thứ tự)
    const ordered = new DocumentOrder(job).sorted();

    // Xây ánh xạ node_id -> doc_id (ưu tiên doc 1-1 chế độ node, fallback sang doc module chứa node đó)
    const nodeToDocId = new Map<string, string>();
    for (const doc of ordered) {
      if (doc.path === "overview.md") continue;
      if (doc.source_node_ids.length === 1) {
        nodeToDocId.set(doc.source_node_ids[0]!, doc.doc_id);
      }
    }
    for (const doc of ordered) {
      if (doc.path === "overview.md") continue;
      for (const id of doc.source_node_ids) {
        if (!nodeToDocId.has(id)) {
          nodeToDocId.set(id, doc.doc_id);
        }
      }
    }

    // Xây đồ thị ngược calledBy (hàm nào đang gọi tới node_id này)
    const calledByMap = new Map<string, string[]>();
    for (const node of job.code_map) {
      for (const targetId of node.calls) {
        if (targetId === node.node_id || !nodes.has(targetId)) continue;
        const list = calledByMap.get(targetId) ?? [];
        if (!list.includes(node.node_id)) {
          list.push(node.node_id);
        }
        calledByMap.set(targetId, list);
      }
    }

    const files = renderSidebarTree(ordered);

    const docs = ordered
      .map((doc, i) =>
        HTML.doc(
          escape(doc.doc_id),
          escape(doc.title),
          escape(doc.path),
          sanitizeHtml(marked.parse(doc.markdown, { async: false })),
          doc.mermaid_diagram ? HTML.diagram(escape(doc.mermaid_diagram), mermaidLiveUrl(doc.mermaid_diagram)) : "",
          renderSources(doc.source_node_ids, nodes, nodeToDocId, doc.doc_id),
          i > 0, // mặc định hiện tài liệu đầu tiên
          renderSpecs(doc.specs),
          renderRelations(doc, nodes, calledByMap, nodeToDocId),
        ),
      )
      .join("\n");

    const top = HTML.top(renderJobStats(job, nodes) + renderExperiment(metrics) + renderTechStack(metrics, job));
    const title = renderTitle(job, metrics);
    const meta = renderMeta(job, metrics, title !== escape(job.job_id));

    const template = await this.loadTemplate();
    return template
      .replace("</head>", () => `${HTML.head}</head>`) // css vào <head>
      .replace(SLOTS.sidebar, () => HTML.sidebar(title, meta, files, ordered.length)) // tên dự án + tìm kiếm + cây thư mục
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
