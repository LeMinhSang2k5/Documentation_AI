import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "tests/vitest/**/*.test.ts",
      "tests/jobQueueLlmGuard.test.ts",
    ],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/types/**",
        "src/ai_harness/harnessTypes.ts",
        "src/parser/languages/types.ts",
        "src/modules/cli/types.ts",
        "src/modules/cli/assets/**",
      ],
      // Cổng chặn tự động trên CI (đồng bộ 100% với bảng tiêu chuẩn trong tài liệu QA/UAT):
      // Nếu độ phủ tụt dưới ngưỡng sẽ trả exit code 1 (đỏ CI trên Pull Request)
      thresholds: {
        // Ngưỡng sàn toàn hệ thống (Global Gate)
        statements: 75,
        branches: 60,
        functions: 80,
        lines: 75,
        // Ngưỡng chặt riêng cho từng phân hệ lõi quan trọng (chặn lọt lỗi rẽ nhánh AST & AI Verifier)
        "src/parser/*.ts": {
          statements: 80,
          branches: 70,
          functions: 85,
          lines: 80,
        },
        "src/ai_harness/verifier.ts": {
          statements: 80,
          branches: 70,
          functions: 85,
          lines: 80,
        },
        "src/ai_harness/tools/*.ts": {
          statements: 75,
          branches: 65,
          functions: 90,
          lines: 75,
        },
        "src/api/*.ts": {
          statements: 75,
          branches: 60,
          functions: 75,
          lines: 75,
        },
        "src/storage/*.ts": {
          statements: 80,
          branches: 70,
          functions: 90,
          lines: 80,
        },
        "src/utils/*.ts": {
          statements: 90,
          branches: 80,
          functions: 90,
          lines: 90,
        },
      },
    },
  },
});
