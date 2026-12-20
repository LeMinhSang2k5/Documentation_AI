# Production Dockerfile — Code Documentation Generator (Nhóm 2.1)
# Node.js 22 (slim glibc) + Git CLI (cho git clone / git ls-remote) + Non-root user `node`
FROM node:22-slim

# Cài đặt Git và chứng chỉ CA để clone / ls-remote GitHub qua HTTPS
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Tận dụng cache layer Docker: cài dependency trước khi copy mã nguồn
COPY package.json package-lock.json ./
RUN npm ci --include=dev && npm cache clean --force

# Copy mã nguồn ứng dụng & cấu hình TypeScript
COPY tsconfig.json ./
COPY src ./src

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

CMD ["npm", "start"]
