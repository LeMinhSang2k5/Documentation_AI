# Báo cáo so sánh DOC_GRANULARITY=module và DOC_GRANULARITY=node (đo lại trên `main` sau PR #26–#30)

> **Dự án:** Code Documentation Generator — Nhóm 2.1<br>
> **Phạm vi:** Đo hai chế độ sinh tài liệu trên `main` tại `634d661` (đã merge PR #26–#30), so với ba lần đo trước trên `921b63b` (PR #26), `8b15cb6` và `93e1cdd`<br>
> **Kiểm thử, đo đạc và trình bày:** Phat Hiep Le<br>
> **Thời gian đo:** 21/12/2026<br>
> **Bản đo trên `93e1cdd`:** [history/BAO_CAO_DAY_DU.md](history/BAO_CAO_DAY_DU.md). **Giải thích code từ 06/12 tới `634d661`:** [GIAI_THICH_CODE.md](GIAI_THICH_CODE.md)

## 1. Kết luận chính

**Sau PR #26–#30, `node` rẻ thêm một chút và ít lỗi hơn. Phần lớn lợi ích đến từ việc sửa Mermaid bằng code. Bốn lỗi còn treo ở PR #26 đã được sửa. Việc còn lại: xử lý Mermaid sai cấu trúc, đưa `fallback_docs_count` ra API, và đo riêng hai tính năng mới (chạy song song, tái dùng tài liệu).**

| Câu hỏi | Kết quả đo được |
| :--- | :--- |
| `main` thay đổi `node` thế nào so với PR #26? | Tổng token giảm 8,2% trên TodoAppCloud và 2,2% trên monorepo. Số retry trên Todo giảm từ 15,5 xuống 8,5 mỗi lượt. Độ phủ vẫn 100%. |
| Giờ `node` tốn hơn `module` bao nhiêu? | Trên TodoAppCloud `node` tốn hơn 8%. Trên monorepo `node` ít hơn 39%. Ở PR #26 là −3% và −47%: `module` giảm nhiều hơn `node`. |
| `module` có thay đổi không? | Có. Token giảm 17,5% (Todo) và 15,5% (monorepo), chủ yếu vì bước tự sửa Mermaid cũng chạy ở `module`, nên AI ít phải gọi công cụ kiểm tra sơ đồ. |
| Có bịa tên hàm không? | Bản cuối của cả 8 lượt không có tên bịa. |
| Sơ đồ Mermaid thì sao? | Sơ đồ bắt buộc bị bỏ giảm từ **10/256** xuống **6/256**, tất cả ở Todo. Pipeline báo 89,5% sơ đồ của `node` trên Todo đúng ngay lượt đầu (PR #26: 81,9%). |
| Có phá hợp đồng với Nhóm 2.2 không? | Không. Cả 8 lượt đều đúng schema, và kết quả qua API giống hệt `result.json`. |
| Các lỗi lần trước đã sửa chưa? | 4 lỗi còn treo ở PR #26 đã được sửa: tài liệu có tên bịa sau retry, trùng `path`, đếm sai `hallucinatedAfterRetry`, ngưỡng 429 (50% → 20%). Lỗi Mermaid đỡ nhiều nhưng chưa hết (mục 7). |

---

## 2. Code đã thay đổi gì

Có 4 lần đo. Phần giải thích chi tiết nằm trong [GIAI_THICH_CODE.md](GIAI_THICH_CODE.md).

| Code | Thời điểm | Nội dung chính |
| :--- | :--- | :--- |
| `93e1cdd` | 06/12 | PR #19 tạo chế độ `node`: chia lô theo thứ tự Tô-pô, Graph-Lookup và Partial Retry |
| `8b15cb6` | 09/12 | Sau các merge #21–#24: tối ưu prompt v3 cho `module`, `promptGuard`, cờ `require_mermaid`, gom lô từ dưới lên, ghép tiền tố route |
| `921b63b` | 10/12 | PR #26 (KAN-25): bỏ gọi Gemini hai lần, Partial Retry chỉ gửi hàm còn lỗi, kiểm tra `summary`, tính đúng tỷ lệ Mermaid |
| **`634d661`** | 20/12 | **`main` sau khi merge PR #26–#30** |

**PR #27–#30 thay đổi những gì (phần ảnh hưởng tới RAG)**

| Thay đổi | Commit | Có trong lần đo này? |
| :--- | :--- | :--- |
| `autoFixMermaidSyntax`: tự bọc nháy nhãn flowchart có `():/,<>&;{}[]"` và đổi tên nút `end`, không tốn token. Chạy ở cả `node`, `module` và overview | `ddadf08` | **Có** |
| Ngưỡng báo lỗi 429 hạ từ 50% xuống **20%** số hàm | `ddadf08` | Có (không gặp 429) |
| Tách cụm quá lớn trong overview theo thư mục cấp 2 (`extractSubsystemBucketKey`) | `ddadf08` | Có |
| Prompt `node` tách thành `node_batch_core_prompt.txt` (2.559 ký tự) và `node_batch_short_prompt.txt` (800 ký tự) | `ddadf08`, `0f1f12b` | **Có** |
| Hết retry mà tài liệu vẫn có tên bịa hoặc rò prompt thì thay bằng tài liệu tĩnh (`buildStaticFallbackNodeDoc`) | `4572cde` (PR #29) | Có |
| `hallucinatedCount` tách riêng tài liệu và `summary`; chỉ đếm những gì thật sự được lưu | `4572cde` | Có |
| `buildUniqueNodeDocPaths`: thêm hậu tố `_L<dòng>` khi hai hàm trùng `path` | `4572cde` | Có (2 repo test không bị trùng) |
| `truncated_nodes_count`: báo số hàm bị cắt khi vượt `MAX_AI_NODE_BATCHES` | `4572cde` | Có (= 0) |
| Nhận diện framework bỏ qua `examples/`, `fixtures/`, `tests/`, `docs/`... | `4572cde` | Có, nhưng 2 repo test không có các thư mục này |
| Chạy song song các lô cùng tầng Tô-pô (`NODE_BATCH_CONCURRENCY`, 1–5, mặc định 1), tự hạ về 1 khi gặp 429 | `7b22be1` | **Không** (đặt = 1) |
| Tái dùng tài liệu cũ khi commit đổi (`planIncrementalNodeReuse`, mặc định bật) | `084e952` | **Không** (tắt) |
| Cache job theo commit (`git ls-remote`), `granularity` theo từng request | `1466266` | **Không** (tắt bằng `DISABLE_JOB_CACHE`) |
| Thêm Groq, OpenRouter và tự chuyển nhà cung cấp khi lỗi | `0c1cf8e` | **Không** (chặn, chỉ dùng Gemini) |
| `progress` trong `GET /jobs/:id`, ETag 304, giảm truy vấn Supabase, Docker, `/health`, graceful shutdown | `5d857b4`, `c8dc03c`, `b056d46`, `4572cde`, `8ab6d98` | Không ảnh hưởng token |

PR #31 (KAN-29: gzip, dọn dữ liệu cũ, tối ưu parser) đang mở và không thuộc phần RAG, nên chưa đo.

---

## 3. Cách đo

| Yếu tố cố định | Giá trị |
| :--- | :--- |
| Phiên bản code | `634d661` cho cả hai chế độ |
| Model | `gemini-3.5-flash-lite`, đã kiểm tra trên từng phản hồi |
| Temperature | `0` |
| Nghỉ giữa các lượt gọi | `AI_INTER_DOC_DELAY_MS=8000` |
| Repo fullstack | `LeMinhSang2k5/TodoAppCloud` @ `58629bb3d8713716511c1c59263c3f8c86816474` (46 file, 188 hàm) |
| Repo monorepo | `cording12/next-fast-turbo` @ `0b135d79b59a1b347ad3659924f09564cb7b24b7` (99 hàm) |
| Tính năng mới bị tắt | `DISABLE_JOB_CACHE=true`, `ENABLE_AUTO_INCREMENTAL_REUSE=false`, `NODE_BATCH_CONCURRENCY=1`, `LLM_FALLBACK_PROVIDERS` rỗng; request tới Groq/OpenRouter bị chặn (0 request bị chặn trong cả 8 lượt) |

Cách chạy giống các lần trước:

- Mỗi lượt đi qua HTTP API thật: `POST /analyze` rồi `GET /jobs/:job_id`.
- Không ghi gì vào Supabase (dùng `JobStore` trong RAM).
- Công cụ đo chặn việc tự chuyển sang model dự phòng, nên mọi lượt dùng cùng một model.
- 3 key `GEMINI_API_KEY1/2/3` trong `.env` của repo, 3 lane song song, mỗi lane một key.

**Các lượt đã chạy:** 2 repo × 2 chế độ × 2 lượt, từ 13:52 đến 14:21. **Cả 8 lượt hợp lệ ngay từ lần chạy đầu:** 0 tài liệu khung mẫu, 0 lỗi 429, đúng model.

**Gemini vẫn quá tải nhưng nhẹ hơn** (0–46 lỗi 503 mỗi lượt; PR #26 là 4–78). Công cụ đo tự chờ rồi gửi lại, khoảng chờ tăng dần 4, 8, 16, 32, 60 giây, tối đa 6 lần, mỗi lần có hạn 45 giây. Request bị 503 không tốn token. Khi so tốc độ nên dùng **thời gian của các request thành công**.

---

## 4. Bảng so sánh định lượng

Số trong bảng là trung bình 2 lượt. Số liệu từng lượt nằm trong [so_lieu.json](so_lieu.json) (`code_634d661`).

### 4.1. Độ phủ và cấu trúc (`634d661`)

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Số tài liệu (gồm overview) | 13 | 189 | 14 | 100 |
| Hàm có trong `source_node_ids` | 55,1% | **100%** | 50,5% | **100%** |
| Số hàm trung bình mỗi tài liệu | 8,9 | 1 | 3,8 | 1 |
| Ký tự trung bình mỗi tài liệu | 2.183 | 655 | 1.657 | 606 |
| `path` trùng | 0 | 0 | 0 | 0 |

Độ phủ không tính trang overview. Độ phủ của `module` ở từng lượt: Todo 54,3% và 55,9%; monorepo 50,5% ở cả hai lượt.

**Qua 4 phiên bản code**

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | :--- | :--- | :--- | :--- |
| Độ phủ (`93e1cdd` → `8b15cb6` → `921b63b` → `634d661`) | 58,8% → 52,9% → 51,6% → **55,1%** | 100% (cả 4) | 56,1% → 51,0% → 50,5% → **50,5%** | 100% (cả 4) |
| Ký tự trung bình mỗi tài liệu | 3.861 → 2.172 → 2.191 → 2.183 | 686 → 690 → 606 → **655** | 3.001 → 1.540 → 1.559 → 1.657 | 645 → 559 → 583 → **606** |

### 4.2. Chống ảo giác và sơ đồ Mermaid

| Chỉ số (đo lại cùng một cách, tổng 2 lượt) | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Tên nghi bịa, bản nháp đầu | 0/191 | 0/814 | 0/130 | 1/430 |
| Tên nghi bịa, bản cuối | **0/163** | **0/814** | **0/118** | **0/428** |
| Sơ đồ hợp lệ, bản nháp thô của AI | 25/26 (96,2%) | 173/214 (80,8%) | 23/26 (88,5%) | 38/46 (82,6%) |
| Sơ đồ hợp lệ, bản cuối | 24/24 | 204/204 | 26/26 | 46/46 |
| Sơ đồ bắt buộc bị bỏ | – | **6/210** | – | **0/46** |

"Bản nháp thô" là sơ đồ AI trả về, trước bước tự sửa. Số pipeline báo (bảng dưới) là sau bước tự sửa.

**Số do pipeline tự báo cáo** (lượt 1 / lượt 2)

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| `hallucinationRatePercent` | 0% / 0% | 0% / 0% | 0% / 0% | 0% / 0% |
| `diagramsChecked` | 13 / 13 | 105 / 105 | 13 / 13 | 23 / 23 |
| `mermaidSuccessBeforePercent` | 100% / 92,31% | **90,48% / 88,57%** | 92,31% / 84,62% | 91,30% / 91,30% |
| `mermaidSuccessAfterPercent` | 100% / 100% | **97,14% / 97,14%** | 100% / 100% | **100% / 100%** |
| `dropped_mermaid_count` | 0 / 0 | 3 / 3 | 0 / 0 | 0 / 0 |

**So với PR #26 (`921b63b`)**

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | :--- | :--- | :--- | :--- |
| `mermaidSuccessBeforePercent` (trung bình) | 84,6% → **96,2%** | 81,9% → **89,5%** | 76,9% → **88,5%** | 93,5% → 91,3% |
| `mermaidSuccessAfterPercent` (trung bình) | 100% → 100% | 96,2% → **97,1%** | 96,2% → **100%** | 95,7% → **100%** |
| Sơ đồ bắt buộc bị bỏ | – | 8 → **6** | – | 2 → **0** |
| Lần retry mỗi lượt | – | 15,5 → **8,5** | – | 2,5 → 3 |

- **Bước tự sửa có tác dụng rõ nhất ở Todo.** Trên Todo, bản nháp thô của AI vẫn đúng khoảng 81% như PR #26. Sau bước tự sửa, tỷ lệ đúng lên 89,5%, nên số lần retry gần như giảm một nửa.
- **Sơ đồ còn bị bỏ** sai cấu trúc chứ không chỉ thiếu nháy. Lỗi gặp trong phản hồi retry: hai nút dính liền trên một dòng (`...tao Date d tu date]LayThu[...`), dấu `{ }` bên trong nút hình `([...])` (`ReturnObj([Return { token, user }])`), và ngoặc chưa đóng. `autoFixMermaidSyntax` cố ý không đoán các lỗi này, để không che lỗi thật.
- **`checkMermaid` báo nhầm ở `module` trên monorepo** (lần trước: `mono-module-2`, tài liệu `demo_goal`) không còn xuất hiện lần này. Lần này cả 26/26 sơ đồ đều hợp lệ.

**Dấu `<` `>` trong code span:** 0 tài liệu bị escape sai ở cả 8 lượt, giữ như PR #26.

### 4.3. Chi phí và hiệu năng (`634d661`)

| Chỉ số | Todo: module | Todo: node | Chênh lệch | Mono: module | Mono: node | Chênh lệch |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lượt gọi LLM (`totalCalls`) | 14,5 | 42 | +190% | 15,5 | 22 | +42% |
| Request thành công tới Gemini | 29,5 | 42 | +42% | 31,5 | 22 | −30% |
| Token đầu vào | 203.265 | 152.752 | −25% | 159.206 | 67.926 | −57% |
| Token đầu ra | 18.249 | 85.930 | +371% | 16.527 | 39.253 | +138% |
| **Tổng token** | **221.514** | **238.682** | **+7,8%** | **175.733** | **107.178** | **−39,0%** |
| Thời gian các request thành công (giây) | 101 | 299 | ×3,0 | 121 | 137 | ×1,1 |
| Thời gian chạy (giây, có thời gian chờ để gửi lại) | 214 | 1.136 | ×5,3 | 282 | 576 | ×2,0 |
| Request HTTP tới Gemini (gồm 503) | 30 | 82,5 | | 35,5 | 43,5 | |
| Trong đó lỗi 503 | 0,5 | 40,5 | | 4 | 21,5 | |
| Lỗi 429 | 0 | 0 | | 0 | 0 | |

**Tổng token qua 4 phiên bản code**

| | `93e1cdd` | `8b15cb6` | `921b63b` | **`634d661`** | `634d661` so với `921b63b` |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Todo: module | 466.411 | 263.676 | 268.443 | **221.514** | **−17,5%** |
| Todo: node | 680.216 | 718.857 | 260.008 | **238.682** | **−8,2%** |
| Mono: module | 281.422 | 169.312 | 207.954 | **175.733** | **−15,5%** |
| Mono: node | 316.348 | 291.458 | 109.569 | **107.178** | −2,2% |
| `node` so với `module`, Todo | +46% | +173% | −3,1% | **+7,8%** | |
| `node` so với `module`, Mono | +12% | +72% | −47,3% | **−39,0%** | |

**Vì sao token giảm so với PR #26:**

| Chỉ số mỗi lượt | Todo node `921b63b` | Todo node `634d661` | Todo module `921b63b` | Todo module `634d661` |
| :--- | ---: | ---: | ---: | ---: |
| Request thành công | 49,5 | **42** | 36 | **29,5** |
| Lần retry (`node`) hoặc lần gọi công cụ kiểm tra sơ đồ (`module`) | 15,5 | **8,5** | 7 (lượt 1) | **3–4** |
| Token đầu vào trung bình mỗi request | 3.446 | 3.637 | 6.883 | 6.890 |

- **Ở `node`:** ít retry hơn nên ít request hơn. Token đầu vào trung bình mỗi request tăng nhẹ vì các request retry (vốn ngắn) giờ ít đi, chứ không phải vì prompt dài hơn. Lượt đầu của mỗi lô vẫn khoảng 10.600 ký tự trên Todo và 7.750 trên monorepo, gần như PR #26.
- **Ở `module`:** token mỗi request gần như giữ nguyên; số request giảm. Bản nháp đầu đúng hơn sau bước tự sửa, nên AI ít phải gọi `kiem_tra_cu_phap_so_do` và ít lượt gọi lại. Độ giảm 15–18% lớn hơn mức PR này nhắm tới, nên một phần có thể là dao động của model. Cần thêm lượt đo để kết luận.
- **`node` vẫn chậm hơn `module`** (×3,0 trên Todo, ×1,1 trên monorepo, theo thời gian các request thành công), vì gọi AI nhiều lần hơn và mỗi lô chờ 8 giây. `NODE_BATCH_CONCURRENCY` > 1 có thể rút ngắn thời gian này nhưng chưa được đo.
- **Quota:** một lượt `node` trên Todo dùng khoảng 42 request thành công, tức khoảng **1/12 quota miễn phí mỗi ngày** (500 request).

---

## 5. Hiệu quả của 4 cơ chế

Bằng chứng "mô phỏng" lấy từ `experiments/RAG/tools/mechanismProbe.ts`, chạy với LLM giả (không gọi mạng) trên TodoAppCloud với code `634d661`. Công cụ này chỉ kiểm tra cơ chế, không đo chất lượng model.

### 5.1. Topological Batching: vẫn đạt 100%

| Thứ tự xử lý | `93e1cdd` (220 lời gọi) | `8b15cb6`, `921b63b`, `634d661` (239 lời gọi) |
| :--- | ---: | ---: |
| Không sắp xếp | 163/220 (74,1%) | 205/239 (85,8%) |
| **Có Topological Batching** | 202/220 (91,8%) | **239/239 (100%)** |

Số lô vẫn là 32 trên Todo và 18 trên monorepo. Từ `7b22be1`, các lô còn được nhóm thành "làn sóng" (wave) theo tầng Tô-pô để có thể chạy song song. Với `NODE_BATCH_CONCURRENCY=1`, thứ tự chạy giống hệt trước.

### 5.2. Graph-Lookup: mọi hàm liên quan đều có sẵn tóm tắt

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Lượt AI gọi công cụ đọc mã nguồn (trung bình) | 11,5 | **0** | 10,5 | **0** |
| Hàm liên quan ngoài lô có sẵn tóm tắt | – | **156/156** | – | **40/40** |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn | – | 82,6–82,8% | – | 68,9–69,3% |
| Tỷ lệ ngữ cảnh Graph-Lookup trong prompt | – | 9,2–9,3% | – | 6,4–6,5% |

Tóm tắt vẫn được kiểm tra tên bịa và rò rỉ prompt trước khi vào cache (từ PR #26). Từ `084e952`, cache này còn có thể được nạp sẵn từ job cũ khi tái dùng tài liệu (`initialSummaryCache`); lần đo này không bật tính năng đó.

### 5.3. Partial Retry: chỉ gửi lại các hàm còn lỗi

| Chỉ số | Todo: node | Mono: node |
| :--- | ---: | ---: |
| Số lần retry trung bình mỗi lượt (`93e1cdd` → `8b15cb6` → `921b63b` → `634d661`) | 15,5 → 9 → 15,5 → **8,5** | 6,5 → 3,5 → 2,5 → **3** |
| Retry gửi lại mã nguồn của toàn bộ lô | **0/17** (PR #26: 1/31) | **0/6** (PR #26: 1/5) |
| Lượt đầu: ký tự prompt / số hàm (trung bình) | 10.613–10.626 / 5,9 | 7.750–7.756 / 5,5 |
| Lượt retry: ký tự prompt / số hàm (trung bình) | 2.821–3.888 / 1,4–2,1 | 2.820–3.256 / 1,3 |
| Lý do retry | Mermaid 28, tên bịa 1 | Tên bịa 3, Mermaid 5 |

Mỗi lần retry chỉ tốn khoảng 1/3 lượt đầu. Trên Todo, gần như mọi lần retry vẫn là do Mermaid (28/29).

**Mô phỏng (1 hàm bị thiếu tài liệu):**

| Chỉ số | `8b15cb6` | `921b63b` | `634d661` |
| :--- | ---: | ---: | ---: |
| Retry gửi lại toàn bộ mã nguồn và ngữ cảnh của lô | 188/188 | 0/188 | **0/188** |
| Prompt tiết kiệm được khi retry | 11,2% | 23,0% | **23,4%** |
| Tiết kiệm tính cả đầu ra | – | 51,8% | **52,2%** |
| 1 item sai schema trong lô 6 hàm: số hàm phải hỏi lại | [6, 6] | [6, 1] | **[6, 1]** |

### 5.4. Monorepo Detection: kết quả không đổi

Danh sách framework phát hiện được ở cả 8 lượt giống các lần trước:

- next-fast-turbo: FastAPI, Next.js, React, Tailwind CSS.
- TodoAppCloud: Express, Mongoose, React, Vite.

PR #29 đã cho `projectDetector` bỏ qua `examples/`, `fixtures/`, `tests/`, `docs/`... Hai repo test không có các thư mục này nên kết quả không đổi; thay đổi được kiểm tra bằng unit test `projectDetector.test.ts`.

---

## 6. Hợp đồng API

| Kiểm tra | module | node |
| :--- | :--- | :--- |
| `GET /jobs/:job_id` đúng schema, không có trường lạ | **PASS** (4/4) | **PASS** (4/4) |
| Kết quả API giống hệt `result.json` | **PASS** | **PASS** |
| `source_node_ids` ⊆ `code_map[].node_id` | **PASS** | **PASS** |
| `doc_id` và `path` không trùng | **PASS** | **PASS** |

Bộ kiểm thử có sẵn của dự án đều đạt khi chạy với LLM mock trên `634d661`: typecheck không lỗi, Vitest 114/114 (17 file), AI Harness 23/23.

**Lưu ý cho Nhóm 2.2:**

- Ở `node`, trang overview đứng **đầu** mảng `documents[]`; ở `module`, nó đứng **cuối**. Nên tìm theo `doc_id = "doc_overview"`.
- Khi hai hàm trùng `path`, `path` có thêm hậu tố `_L<dòng>`. Không nên tự dựng `path` từ tên hàm.
- `GET /jobs/:id` khi job đang chạy có thêm trường `progress`. Khi job `done`, phản hồi có `ETag`; gửi `If-None-Match` sẽ nhận 304.
- `fallback_docs_count`, `dropped_mermaid_count` và `truncated_nodes_count` vẫn **không** có trong `GET /jobs/:id`. Ba trường này chỉ nằm trong `metrics.json` và cột `metadata` trên Supabase.
- Nếu một commit đã có job `done`, server có thể trả lại kết quả cũ (cache theo commit). Muốn luôn chạy mới thì đặt `DISABLE_JOB_CACHE=true` ở server.

Trang preview HTML của từng lượt có thể tạo lại bằng `npm run preview -- generate data/benchmarks/RAG/main-634d661/<lượt>/result.json`. Từ `fed1be6`, preview có cây thư mục, ô tìm kiếm và link "Calls / Called by".

---

## 7. Trạng thái các lỗi

| Ưu tiên | Vấn đề | Trạng thái trên `634d661` | Đề xuất |
| :--- | :--- | :--- | :--- |
| P0 | `node` gọi Gemini hai lần cho một câu trả lời | **Đã sửa** (PR #26). 0 lượt gọi bị gửi 2 request | – |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | **Sửa thêm.** Ngưỡng hạ từ 50% xuống **20%**. Ví dụ hết quota từ lô 20/32 của Todo (khoảng 40% số hàm) giờ sẽ làm job thất bại. Dưới 20% thì job vẫn `done`, và số tài liệu khung mẫu vẫn không có trong API. Lần đo này không gặp 429 | Đưa `fallback_docs_count` vào `GET /jobs/:id` |
| P1 | Partial Retry gửi lại mã nguồn của cả lô | **Đã sửa** (PR #26). Lần này 0/23 | – |
| P1 | Tỷ lệ Mermaid của `node` cao hơn thực tế | **Đã sửa** (PR #26) | – |
| P1 | Tắt công cụ thì AI không còn tự kiểm tra Mermaid | **Đỡ nhiều.** `autoFixMermaidSyntax`: retry trên Todo 15,5 → 8,5; sơ đồ bị bỏ 10/256 → 6/256. Còn các lỗi cấu trúc (mục 4.2) | Thêm vào prompt core 1–2 ví dụ sai/đúng cho nút `([...])` và mỗi nút một dòng; hoặc sửa thêm ở `repairFlowchartLine` |
| P1 | Hết số lần retry mà vẫn còn tên bịa thì tài liệu vẫn được nhận | **Đã sửa** (PR #29). Tài liệu bị thay bằng `buildStaticFallbackNodeDoc`. Mô phỏng: tài liệu cuối không còn tên bịa | – |
| P2 | Giới hạn 40 lô | **Đỡ một phần.** Có `truncated_nodes_count` và log cảnh báo. Giới hạn không đổi: Todo cần 32/40 lô; mô phỏng với giới hạn 30 lô thì 19 hàm không có tài liệu | Đưa `truncated_nodes_count` ra API |
| P2 | Hàm trùng tên trong cùng file bị trùng `path` | **Đã sửa** (PR #29). Mô phỏng 2 hàm Java nạp chồng và 2 route: 4/4 `path` khác nhau | – |
| P2 | `hallucinatedAfterRetry` đếm cả `summary` đã bị thay bằng bản tĩnh | **Đã sửa** (PR #29). Mô phỏng báo 0 | Đổi tên chỉ số `laterPromptsContainingFakeSymbol` của công cụ mô phỏng: 2 prompt nó đếm là phản hồi retry, không phải prompt Graph-Lookup |
| P2 | Nhận nhầm framework từ thư mục ví dụ | **Đã sửa** (PR #29), có unit test; chưa đo trên repo thật | Thêm 1 repo có `examples/` vào bộ đo |
| Theo dõi | `module` giảm 15–18% token | Mục 4.3 | Đo thêm lượt |
| Chưa đo | `NODE_BATCH_CONCURRENCY` > 1 và tái dùng tài liệu cũ | Tắt khi đo để so sánh được | Đo riêng: (a) concurrency 1/3/5, (b) chạy lại sau một commit nhỏ để đo tỷ lệ tài liệu được tái dùng |

**Ghi chú về độ bền khi Gemini quá tải.** Không lượt nào thất bại, dù có lượt gặp 46 lỗi 503. Khi dùng thật, hệ thống còn có thể chuyển sang model Gemini dự phòng, rồi sang Groq hoặc OpenRouter (`LLM_FALLBACK_PROVIDERS`, mỗi nhà cung cấp lỗi bị tạm khoá 60 giây). Công cụ đo đã tắt các cơ chế này để mọi lượt dùng cùng một model.

---

## 8. Khuyến nghị sử dụng

| Nhu cầu | Nên dùng |
| :--- | :--- |
| Đọc hiểu tổng quan, làm quen dự án mới | `module` |
| Xem luồng của một tính năng qua nhiều file | `module` |
| Cần kết quả nhanh | `module` (nhanh hơn 1,1–3 lần, khi `node` chưa chạy song song) |
| Hỏi đáp chi tiết từng hàm (RAG) | `node` |
| Phát hiện tài liệu lỗi thời theo từng hàm, cập nhật theo commit | `node` (có tái dùng tài liệu cũ) |
| Cần mọi hàm đều có tài liệu | `node`, và kiểm tra `truncated_nodes_count` = 0 |

Chi phí token của hai chế độ giờ ngang nhau trên repo cỡ Todo, và `node` rẻ hơn rõ trên monorepo.

Nên làm theo thứ tự:

1. **Đo `NODE_BATCH_CONCURRENCY` và tái dùng tài liệu cũ.** Đây là hai thay đổi lớn nhất chưa có số liệu.
2. **Đưa `fallback_docs_count` và `truncated_nodes_count` ra `GET /jobs/:id`**, để Nhóm 2.2 biết khi nào tài liệu là khung mẫu hoặc bị thiếu.
3. **Xử lý nốt lỗi Mermaid sai cấu trúc** (mục 4.2), vì đây vẫn là lý do retry chính.

---

## 9. Giới hạn

- Chỉ có 2 repo, 1 model và 2 lượt cho mỗi cấu hình. Các chênh lệch nhỏ (±10% token, ±5 điểm phần trăm Mermaid) có thể chỉ là dao động.
- Gemini quá tải trong cả bốn lần đo. Thời gian chỉ nên so bằng thời gian của các request thành công.
- Temperature là 0,2 ở `93e1cdd` và 0 ở ba lần sau.
- Không gặp 429 nên ngưỡng báo lỗi quota mới chỉ được kiểm tra bằng unit test.
- Chưa đo concurrency, tái dùng tài liệu, cache job và chuyển nhà cung cấp.
- Chưa đo chất lượng hỏi đáp thực tế và chưa đối chiếu lại thủ công từng hàm.

---

## Phụ lục: Bằng chứng và cách chạy lại

| Nội dung | Vị trí |
| :--- | :--- |
| Số liệu từng lượt và trung bình của cả 4 lần đo, kết quả mô phỏng | [so_lieu.json](so_lieu.json) (`code_634d661`, `code_921b63b`, `code_8b15cb6`, `code_93e1cdd`) |
| Báo cáo đo trên `93e1cdd` | [history/](history/) |
| Công cụ chạy, so sánh và đo cơ chế | [experiments/RAG/tools/](../tools/) |
| `run.json`, `metrics.json`, `result.json`, `http.jsonl` của từng lượt | `data/benchmarks/RAG/main-634d661/` (`634d661`), `data/benchmarks/RAG/kan25-921b63b/` (`921b63b`), `data/benchmarks/RAG/` (`8b15cb6`), `data/benchmarks/RAG/history/` (`93e1cdd`); chỉ có trên máy đo, không đưa lên Git |

Đã kiểm tra: API key không xuất hiện trong các file bằng chứng.

```bash
# Chạy một lượt (đổi --mode thành module hoặc node).
# Công cụ tự đặt DISABLE_JOB_CACHE=true, ENABLE_AUTO_INCREMENTAL_REUSE=false,
# NODE_BATCH_CONCURRENCY=1 (nếu chưa đặt) và chặn Groq/OpenRouter.
LLM_TEMPERATURE=0 npx tsx experiments/RAG/tools/runBenchmark.ts --mode node \
  --repo-url https://github.com/LeMinhSang2k5/TodoAppCloud --branch master \
  --commit 58629bb3d8713716511c1c59263c3f8c86816474 \
  --model gemini-3.5-flash-lite --llm-env .env --api-key-var GEMINI_API_KEY1 \
  --delay 8000 --out <thư-mục-mới>

# So sánh các lượt
npx tsx experiments/RAG/tools/compareRuns.ts --out summary.json <lượt-1> <lượt-2>

# Chỉ số RAG: độ dài tài liệu, token bỏ phí, Graph-Lookup
# Cần calls.jsonl và bản clone repo, nên phải chạy trước khi thu gọn thư mục lượt chạy
node experiments/RAG/tools/ragMetrics.mjs --json rag.json <lượt-1> <lượt-2>

# Mô phỏng cơ chế (LLM giả, không gọi mạng)
npx tsx experiments/RAG/tools/mechanismProbe.ts --repo-dir <bản-clone-TodoAppCloud> --out mechanism.json

# Trang preview HTML của một lượt
npm run preview -- generate <lượt>/result.json
```
