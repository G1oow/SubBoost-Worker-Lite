import * as React from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "@subboost/ui/components/ui/toaster";
import { App } from "./app";
import { AppErrorBoundary } from "./components/app-error-boundary";
import "./styles.css";

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <React.StrictMode>
      {/* 边界只包 <App />：<Toaster /> 留在外面，兜底界面出现时提示栈仍然可用 */}
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
      <Toaster />
    </React.StrictMode>
  );
}
