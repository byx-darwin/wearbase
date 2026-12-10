import { setupWorker } from "msw/browser";
import { browserMockApi, handlers } from "./handlers";

export const worker = setupWorker(...handlers);

// 仅 dev 暴露，供浏览器回归时用 evaluate 脚本切换 429/500/网络 场景或重置状态。
export function exposeBrowserMock(): void {
  if (typeof window !== "undefined") {
    window.__wearbaseMock = browserMockApi;
  }
}

declare global {
  interface Window {
    __wearbaseMock?: {
      reset: () => void;
      setScenario: (patch: {
        rateLimited?: boolean;
        retryAfterSeconds?: number;
        serverError?: boolean;
        networkError?: boolean;
      }) => void;
      snapshot: () => unknown;
      validTotpCode: string;
    };
  }
}
