import { departmentPath, departmentRows, matchDepartment } from '../departments/model';
import { canGrantRole } from '../rbac/roles';
import { canUseApi } from '../rbac/authorization';
import type { Directory } from '../data/model';
import { currentDirectory, demoRepository, readSessionNonce, transaction, setSession } from '../data/repository';
import { createSecret } from '../security/totp';
import { useFreshCode } from '../security/verification';
import { exchangeGrant, createChallenge, requireChallenge, requireProof, startRequest } from './proof';
import type { DeviceReauthentication } from './proof';
import { deviceReplacementReturnPath, workspaceReturnPath } from './returnPath';
import { historicalEnterpriseIdentity, isSameEnterpriseIdentity } from './identity';
import type { EnterpriseIdentity } from './identity';

export interface Application {
  id: string;
  subject: string;
  name: string;
  email?: string;
  identity?: EnterpriseIdentity;
  department?: string;
  departmentId?: string | null;
  example?: true;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  submittedAt: number;
  version?: number;
  reviewedAt?: number;
  reviewedBy?: string;
  note?: string;
  userId?: string;
  initialRoleId?: string;
}

export const statusNames = { pending: '待审批', approved: '已批准', rejected: '已拒绝' };

export function applicationIdentity(application: Application) {
  return application.identity ?? historicalEnterpriseIdentity(application.subject);
}

function applicationDepartment(data: Directory, application: Application) {
  return (application.departmentId && departmentPath(data.departments, application.departmentId)) || application.department;
}

function applicationView(data: Directory, application: Application) {
  const { email: _legacyEmail, ...visible } = application;
  return { ...visible, department: applicationDepartment(data, application), identity: applicationIdentity(application) };
}

export type ApplicationView = ReturnType<typeof applicationView>;

function ownApplication(data: Directory) {
  const proof = requireProof(data.enterpriseMode);
  return data.applications.find(application => isSameEnterpriseIdentity(applicationIdentity(application), proof.identity));
}

function loginAccount(data: Directory, userId: string | undefined) {
  const { identity } = requireProof(data.enterpriseMode);
  const user = data.users.find(item => item.id === userId);
  if (!user?.enterprise || !isSameEnterpriseIdentity(user.enterprise, identity) || user.status !== 'active'
    || !data.roles.some(role => role.id === user.roleId && role.enabled !== false)) {
    throw new Error('账号当前无法登录，请联系管理员。');
  }
  return user;
}

function beginChallenge(data: Directory, userId: string | undefined) {
  const user = loginAccount(data, userId);
  const enrolled = Boolean(data.authenticators[user.id]);
  createChallenge(data.enterpriseMode, user.id, enrolled ? undefined : createSecret());
  return enrolled ? '/security/totp/verify' : '/security/totp/setup';
}

export function startEnterpriseRequest(value?: string) {
  const data = currentDirectory();
  const from = workspaceReturnPath(value, data.catalog);
  if (from !== deviceReplacementReturnPath(data.catalog)) return startRequest(data.enterpriseMode, from);

  const account = demoRepository.identity(data, demoRepository.sessionId());
  if (!account?.user.enterprise || !data.authenticators[account.user.id]) {
    throw new Error('当前账号无权更换登录设备。');
  }
  return startRequest(data.enterpriseMode, from, { userId: account.user.id, sessionNonce: readSessionNonce() });
}

function checkDeviceReauthentication(verification: DeviceReauthentication | undefined, userId: string | undefined) {
  if (!verification) return;
  if (userId !== verification.userId || demoRepository.sessionId() !== verification.userId
    || readSessionNonce() !== verification.sessionNonce) {
    throw new Error('当前会话无权更换设备，请使用原账号重新扫码。');
  }
}

