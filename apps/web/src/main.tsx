import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { AuthFlowProvider } from "./auth/flow";
import { RateLimitProvider } from "./auth/ratelimit";
import { SessionProvider } from "./auth/session";
import "./styles.css";

// 限流/会话类请求不做自动重试或自动补发（重试风暴、单 App 配额消耗）；
// 统一由页面/用户手动重试。禁用挂载/重连自动抓取，避免倒计时内或失败后自动发包。
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      refetchOnReconnect: false,
      // 失败（如 429）查询重挂时不按默认 retryOnMount 自动补发，避免限流窗口内继续发包。
      retryOnMount: false,
    },
  },
});

async function enableMocking(): Promise<void> {
  if (!import.meta.env.DEV) {
    return;
  }
  const { worker, exposeBrowserMock } = await import("./mocks/browser");
  await worker.start({ onUnhandledRequest: "bypass" });
  exposeBrowserMock();
}

void enableMocking().then(() => {
  const root = document.getElementById("root");
  if (!root) {
    throw new Error("未找到 #root 挂载节点");
  }
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <RateLimitProvider>
            <SessionProvider>
              <AuthFlowProvider>
                <App />
              </AuthFlowProvider>
            </SessionProvider>
          </RateLimitProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
});
