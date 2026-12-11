import { emptyIntegrationSettings } from '../integrations/model';
import type { IntegrationSettings } from '../integrations/model';
import { departmentPath, seedDepartments } from '../departments/model';
import type { Department } from '../departments/model';
import type { Catalog } from '../rbac/catalog';
import { createSeedCatalog } from '../rbac/seeds';
import { migrateRole } from '../rbac/authorization';
import { allAppGrants, createBusinessState } from '../rbac/appScopes';
import type { BusinessState } from '../rbac/appScopes';
import type { Application } from '../access/model';
import type { EnterpriseIdentity, EnterpriseProvider } from '../access/identity';
import { createOpsState } from '../operations/model';
import type { OpsState } from '../operations/model';

export const statusLabels = { active: '正常', pending: '待激活', disabled: '已停用' } as const;
export type UserStatus = keyof typeof statusLabels;
export type Tone = 'mint' | 'sand' | 'lavender';

export const permissionGroups = [
  { label: '工作台', items: [
    { id: 'dashboard.read', name: '查看工作台', description: '查看运营概览与待处理事项' },
  ] },
  { label: '用户管理', items: [
    { id: 'users.read', name: '查看用户', description: '浏览用户列表和账号详情' },
    { id: 'users.write', name: '新增与编辑用户', description: '创建账号和修改成员基本资料' },
    { id: 'users.assign', name: '分配用户角色', description: '为成员选择或更换角色' },
    { id: 'users.export', name: '导出用户', description: '将筛选结果或所选成员导出为 CSV' },
    { id: 'users.disable', name: '停用用户', description: '暂停成员的登录权限' },
  ] },
  { label: '角色权限', items: [
    { id: 'departments.read', name: '查看部门', description: '查看部门层级和成员人数' },
    { id: 'departments.create', name: '新增部门', description: '新建部门或下级部门' },
    { id: 'departments.edit', name: '编辑部门', description: '调整部门名称或上级' },
    { id: 'departments.delete', name: '删除部门', description: '删除无成员和下级的部门' },
    { id: 'storage.read', name: '查看存储配置', description: '查阅存储桶和存储位置' },
    { id: 'storage.configure', name: '维护存储配置', description: '维护存储桶和存储位置' },
    { id: 'sms.read', name: '查看短信配置', description: '查阅短信模板和验证码场景' },
    { id: 'sms.configure', name: '维护短信配置', description: '维护短信模板和验证码场景' },
    { id: 'sms.test', name: '短信预览与试发', description: '预览模板、模拟发送和验证手机验证码' },
    { id: 'roles.read', name: '查看角色', description: '查看角色及已授权的操作' },
    { id: 'roles.write', name: '编辑角色与授权', description: '修改角色和权限配置' },
  ] },
  { label: '权限字典', items: [
    { id: 'permissions.read', name: '查看权限字典', description: '查询各模块的权限名称、代码与用途' },
    { id: 'permissions.create', name: '新增权限', description: '在菜单下登记新的操作权限' },
    { id: 'permissions.edit', name: '编辑权限', description: '修改权限名称和用途说明' },
    { id: 'permissions.delete', name: '删除权限', description: '删除自定义操作权限并移除对应的角色授权' },
  ] },
  { label: '开通与安全', items: [
    { id: 'access.read', name: '查看开通申请', description: '查阅申请列表和申请详情' },
    { id: 'access.review', name: '审批开通申请', description: '查询申请并批准或拒绝开通' },
    { id: 'audit.read', name: '查询审计记录', description: '按请求、操作者和结果追踪变更' },
    { id: 'limits.manage', name: '管理限流配置', description: '维护默认额度和接口限流规则' },
  ] },
  { label: '权限资源', items: [
    { id: 'rules.read', name: '查看菜单规则', description: '浏览目录、菜单和按钮层级' },
    { id: 'rules.manage', name: '维护菜单规则', description: '管理导航及按钮资源' },
    { id: 'apis.read', name: '查看 API 资源', description: '查询接口分组、HTTP 方法和路径' },
    { id: 'apis.manage', name: '维护 API 资源', description: '管理接口目录和状态' },
    { id: 'apps.read', name: '进入应用工作区', description: '使用当前应用已授权的业务操作' },
  ] },
] as const;
export type Permission = string;
export const allPermissions = permissionGroups.flatMap(group => group.items.map(item => item.id));
export const permissionCount = allPermissions.length;

