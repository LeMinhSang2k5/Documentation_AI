# Production Multi-Stage Dockerfile — Code Documentation Generator (Nhóm 2.1)
# Stage 1 (builder): biên dịch TypeScript sang dist/ và copy runtime assets (.txt, .html, .css)
# Stage 2 (runner): chỉ cài prod dependencies (--omit=dev) + Git CLI + non-root user `node`

FROM node:22-slim AS builder

WORKDIR /app

# Tận dụng cache layer Docker: cài dependency (bao gồm TypeScript) trước khi copy mã nguồn
COPY package.json package-lock.json ./
RUN npm ci

# Copy cấu hình TypeScript và mã nguồn để biên dịch ra dist/
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runner

# Cài đặt Git và chứng chỉ CA để clone / ls-remote GitHub qua HTTPS
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Chỉ cài dependency chạy production, bỏ toàn bộ devDependencies (vitest, tsx, typescript...)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Chỉ copy sản phẩm đã biên dịch từ stage builder
COPY --from=builder /app/dist ./dist

# Chuẩn bị thư mục lưu trữ tạm cho job & repo clone, chuyển quyền cho user không phải root
RUN mkdir -p /app/data/jobs /app/data/repos \
  && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=3000

USER node

EXPOSE 3000

# Kiểm tra sức khỏe container tự động bằng Node fetch tới GET /health (không cần cài curl)
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form chạy trực tiếp node làm PID 1 để nhận tín hiệu SIGTERM/SIGINT khi Graceful Shutdown
CMD ["node", "dist/index.js"]
