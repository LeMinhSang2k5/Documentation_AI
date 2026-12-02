import crypto from "node:crypto";
import type { RequestHandler } from "express";

/**
 * Middleware xác thực bắt buộc header `X-API-Key` cho toàn bộ nhánh `/api/v1/docs/*`.
 * - Đọc khóa từ biến môi trường `process.env.API_KEY` (tuyệt đối không hardcode).
 * - Dùng `crypto.timingSafeEqual` để so sánh hằng thời gian, chống tấn công timing attack.
 * - Không bao giờ ghi log giá trị khóa hay `req.headers`.
 */
export const requireApiKey: RequestHandler = (req, res, next) => {
  // Express tự chuẩn hóa tên header sang chữ thường khi đọc qua req.header(...)
  const clientKey = req.header("x-api-key");
  const serverKey = process.env.API_KEY;

  // Nếu thiếu khóa từ client hoặc server chưa cấu hình API_KEY -> chặn ngay với 401
  if (!clientKey || !serverKey) {
    res.status(401).json({
      error: {
        code: "UNAUTHORIZED",
        message: "Invalid or missing X-API-Key header",
      },
    });
    return;
  }

  // Chuyển cả hai chuỗi khóa sang Buffer UTF-8 để so sánh từng byte an toàn
  const clientBuf = Buffer.from(clientKey, "utf8");
  const serverBuf = Buffer.from(serverKey, "utf8");

  // Kiểm tra độ dài trước khi gọi timingSafeEqual (tránh lỗi RangeError nếu lệch độ dài)
  if (
    clientBuf.length !== serverBuf.length ||
    !crypto.timingSafeEqual(clientBuf, serverBuf)
  ) {
    res.status(401).json({
      error: {
        code: "UNAUTHORIZED",
        message: "Invalid or missing X-API-Key header",
      },
    });
    return;
  }

  // Xác thực hợp lệ -> chuyển request đi tiếp vào router/controller
  next();
};
