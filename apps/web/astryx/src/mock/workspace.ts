import { countDepartmentMembers } from '../departments/model';
import { departmentResourceId, departmentRules, departmentOperations } from '../rbac/seeds';
import { userView } from '../data/model';
import { demoAccounts, demoRepository } from '../data/repository';
import { canUseApi, canUseRule } from '../rbac/authorization';
import { currentEmployee, employees } from '../access/proof';
import { createOpsState, recentEvents } from '../operations/model';

let revision = 0;

export function workspace() {
  const data = demoRepository.currentDirectory();
  const session = demoRepository.sessionId();
  const account = demoRepository.identity(data, session);
  if (session && !account && demoRepository.sessionId() === session) demoRepository.logout();
  const can = (rule: string, api: string) =>
    canUseRule(data.catalog, account?.role, rule) && canUseApi(data.catalog, account?.role, api);
  const candidates = demoAccounts.flatMap(id => {
    const identity = demoRepository.identity(data, id);
    if (!identity) return [];
    const { id: userId, name, tone } = identity.user;
    return [{ user: { id: userId, name, tone }, roleName: identity.role.name, deviceBound: Boolean(data.authenticators[id]) }];
  });
  const showUsers = can('users.read', 'users.list');
  const showDepartments = can(departmentResourceId(data.catalog, departmentRules.read),
    departmentResourceId(data.catalog, departmentOperations.list));
  const showRoles = can('roles.read', 'roles.list');
  const ops = createOpsState();
  if (can('audit.read', 'audit.list')) ops.events = recentEvents(data.ops).slice(0, 3);
  return {
    revision: ++revision, account: account && { ...account, user: userView(account.user, data.departments) }, candidates, enterpriseMode: data.enterpriseMode,
    employees: employees.filter(employee => employee.provider === data.enterpriseMode),
    identity: currentEmployee(data.enterpriseMode),
    catalog: data.catalog, users: showUsers ? data.users.map(user => userView(user, data.departments)) : [],
    departments: showDepartments || showUsers ? data.departments : [],
    departmentMemberCounts: showDepartments ? countDepartmentMembers(data.users) : {},
    memberCounts: showRoles ? data.users.reduce<Record<string, number>>((counts, user) => {
      counts[user.roleId] = (counts[user.roleId] ?? 0) + 1;
      return counts;
    }, Object.create(null)) : {},
    roles: showUsers || showRoles ? data.roles : [],
    applications: can('access.read', 'access.list') ? data.applications.map(({ status }) => ({ status })) : [],
    ops,
    storageWarning: demoRepository.isMemoryOnly(),
  };
}
