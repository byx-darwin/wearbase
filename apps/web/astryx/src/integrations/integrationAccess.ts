import type { Directory } from '../data/model';
import { currentDirectory, transaction } from '../data/repository';
import { canUseApi } from '../rbac/authorization';
import { integrationResourceId, integrationResources } from '../rbac/seeds';

type Section = keyof typeof integrationResources;
type Task = 'read' | 'save' | 'readTest' | 'writeTest' | 'verify';

export function integrationAction<T>(
  section: Section, task: Task, actor: string,
  work: (data: Directory) => T, target = '',
) {
  const resource = integrationResources[section];
  const apis: Partial<Record<Task, string>> = resource.api;
  const code = apis[task];
  if (!code) throw new Error('此操作未登记。');
  const operation = integrationResourceId(currentDirectory().catalog, code);
  return transaction(operation, actor, (data, can) => {
    const id = (code: string) => integrationResourceId(data.catalog, code);
    const roleId = data.users.find(user => user.id === actor)?.roleId;
    const role = data.roles.find(item => item.id === roleId);
    function allows(action: Task) {
      const rule = action === 'read' ? resource.rule.read : action === 'save' ? resource.rule.write
        : 'test' in resource.rule ? resource.rule.test : undefined;
      const api = apis[action];
      return !!rule && !!api && can(id(rule)) && canUseApi(data.catalog, role, id(api));
    }
    if (!allows('read') || !allows(task)) throw new Error('当前账号缺少此配置操作的权限。');
    return work(data);
  }, typeof target === 'string' && /^[A-Za-z0-9:_-]{1,120}$/.test(target) ? target : '');
}
