import { cancelAuthenticatorReplacement, confirmAuthenticatorReplacement, startAuthenticatorReplacement } from '../security/profileDevice';
import { readStorageConfig, saveStorageConfig } from '../integrations/storageRepository';
import { readSmsConfig, saveSmsConfig, previewSms, testSms, verifySmsCode } from '../integrations/smsRepository';
import { listDepartments, createDepartment, updateDepartment, removeDepartment } from '../departments/repository';
import { http, HttpResponse } from 'msw';
import { demoRepository } from '../data/repository';
import * as access from '../access/model';
import { authorizeEmployee } from '../access/proof';
import { initializeEnterpriseMode } from '../access/setup';
import { createRole, updateRole, deleteRole, saveRoleGrants } from '../rbac/roles';
import { openWorkspace, readResource, changeResource } from '../rbac/appActions';
import { readApis, readRules, removeApi, removeRule, saveApi, saveRule, savePermission, deletePermission } from '../rbac/catalogRepository';
import { readApplicationCatalog, saveApplication, deleteApplication, saveCapability, deleteCapability } from '../rbac/appCatalogRepository';
import type { ApplicationDefinition, CapabilityDefinition } from '../rbac/appScopes';
import { RateLimitError } from '../operations/model';
import { auditList, listLimits, readLimit, saveLimit, saveDefaultLimit, readPage, readPersonalProfile, sendProfileEmailCode, confirmProfileEmail, listRoles, exportUsers } from './operations';
import { workspace } from './workspace';
import { mockPrefix, routes } from './routes';

export const operations = {
  workspace: () => undefined,
  readPersonalProfile, sendProfileEmailCode, confirmProfileEmail,
  startAuthenticatorReplacement, confirmAuthenticatorReplacement, cancelAuthenticatorReplacement,
  async login(id: string, code?: string) {
    const error = await demoRepository.login(id, code);
    if (error) throw new Error(error);
  },
  logout: demoRepository.logout,
  initializeEnterpriseMode,
  startRequest: access.startEnterpriseRequest,
  authorizeEmployee: (state: string, subject: string) => authorizeEmployee(state, subject, demoRepository.currentDirectory().enterpriseMode),
  acceptCallback: access.acceptCallback, continueLogin: access.continueLogin,
  loginChallenge: () => {
    const { expires, secret } = access.loginChallenge();
    return { expires, secret };
  },
  completeLogin: access.completeLogin, submitApplication: access.submitApplication, applicationDepartments: access.applicationDepartments,
  queryStatus: access.queryStatus, listApplications: access.listApplications,
  lookupApplication: access.lookupApplication, reviewApplication: access.reviewApplication,
  readPage, listRoles, createRole, updateRole, deleteRole, saveRoleGrants,
  saveUser: demoRepository.saveUser, exportUsers,
  listDepartments, createDepartment, updateDepartment, removeDepartment,
  readStorageConfig, saveStorageConfig,
  readSmsConfig, saveSmsConfig, previewSms, testSms, verifySmsCode,
  readApis, readRules, removeApi, removeRule, saveApi, saveRule, savePermission, deletePermission,
  readApplicationCatalog, deleteApplication, deleteCapability,
  createApplication: (actor: string, fields: ApplicationDefinition, revision: number) => saveApplication(actor, fields, revision, null),
  updateApplication: (actor: string, fields: ApplicationDefinition, revision: number, original: string) => saveApplication(actor, fields, revision, original),
  createCapability: (actor: string, fields: CapabilityDefinition, revision: number) => saveCapability(actor, fields, revision, null),
  updateCapability: (actor: string, fields: CapabilityDefinition, revision: number, original: string) => saveCapability(actor, fields, revision, original),
  openWorkspace, readResource, changeResource,
  auditList, listLimits, readLimit, saveLimit, saveDefaultLimit,
} satisfies Record<keyof typeof routes, (...args: never[]) => unknown>;

const noStore = { 'Cache-Control': 'no-store' };

function failure(error: unknown) {
  if (error instanceof RateLimitError) {
    return HttpResponse.json({ error: error.message, retryAt: error.retryAt, state: workspace() }, {
      status: 429, headers: { ...noStore, 'Retry-After': String(Math.max(0, Math.ceil((error.retryAt - Date.now()) / 1000))) },
    });
  }
  const message = error instanceof Error && !(error instanceof TypeError) ? error.message : '请求参数无效。';
  const status = /会话已变更/.test(message) ? 401 :
    /权限|无权|无法为此成员分配/.test(message) ? 403 :
    /已更新|发生变更|重新读取|已变更/.test(message) ? 409 : 400;
  return HttpResponse.json({ error: message, state: workspace() }, { status, headers: noStore });
}

export const handlers = (Object.keys(routes) as (keyof typeof routes)[]).map(key => {
  const [method, path] = routes[key];
  const action = operations[key] as (...args: never[]) => unknown;
  const match = { GET: http.get, POST: http.post, PUT: http.put, DELETE: http.delete }[method];
  return match(mockPrefix + path, async ({ request }) => {
    try {
      const params = method === 'GET'
        ? JSON.parse(new URL(request.url).searchParams.get('args') ?? '[]')
        : await request.json();
      if (!Array.isArray(params) || params.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
        throw new Error('请求参数无效。');
      }
      const result = await action(...params.map(parameter => parameter.value) as never[]);
      return HttpResponse.json({ result, state: workspace() }, { headers: noStore });
    } catch (error) {
      return failure(error);
    }
  });
});
