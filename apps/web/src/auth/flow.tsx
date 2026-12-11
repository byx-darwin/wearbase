import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

// 企业登录挑战在内存中流转，不进入 URL、日志或持久浏览器存储。
interface AuthFlowValue {
  challenge: string | null;
  setChallenge: (challenge: string) => void;
  clearChallenge: () => void;
  replacementChallenge: string | null;
  setReplacementChallenge: (challenge: string | null) => void;
}

const AuthFlowContext = createContext<AuthFlowValue | null>(null);

export function AuthFlowProvider({ children }: { children: ReactNode }) {
  const [challenge, setChallengeState] = useState<string | null>(null);
  const [replacementChallenge, setReplacementChallenge] = useState<string | null>(null);

  const setChallenge = useCallback((value: string) => {
    setChallengeState(value);
  }, []);

  const clearChallenge = useCallback(() => {
    setChallengeState(null);
  }, []);

  const value = useMemo(
    () => ({ challenge, setChallenge, clearChallenge, replacementChallenge, setReplacementChallenge }),
    [challenge, setChallenge, clearChallenge, replacementChallenge],
  );

  return <AuthFlowContext.Provider value={value}>{children}</AuthFlowContext.Provider>;
}

export function useAuthFlow(): AuthFlowValue {
  const context = useContext(AuthFlowContext);
  if (!context) {
    throw new Error("useAuthFlow must be used within AuthFlowProvider");
  }
  return context;
}
