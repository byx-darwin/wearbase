import type { Session } from "../api/types";

const LANDING_ORDER: Array<{ permission: string; path: string }> = [
  { permission: "user:read", path: "/admin/users" },
  { permission: "role:read", path: "/admin/roles" },
  { permission: "permission:read", path: "/admin/permissions" },
  { permission: "access:review", path: "/admin/access/review" },
  { permission: "security:policy:manage", path: "/admin/security/step-up" },
  { permission: "audit:read", path: "/admin/audit" },
  { permission: "rate-limit:manage", path: "/admin/rate-limits" },
];

/** 首个有读取权限的页面路径；全无权限返回 null。 */
export function firstLandingPath(session: Session): string | null {
  for (const entry of LANDING_ORDER) {
    if (session.permissions.includes(entry.permission)) {
      return entry.path;
    }
  }
  return null;
}
