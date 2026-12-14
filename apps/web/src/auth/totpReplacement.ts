// Only the public OAuth state crosses a full-page redirect. The replacement
// challenge, enrollment ticket, and secret remain in React memory.
const replacementStateKey = "wearbase:totp-replacement-state";

export function rememberTotpReplacementIntent(state: string) {
  window.sessionStorage.setItem(replacementStateKey, state);
}

export function consumeTotpReplacementIntent(state: string): boolean {
  try {
    if (window.sessionStorage.getItem(replacementStateKey) !== state) return false;
    window.sessionStorage.removeItem(replacementStateKey);
    return true;
  } catch {
    return false;
  }
}
