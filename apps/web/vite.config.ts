import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The live app always uses the real admin API, including in development.
const apiTarget = process.env.WEARBASE_ADMIN_API_TARGET ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  publicDir: false,
  resolve: { dedupe: ["react", "react-dom", "@astryxdesign/core", "@astryxdesign/theme-neutral"] },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": apiTarget },
  },
  preview: {
    port: 4173,
    strictPort: true,
    proxy: { "/api": apiTarget },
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
