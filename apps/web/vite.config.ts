import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// WearBase 单 App 运营后台构建与测试配置。
// - 开发服务器代理同源 /api 到 Mock（见 src/mocks），生产构建不包含 Mock。
// - Vitest 使用 jsdom 运行组件与映射层测试。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