export interface Role {
  id: string;
  name: string;
  description: string;
  permissions: Permission[];
  system?: boolean;
  code?: string;
  order?: number;
  enabled?: boolean;
  revision?: number;
  apiIds?: string[];
  grantableRoleIds?: string[];
  appGrants?: Record<string, string[]>;
}

export interface UserFields {
  name: string;
  roleId: string;
  status: UserStatus;
  departmentId?: string | null;
}

export interface User extends UserFields {
  id: string;
  enterprise?: EnterpriseIdentity;
  department?: string;
  lastSeen: string;
  tone: Tone;
}

export function userView(user: User, departments: Department[]): User {
  const { id, name, roleId, status, enterprise, departmentId, lastSeen, tone } = user;
  const department = departmentId ? departmentPath(departments, departmentId) : user.department;
  return { id, name, roleId, status, enterprise, departmentId, department, lastSeen, tone };
}

const loginTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function formatLastSeen(value: string) {
  // Older snapshots contain display labels such as “昨天 17:18”.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const time = Date.parse(value);
  return Number.isFinite(time) ? loginTime.format(time) : value;
}

interface DirectoryUser extends User {
  profileEmail?: string;
  authenticatorReplacement?: { sessionNonce: string; expiresAt: number; secret?: string };
  emailVerification?: { email: string; code: string; sessionNonce: string; expiresAt: number };
}

export interface Directory {
  enterpriseMode: EnterpriseProvider | null;
  catalog: Catalog;
  business: BusinessState;
  applications: Application[];
  departments: Department[];
  integrations: IntegrationSettings;
  approvalExamplesInitialized?: boolean;
  authenticators: Record<string, string>;
  verificationSteps?: Record<string, number>;
  ops: OpsState;
  users: DirectoryUser[];
  roles: Role[];
}

export const initialRoles: Role[] = [
  { id: 'admin', name: '系统管理员', description: '管理工作空间、成员和权限。', permissions: allPermissions, system: true },
  { id: 'operator', name: '运营人员', description: '处理日常运营事务和成员资料。', permissions: ['dashboard.read', 'users.read', 'users.write', 'roles.read'] },
  { id: 'auditor', name: '只读审计员', description: '浏览成员、角色配置和审计记录。', permissions: ['dashboard.read', 'users.read', 'roles.read', 'audit.read'] },
];

const firstUsers: [string, string, string, UserStatus, string, Tone][] = [
  ['林悦', '平台管理部', 'admin', 'active', '今天 09:42', 'mint'],
  ['周宁', '平台运营部', 'operator', 'active', '昨天 17:18', 'sand'],
  ['陈亦', '审计部', 'auditor', 'pending', '—', 'lavender'],
  ['许安', '产品运营部', 'operator', 'active', '12 月 07 日 14:06', 'mint'],
  ['沈溪', '客户服务部', 'operator', 'disabled', '12 月 02 日 10:31', 'sand'],
  ['唐舟', '信息安全部', 'auditor', 'active', '今天 08:17', 'lavender'],
  ['何清', '项目交付部', 'operator', 'active', '昨天 16:22', 'mint'],
];

export function createDemoDirectory(): Directory {
  const users: User[] = firstUsers.map(([name, department, roleId, status, lastSeen, tone], i) => ({
    id: String(i + 1), name, department, roleId, status, lastSeen, tone,
  }));
  for (let i = 8; i <= 128; i += 1) {
    const status = i <= 18 ? 'pending' : i <= 22 ? 'disabled' : 'active';
    users.push({
      id: String(i), name: '示例成员 ' + i,
      roleId: i <= 10 ? 'admin' : i % 4 === 0 ? 'auditor' : 'operator',
      status, lastSeen: status === 'active' ? '本周' : '—',
      tone: i % 3 === 0 ? 'sand' : i % 3 === 1 ? 'mint' : 'lavender',
    });
  }
  const catalog = createSeedCatalog();
  const roles = structuredClone(initialRoles).map((role,i) => migrateRole({
    ...role, order: i * 10, appGrants: role.system ? allAppGrants(catalog.appCatalog) : {},
  }, catalog, true));
  return { enterpriseMode: null, users, roles, catalog, departments: seedDepartments(users, []), integrations: emptyIntegrationSettings(), business: createBusinessState(catalog.appCatalog), applications: [], authenticators: {}, ops: createOpsState() };
}
