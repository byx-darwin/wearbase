export const adminHomePath = "/admin";

const returnStorageKey = "wearbase:admin-login-return";

export function readAdminReturnTo(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/") || value.startsWith("//")) {
    return undefined;
  }
  const origin = window.location.origin;
  try {
    const { origin: destination, pathname, search, hash } = new URL(value, origin);
    if (destination === origin && (pathname === adminHomePath || pathname.startsWith(`${adminHomePath}/`))) {
      return `${pathname}${search}${hash}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Keep the same-tab destination across enterprise login, bound to its one-time callback. */
export function rememberAdminReturnTo(state: string, to: unknown) {
  const path = readAdminReturnTo(to);
  try {
    if (path) {
      sessionStorage.setItem(returnStorageKey, JSON.stringify({ state, path }));
    } else {
      sessionStorage.removeItem(returnStorageKey);
    }
  } catch {
    // If browser storage is unavailable, finish sign-in on the workbench.
  }
}

export function takeAdminReturnTo(state: string): string | undefined {
  try {
    const raw = sessionStorage.getItem(returnStorageKey);
    if (!raw) return undefined;
    const saved = JSON.parse(raw) as { state?: unknown; path?: unknown } | null;
    if (saved?.state !== state) return undefined;
    sessionStorage.removeItem(returnStorageKey);
    return readAdminReturnTo(saved.path);
  } catch {
    return undefined;
  }
}
