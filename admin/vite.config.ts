import { defineConfig } from "vitest/config";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";

// 与 frontend 共用依赖（worktree 里 node_modules 是指向主检出的链接）。
const nodeModulesRoot = realpathSync(fileURLToPath(new URL("./node_modules", import.meta.url)));

export default defineConfig({
  plugins: [react()],
  // 由后端挂载在 /console/，避免与 /admin/* 接口冲突。
  base: "/console/",
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"] },
  server: {
    port: 5174,
    fs: { allow: [".", nodeModulesRoot] },
    proxy: { "/api": { target: "http://127.0.0.1:8000", changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") } }
  }
});
