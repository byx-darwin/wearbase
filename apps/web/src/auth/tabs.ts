// 跨标签会话同步：退出成功（会话撤销）或退出结果未知（遮蔽）时通知其他标签，
// 避免另一标签继续展示旧会话下的数据。优先 BroadcastChannel，回退到 localStorage
// 的 storage 事件；同一文档内也派发一次，供测试与单标签订阅者响应。

const CHANNEL_NAME = "wearbase:session";
const STORAGE_KEY = "wearbase:session-event";

export type TabEventType = "logout" | "mask";

let channel: BroadcastChannel | null = null;

function ensureChannel(): BroadcastChannel | null {
  if (channel) {
    return channel;
  }
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return null;
  }
  return channel;
}

export function broadcastTabEvent(type: TabEventType): void {
  ensureChannel()?.postMessage({ type });
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ type, nonce: `${Date.now()}-${Math.random()}` }));
    }
  } catch {
    // localStorage 不可用时不广播。
  }
}

export function subscribeTabEvents(handler: (type: TabEventType) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    const data = event.data as Partial<{ type: TabEventType }> | undefined;
    if (data?.type === "logout" || data?.type === "mask") {
      handler(data.type);
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY || !event.newValue) {
      return;
    }
    try {
      const data = JSON.parse(event.newValue) as Partial<{ type: TabEventType }>;
      if (data.type === "logout" || data.type === "mask") {
        handler(data.type);
      }
    } catch {
      // 忽略无法解析的事件。
    }
  };
  ensureChannel()?.addEventListener("message", onMessage);
  window.addEventListener("storage", onStorage);
  return () => {
    ensureChannel()?.removeEventListener("message", onMessage);
    window.removeEventListener("storage", onStorage);
  };
}