export function acceptCallback(state: string | null) {
  return transaction('auth.enterprise', null, data => {
    exchangeGrant(state, data.enterpriseMode);
    const { identity, deviceReauthentication } = requireProof(data.enterpriseMode);
    const account = data.users.find(user => user.enterprise && isSameEnterpriseIdentity(user.enterprise, identity));
    checkDeviceReauthentication(deviceReauthentication, account?.id);
    if (account) return beginChallenge(data, account.id);
    const application = ownApplication(data);
    if (!application) return '/access/apply';
    return application.status === 'approved' ? beginChallenge(data, application.userId) : '/access/status';
  });
}

export function queryStatus(id = '') {
  return transaction('access.status', null, data => {
    const app = ownApplication(data);
    return app && (!id.trim() || app.id === id.trim()) ? applicationView(data, app) : null;
  });
}

export function continueLogin() {
  return transaction('auth.enterprise', null, data => {
    const application = ownApplication(data);
    if (application?.status !== 'approved') throw new Error('申请尚未批准。');
    return beginChallenge(data, application.userId);
  });
}

export function applicationDepartments() {
  const data = currentDirectory();
  const { employee } = requireProof(data.enterpriseMode);
  return {
    departments: departmentRows(data.departments).map(({ department, path }) => ({ id: department.id, path })),
    suggestedId: matchDepartment(data.departments, employee.department) ?? null,
  };
}

export function submitApplication(name: string, reason: string, selectedDepartment?: string | null) {
  const id = 'AP-' + crypto.randomUUID();
  return transaction('access.apply', null, data => {
    const { identity, employee } = requireProof(data.enterpriseMode);
    if (ownApplication(data)) throw new Error('已提交过申请，请查看本人进度。');
    if (!name.trim() || name.trim().length > 60) throw new Error('请输入 1 至 60 字的姓名。');
    if (!reason.trim() || reason.trim().length > 500) throw new Error('请填写 1 至 500 字的申请说明。');
    const departmentId = selectedDepartment === undefined ? matchDepartment(data.departments, employee.department) ?? null : selectedDepartment;
    const department = departmentId === null ? undefined : departmentPath(data.departments, departmentId);
    if (departmentId !== null && !department) throw new Error('所选部门已变更，请重新加载部门列表。');
    data.applications.unshift({
      id, subject: identity.subject, identity, name: name.trim(), department: department ?? employee.department, departmentId,
      reason: reason.trim(), submittedAt: Date.now(), status: 'pending', version: 1,
    });
  }, id);
}

export function listApplications(actor: string) {
  return transaction('access.list', actor, (data, can) => {
    if (!can('access.read')) throw new Error('缺少申请查阅权限。');
    return data.applications.map(app => ({
      id: app.id, name: app.name, status: app.status, submittedAt: app.submittedAt, provider: applicationIdentity(app).provider,
      department: applicationDepartment(data, app), example: app.example,
    }))
      .sort((a, b) => b.submittedAt - a.submittedAt);
  });
}

export function lookupApplication(actor: string, id: string) {
  return transaction('access.lookup', actor, (data, can) => {
    if (!can('access.read')) throw new Error('缺少申请查阅权限。');
    const result = data.applications.find(item => item.id === id.trim());
    if (!result) throw new Error('未找到该申请，请核对申请编号。');
    return applicationView(data, result);
  });
}

type Decision = 'approved' | 'rejected';
const unassigned = 'enterprise-unassigned';

