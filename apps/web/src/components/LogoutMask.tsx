import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { Alert } from "./Alert";
import { Button } from "./Button";

/** 退出进行中或结果未知时的全局遮蔽：跨路由保持，仅提供「重试退出」安全恢复。 */
export function LogoutMask() {
  const { logoutPhase, logoutError, signOut } = useSession();
  const { blocked } = useRateLimit();

  return (
    <main className="centered centered--narrow">
      <div className="card">
        <div className="card__body">
          <div className="state">
            <p className="state__title">
              {logoutPhase === "pending" ? "正在退出" : "退出未确认"}
            </p>
            <p>
              {logoutPhase === "pending"
                ? "正在退出登录，请稍候……"
                : "退出请求结果未知，为避免泄露数据，已暂时遮蔽后台内容。"}
            </p>
            {logoutError ? <Alert kind="error">{logoutError.userMessage()}</Alert> : null}
            {blocked ? (
              <Alert kind="warning">后台请求过多，请稍后重试。</Alert>
            ) : null}
            <Button
              onClick={() => void signOut()}
              loading={logoutPhase === "pending"}
              disabled={blocked}
            >
              重试退出
            </Button>
          </div>
        </div>
      </div>
    </main>
  );
}
