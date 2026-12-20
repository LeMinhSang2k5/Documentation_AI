// Script chạy trên trình duyệt, chèn vào cuối <body> của trang preview
// (mermaid.min.js nằm cạnh index.html):
//   1. vẽ sơ đồ mermaid, đếm số sơ đồ vẽ được cho ô "Sơ đồ vẽ được"
//   2. chỉ hiện tài liệu đang chọn (theo #doc_id trên URL)
export const CLIENT_SCRIPT = `
    <script src="mermaid.min.js"></script>
    <script type="module">
      const links = [...document.querySelectorAll(".files a")];
      const docs = [...document.querySelectorAll(".doc")];

      // ---------- 1. vẽ sơ đồ mermaid ----------
      // (pre.mermaid bị ẩn bằng css tới khi có data-ready, để không thấy mã thô nháy rồi biến thành sơ đồ)
      const metric = document.getElementById("metric-diagrams");
      const total = document.querySelectorAll("pre.mermaid").length;
      let ok = 0;
      let done = 0;
      let nextId = 0; // mỗi sơ đồ một id riêng (trùng id thì mermaid vẽ đè nhau)

      if (window.mermaid) {
        // màu sơ đồ lấy từ biến CSS (style.css) để cùng bảng màu với trang
        const css = getComputedStyle(document.documentElement);
        const v = (name) => css.getPropertyValue(name).trim();
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: true,
            fontFamily: getComputedStyle(document.body).fontFamily,
            fontSize: "14px",
            background: v("--bg"),
            primaryColor: v("--bg-raised"),
            primaryTextColor: v("--fg"),
            primaryBorderColor: v("--border-strong"),
            secondaryColor: v("--bg-raised"),
            tertiaryColor: v("--bg"),
            lineColor: v("--fg-muted"),
            textColor: v("--fg"),
          },
        });
      }

      // cập nhật ô "Sơ đồ vẽ được" ở phần top
      function updateMetric() {
        if (!metric) return;
        const dd = metric.querySelector("dd");
        if (!window.mermaid) dd.textContent = "không tải được mermaid";
        else dd.textContent = (done < total ? "…" : ok) + "/" + total;
        metric.classList.toggle("bad", !window.mermaid || (done === total && ok < total));
      }

      // vẽ các sơ đồ chưa vẽ trong một tài liệu
      async function draw(doc) {
        for (const pre of doc.querySelectorAll("pre.mermaid:not([data-state])")) {
          pre.dataset.state = "drawing"; // đánh dấu trước để không vẽ trùng
          if (window.mermaid) {
            const id = "diagram-" + nextId++;
            try {
              const { svg } = await mermaid.render(id, pre.textContent);
              pre.innerHTML = svg;
              ok++;
            } catch {
              // sơ đồ lỗi: báo rõ, giữ mã gốc để đọc / sửa
              document.getElementById("d" + id)?.remove(); // mermaid để lại khung lỗi ở cuối trang
              pre.classList.add("failed");
              pre.insertAdjacentHTML("beforebegin", '<p class="diagram-error">Sơ đồ lỗi: không vẽ được. Bên dưới là mã gốc.</p>');
            }
          }
          pre.dataset.ready = "";
          done++;
          updateMetric();
        }
      }

      // ---------- 2. chỉ hiện tài liệu đang chọn (theo #doc_id trên URL) + tự mở nhánh cây sidebar ----------
      const treeDirs = [...document.querySelectorAll("details.tree-dir")];
      const fileItems = [...document.querySelectorAll(".tree-file")];
      const searchInput = document.getElementById("doc-search");
      const searchCount = document.getElementById("search-count");

      function revealActiveLink(link) {
        if (!link) return;
        let parent = link.parentElement;
        while (parent && parent.id !== "sidebar") {
          if (parent.tagName === "DETAILS") parent.open = true;
          parent = parent.parentElement;
        }
        link.scrollIntoView({ block: "nearest" });
      }

      function show(id) {
        const target = docs.find((d) => d.dataset.doc === id) ?? docs[0]; // không có / sai # -> tài liệu đầu tiên
        if (!target) return;
        docs.forEach((d) => (d.hidden = d !== target));
        let activeLink = null;
        links.forEach((a) => {
          const isCurrent = a.hash === "#" + target.dataset.doc;
          a.toggleAttribute("aria-current", isCurrent);
          if (isCurrent) activeLink = a;
        });
        revealActiveLink(activeLink);
        scrollTo({ top: 0, behavior: "instant" }); // đọc từ đầu tài liệu
        draw(target); // vẽ sơ đồ của tài liệu đang xem trước
      }

      // ---------- 3. tìm kiếm nhanh & nút mở hết / gập hết cây thư mục ----------
      function filterTree(rawQuery) {
        const q = (rawQuery || "").trim().toLowerCase();
        let matched = 0;

        for (const li of fileItems) {
          const hay = li.dataset.search || li.textContent.toLowerCase();
          const hit = !q || hay.includes(q);
          li.hidden = !hit;
          if (hit) matched += 1;
        }

        // Duyệt từ trong ra ngoài để ẩn thư mục không có file khớp và tự mở thư mục có kết quả
        const folders = [...document.querySelectorAll("li.tree-folder")].reverse();
        for (const folder of folders) {
          const hasVisible = Boolean(folder.querySelector(".tree-file:not([hidden])"));
          folder.hidden = !hasVisible;
          const details = folder.querySelector(":scope > details.tree-dir");
          if (details && q && hasVisible) {
            details.open = true;
          }
        }

        if (searchCount) {
          searchCount.textContent = q
            ? matched + "/" + fileItems.length + " kết quả"
            : fileItems.length + " tài liệu";
        }
      }

      if (searchInput) {
        searchInput.addEventListener("input", () => filterTree(searchInput.value));
        searchInput.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            searchInput.value = "";
            filterTree("");
            searchInput.blur();
          }
        });
      }

      // Phím tắt "/" mở nhanh ô tìm kiếm giống GitHub / VS Code
      addEventListener("keydown", (e) => {
        if (
          e.key === "/" &&
          searchInput &&
          document.activeElement !== searchInput &&
          !(document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName))
        ) {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
      });

      document.querySelectorAll("[data-tree-action]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const open = btn.dataset.treeAction === "expand";
          treeDirs.forEach((d) => (d.open = open));
        });
      });

      // bấm tên file trong sidebar hoặc chip hàm liên quan -> đổi # -> hiện đúng tài liệu (nút back / forward cũng chạy)
      addEventListener("hashchange", () => show(location.hash.slice(1)));
      show(location.hash.slice(1));
      updateMetric();

      // vẽ nốt sơ đồ của các tài liệu khác ở nền: số liệu "Sơ đồ vẽ được" đủ, chuyển file thấy ngay
      for (const doc of docs) await draw(doc);
    </script>`;
