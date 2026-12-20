// Các đoạn HTML của trang preview.
// Chữ thường phải escape trước khi truyền vào; riêng markdown là HTML do marked sinh ra.
import { CLIENT_SCRIPT } from "./script.js";

export const HTML = {
  // css nằm cạnh index.html (thư mục preview/ của job), chỉ có chế độ tối
  head: `
    <meta name="color-scheme" content="dark">
    <link rel="stylesheet" href="style.css">`,

  // sidebar: tên dự án GitHub (hoặc job_id) + thông tin job + ô tìm kiếm + cây thư mục gập/mở
  sidebar: (title: string, meta: string, files: string, totalDocs = 0) => `
    <aside id="sidebar">
      <h1>${title}</h1>
      ${meta}
      <div class="sidebar-tools">
        <input id="doc-search" type="search" placeholder="Tìm hàm, file... (/)" aria-label="Tìm nhanh tài liệu" autocomplete="off">
        <div class="tree-actions">
          <span id="search-count" class="search-count">${totalDocs > 0 ? `${totalDocs} tài liệu` : ""}</span>
          <button type="button" class="tree-btn" data-tree-action="expand">Mở hết</button>
          <button type="button" class="tree-btn" data-tree-action="collapse">Gập hết</button>
        </div>
      </div>
      <nav aria-label="Tài liệu trong job"><ul class="files">${files}</ul></nav>
    </aside>`,
  // tên dự án kiểu GitHub: "owner/" nhạt + "repo" đậm, bấm mở repo
  repo: (url: string, owner: string, name: string) =>
    `<a href="${url}" target="_blank" rel="noopener"><span class="owner">${owner}/</span>${name}</a>`,
  meta: (text: string) => `<p class="meta">${text}</p>`,
  // chỉ hiện tên file (path đầy đủ đã có ở đầu mỗi tài liệu); rê chuột vẫn xem được path qua title
  file: (id: string, name: string, path: string, searchText = "") =>
    `<li class="tree-file" data-search="${searchText || path.toLowerCase()}"><a href="#${id}" title="${path}">${name}</a></li>`,
  // nút thư mục gập/mở trong cây sidebar
  folder: (name: string, count: number, childrenHtml: string, open = false) =>
    `<li class="tree-folder"><details class="tree-dir"${open ? " open" : ""}><summary><span class="dir-name" title="${name}">${name}</span><span class="dir-count">${count}</span></summary><ul class="tree-list">${childrenHtml}</ul></details></li>`,

  // phần top của content: các nhóm số liệu
  top: (groups: string) => `<header id="top">${groups}</header>`,
  stats: (title: string, items: string, note = "", badge = "") => `
    <section class="stats">
      <h2>${title}${badge}</h2>
      ${items ? `<dl>${items}</dl>` : ""}
      ${note ? `<p class="note">${note}</p>` : ""}
    </section>`,
  // nhãn nhỏ cạnh tiêu đề nhóm, rê chuột xem giải thích
  badge: (text: string, hint: string) => ` <span class="badge" title="${hint}">${text}</span>`,
  // nhóm badge công nghệ (ngôn ngữ chính, ngôn ngữ, frameworks) cùng hàng với các nhóm số liệu ở #top
  techRow: (title: string, tags: string) => `
    <section class="stats tech-stack">
      <h2>${title}</h2>
      <div class="tech-tags">${tags}</div>
    </section>`,
  techTag: (label: string, kind: "primary" | "lang" | "framework") =>
    `<span class="tech-tag tech-tag--${kind}">${label}</span>`,
  // bảng đặc tả Key-Value (doc.specs) của từng tài liệu
  specs: (rows: string) => `
    <section class="specs" aria-label="Đặc tả kỹ thuật">
      <table class="specs-table">
        <thead><tr><th>Đặc tả</th><th>Chi tiết</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </section>`,
  specRow: (key: string, valueHtml: string) =>
    `<tr><th scope="row">${key}</th><td>${valueHtml}</td></tr>`,
  // một ô số liệu; bad = tô đỏ khi có vấn đề; id để script cập nhật
  stat: (label: string, value: string, bad = false, id = "") => `
    <div class="stat${bad ? " bad" : ""}"${id ? ` id="${id}"` : ""}><dt title="${label}">${label}</dt><dd>${value}</dd></div>`,

  docs: (docs: string) => `<main id="docs">${docs}</main>`,

  // hidden: chỉ tài liệu đang chọn được hiện (script đổi theo # trên URL).
  // dùng data-doc thay cho id: trình duyệt không tự nhảy tới #..., chỉ script xử lý
  doc: (
    id: string,
    title: string,
    path: string,
    markdown: string,
    diagram: string,
    sources: string,
    hidden: boolean,
    specs = "",
    relations = ""
  ) => `
    <section class="doc" data-doc="${id}"${hidden ? " hidden" : ""}>
      <p class="path">${path}</p>
      <h2 class="title">${title}</h2>
      ${relations}
      ${specs}
      <article>${markdown}</article>
      ${diagram}
      ${sources}
    </section>`,

  // khối nhảy chéo giữa các hàm liên quan (Calls -> / <- Called by)
  relations: (groupsHtml: string) => `
    <section class="relations" aria-label="Hàm liên quan">
      ${groupsHtml}
    </section>`,
  relationGroup: (label: string, chipsHtml: string) => `
    <div class="rel-group"><span class="rel-label">${label}</span><div class="rel-chips">${chipsHtml}</div></div>`,
  relationChipLink: (docId: string, name: string, hint: string) =>
    `<a class="rel-chip" href="#${docId}" title="${hint}"><code>${name}</code></a>`,
  relationChipStatic: (name: string, hint: string) =>
    `<span class="rel-chip rel-chip--static" title="${hint}"><code>${name}</code></span>`,

  // sơ đồ + nút mở trên mermaid.live (để xem / sửa / kiểm tra cú pháp, kể cả khi sơ đồ lỗi)
  diagram: (code: string, liveUrl: string) => `
      <figure class="diagram">
        <div class="diagram-tools"><a class="button" href="${liveUrl}" target="_blank" rel="noopener">Mở trên mermaid.live ↗</a></div>
        <pre class="mermaid">${code}</pre>
      </figure>`,

  // bảng mã nguồn của tài liệu (source_node_ids + code_map), đóng sẵn
  sources: (count: number, rows: string) => `
    <details class="sources">
      <summary>Mã nguồn liên quan (${count})</summary>
      <table>
        <thead><tr><th>Hàm / lớp</th><th>File</th><th class="num">Dòng</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </details>`,
  sourceRow: (name: string, file: string, lines: string) =>
    `<tr><td><code>${name}</code></td><td class="file">${file}</td><td class="num">${lines}</td></tr>`,
  sourceMissing: (id: string) =>
    `<tr class="missing"><td><code>${id}</code></td><td colspan="2">Không có trong code_map</td></tr>`,

  // script cuối trang: chỉ hiện tài liệu đang chọn + vẽ sơ đồ
  script: CLIENT_SCRIPT,
};
