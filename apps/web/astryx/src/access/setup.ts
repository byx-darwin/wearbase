import { currentDirectory, transaction } from '../data/repository';
import { systemAdmin } from '../rbac/authorization';
import { enterpriseSetupOperation } from '../rbac/seeds';
import { seedApprovalExamples } from './approvalExamples';
import { isEnterpriseProvider } from './identity';
import type { EnterpriseProvider } from './identity';

export function initializeEnterpriseMode(actor: string, provider: EnterpriseProvider) {
  const operation = enterpriseSetupOperation(currentDirectory().catalog);
  return transaction(operation, actor, data => {
    const member = data.users.find(user => user.id === actor);
    const role = member && data.roles.find(item => item.id === member.roleId);
    if (!role || !systemAdmin(role)) throw new Error('仅系统管理员有权初始化企业登录。');
    if (!isEnterpriseProvider(provider)) throw new Error('请选择有效的企业平台。');
    if (data.enterpriseMode && data.enterpriseMode !== provider) {
      throw new Error('企业登录模式已由管理员设置，请重新读取当前配置。');
    }
    data.enterpriseMode = provider;
    seedApprovalExamples(data);
    return provider;
  }, provider);
}
