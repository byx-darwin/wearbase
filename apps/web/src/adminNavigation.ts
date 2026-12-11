import {
  Activity, BookOpen, ClipboardCheck, Database, Gauge, LayoutGrid, ListTree,
  MessageSquare, Network, ShieldCheck, Users, Workflow, type LucideIcon,
} from "lucide-react";
import { integrationPermissions } from "./api/integrations";
import type { AdminMenuPath } from "./api/menuRules";
import type { MenuRuleItem } from "./generated";

export interface AdminNavItem {
  to: AdminMenuPath;
  label: string;
  icon: LucideIcon;
  permissions?: readonly string[];
}

export const adminNavigation: { label: string; items: AdminNavItem[] }[] = [
  {
    label: "概览",
    items: [{ to: "/admin", label: "工作台", icon: LayoutGrid }],
  },
  {
    label: "系统管理",
    items: [
      { to: "/admin/users", label: "用户管理", icon: Users, permissions: ["user:read"] },
      { to: "/admin/departments", label: "部门管理", icon: Workflow, permissions: ["user:read", "access:review", "department:manage"] },
      { to: "/admin/storage", label: "存储配置", icon: Database, permissions: integrationPermissions.storage },
      { to: "/admin/notifications", label: "短信配置", icon: MessageSquare, permissions: integrationPermissions.notification },
      { to: "/admin/roles", label: "角色权限", icon: ShieldCheck, permissions: ["role:read"] },
      { to: "/admin/permissions", label: "权限字典", icon: BookOpen, permissions: ["permission:read"] },
      { to: "/admin/rules", label: "菜单规则", icon: ListTree, permissions: ["permission:read"] },
      { to: "/admin/apis", label: "API 资源", icon: Network, permissions: ["permission:read"] },
      { to: "/admin/access/review", label: "申请审批", icon: ClipboardCheck, permissions: ["access:review"] },
    ],
  },
  {
    label: "安全运营",
    items: [
      { to: "/admin/audit", label: "审计记录", icon: Activity, permissions: ["audit:read"] },
      { to: "/admin/rate-limits", label: "限流配置", icon: Gauge, permissions: ["rate-limit:manage"] },
    ],
  },
];

export function resolveAdminNavigation(overrides: readonly MenuRuleItem[]) {
  const byPath = new Map(overrides.map((rule) => [rule.path, rule]));
  return adminNavigation.map(({ label, items }) => ({
    label,
    items: items.map((item, index) => {
      const override = byPath.get(item.to);
      return {
        ...item,
        label: override?.title ?? item.label,
        defaultTitle: item.label,
        builtinOrder: (index + 1) * 10,
        override,
      };
    }).sort((a, b) => (a.override?.sortOrder ?? a.builtinOrder) - (b.override?.sortOrder ?? b.builtinOrder)),
  }));
}

export type ResolvedAdminNavItem = ReturnType<typeof resolveAdminNavigation>[number]["items"][number];
