import { defineConfig } from 'vite';

// Tauri 开发模式固定使用 1420 端口（与 tauri.conf.json 的 devUrl、核心默认 CORS 白名单一致）
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: 'safari16', outDir: 'dist', emptyOutDir: true },
});
