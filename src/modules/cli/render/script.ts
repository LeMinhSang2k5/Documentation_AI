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

      // ---------- 2. chỉ hiện tài liệu đang chọn (theo #doc_id trên URL) ----------
      function show(id) {
        const target = docs.find((d) => d.dataset.doc === id) ?? docs[0]; // không có / sai # -> tài liệu đầu tiên
        if (!target) return;
        docs.forEach((d) => (d.hidden = d !== target));
        links.forEach((a) => a.toggleAttribute("aria-current", a.hash === "#" + target.dataset.doc));
        scrollTo({ top: 0, behavior: "instant" }); // đọc từ đầu tài liệu
        draw(target); // vẽ sơ đồ của tài liệu đang xem trước
      }

      // bấm tên file trong sidebar -> đổi # -> hiện đúng tài liệu (nút back / forward cũng chạy)
      addEventListener("hashchange", () => show(location.hash.slice(1)));
      show(location.hash.slice(1));
      updateMetric();

      // vẽ nốt sơ đồ của các tài liệu khác ở nền: số liệu "Sơ đồ vẽ được" đủ, chuyển file thấy ngay
      for (const doc of docs) await draw(doc);
    </script>`;
