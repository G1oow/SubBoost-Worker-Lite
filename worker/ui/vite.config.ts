import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_INIT_SCRIPT } from "../../packages/ui/src/theme/theme-init-script";
import { resolveDemoMode } from "./src/lib/demo-mode";

// 把共享主题初始化脚本注入 index.html，保证与 packages/ui 单一来源
function themeInitPlugin() {
  return {
    name: "subboost-worker-theme-init",
    transformIndexHtml(html: string) {
      return html.replace("<!--THEME_INIT-->", `<script>${THEME_INIT_SCRIPT}</script>`);
    },
  };
}

const configDir = path.dirname(fileURLToPath(import.meta.url));

// 演示 / 预览站开关：判定逻辑集中在 src/lib/demo-mode.ts（Vercel 构建环境即使
// 没拿到 VITE_SUBBOOST_DEMO 也按演示构建，避免预览站退化成需 token 的正式版）。
// 折叠成字面量常量，正式构建才能把演示代码整块摇掉。
const demoMode = resolveDemoMode(process.env);
console.log(`[subboost] 演示构建：${demoMode ? "已开启" : "已关闭"}`);

export default defineConfig({
  root: configDir,
  define: {
    __SUBBOOST_DEMO__: JSON.stringify(demoMode),
  },
  plugins: [react(), tailwindcss(), themeInitPlugin()],
  resolve: {
    alias: {
      "@subboost/ui": path.resolve(configDir, "../../packages/ui/src"),
      "@subboost/core": path.resolve(configDir, "../../packages/core/src"),
      "@subboost/server-core": path.resolve(configDir, "../../packages/server-core/src"),
    },
  },
  build: {
    outDir: path.resolve(configDir, "../dist"),
    emptyOutDir: true,
    // 只有一个入口时，默认把所有依赖塞进同一个 chunk（管理端曾接近 900 KB）。
    // 按依赖分组拆开：React / Radix 变化少、可以长缓存；二维码只在打开分享弹窗时才需要。
    // 拖拽引擎仍随首屏加载（「按下即拖」的直觉不能被网络往返打断），但独立成 chunk，
    // 后续要按需启用时不用再改这里。
    // 注意：vite 8 用 rolldown，`manualChunks` 已废弃，等价写法是 output.codeSplitting.groups。
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: "radix", test: /node_modules[\\/]@radix-ui[\\/]/, priority: 20 },
            { name: "dnd-kit", test: /node_modules[\\/]@dnd-kit[\\/]/, priority: 20 },
            { name: "icons", test: /node_modules[\\/]lucide-react[\\/]/, priority: 25 },
            { name: "qrcode", test: /node_modules[\\/]qrcode\.react[\\/]/, priority: 20 },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/sub": "http://127.0.0.1:8787",
    },
  },
});