export function reviewApplication(actor: string, id: string, version: number, decision: Decision, note: string, roleId: string) {
  return transaction('access.review', actor, (data, can) => {
    if (!can('access.read') || !can('access.review')) throw new Error('缺少申请审批权限。');
    const app = data.applications.find(item => item.id === id);
    if (!app || app.status !== 'pending' || (app.version ?? 1) !== version) throw new Error('申请已发生变更，请重新查询审批结果。');
    if (applicationIdentity(app).provider !== data.enterpriseMode) throw new Error('此申请所属平台未启用，无法审批。');
    if (note.trim().length > 500) throw new Error('审批备注最多填写 500 字。');
    if (decision !== 'approved' && decision !== 'rejected') throw new Error('无效的审批结果。');
    if (decision === 'approved') {
      if (roleId) {
        const reviewer = data.users.find(user => user.id === actor);
        const reviewerRole = data.roles.find(role => role.id === reviewer?.roleId);
        if (roleId === unassigned || !can('users.assign') || !can('roles.read') || !canUseApi(data.catalog, reviewerRole, 'roles.list')
          || !canUseApi(data.catalog, reviewerRole, 'users.assign') || !canGrantRole(reviewerRole, data.roles.find(role => role.id === roleId))) {
          throw new Error('无法分配所选初始角色。');
        }
      }
      const enterprise = applicationIdentity(app);
      if (data.users.some(user => user.enterprise && isSameEnterpriseIdentity(user.enterprise, enterprise))) {
        throw new Error('该企业平台身份已开通，请核对目录中的账号。');
      }
      if (!roleId) {
        const base = data.roles.find(role => role.id === unassigned);
        if (base && (!base.system || base.enabled === false || base.permissions.length)) throw new Error('无权限角色配置异常，请联系管理员。');
        if (!base) data.roles.push({ id: unassigned, name: '未分配角色', description: '尚未分配工作空间权限。', system: true, permissions: [] });
      }
      const userId = 'employee-' + crypto.randomUUID();
      const departmentId = app.departmentId === undefined ? matchDepartment(data.departments, app.department) : app.departmentId;
      if (departmentId && !data.departments.some(item => item.id === departmentId)) {
        throw new Error('申请的所属部门已变更，请先核对部门资料。');
      }
      data.users.unshift({ id: userId, name: app.name, enterprise, department: applicationDepartment(data, app), departmentId,
        roleId: roleId || unassigned, status: 'active', lastSeen: '—', tone: 'mint' });
      app.userId = userId;
      app.initialRoleId = roleId || undefined;
    }
    Object.assign(app, { version: version + 1, status: decision, reviewedAt: Date.now(), reviewedBy: actor, note: note.trim() });
    return applicationView(data, app);
  }, id);
}

export function loginChallenge(data: Directory = currentDirectory()) {
  const challenge = requireChallenge(data.enterpriseMode);
  const user = loginAccount(data, challenge.userId);
  checkDeviceReauthentication(requireProof(data.enterpriseMode).deviceReauthentication, user.id);
  if (Boolean(challenge.secret) === Boolean(data.authenticators[user.id])) {
    throw new Error('账号或验证器已变更，请重新发起企业登录。');
  }
  return challenge;
}

export async function completeLogin(code: string, setup: boolean) {
  const expected = loginChallenge();
  const from = await transaction('auth.totp', null, async data => {
    const challenge = loginChallenge(data);
    if (challenge.nonce !== expected.nonce || Boolean(challenge.secret) !== setup) throw new Error('登录验证步骤已变更，请重新发起企业登录。');
    const secret = challenge.secret ?? data.authenticators[challenge.userId];
    await useFreshCode(data, challenge.userId, secret, code.trim());
    if (loginChallenge(data).nonce !== challenge.nonce) throw new Error('登录验证已变更，请重新发起企业登录。');
    if (setup) data.authenticators[challenge.userId] = secret;
    return requireProof(data.enterpriseMode).from;
  }, expected.userId);
  await setSession(expected.userId, (data, nextNonce) => {
    const challenge = requireChallenge(data.enterpriseMode);
    if (challenge.nonce !== expected.nonce) throw new Error('登录验证已变更，请重新发起企业登录。');
    const user = loginAccount(data, expected.userId);
    const { deviceReauthentication } = requireProof(data.enterpriseMode);
    checkDeviceReauthentication(deviceReauthentication, user.id);
    if (deviceReauthentication) {
      user.authenticatorReplacement = { sessionNonce: nextNonce, expiresAt: Date.now() + 300_000 };
    }
  });
  return from;
}
