export const enterpriseProviders = [
  { id: 'wecom', name: '企业微信' },
  { id: 'dingtalk', name: '钉钉' },
  { id: 'feishu', name: '飞书' },
] as const;

export type EnterpriseProvider = typeof enterpriseProviders[number]['id'];

export interface EnterpriseIdentity {
  provider: EnterpriseProvider;
  organizationId: string;
  subject: string;
}

export const defaultEnterpriseProvider: EnterpriseProvider = 'feishu';

export function enterpriseProviderName(provider: EnterpriseProvider) {
  return enterpriseProviders.find(item => item.id === provider)?.name ?? provider;
}

export function mockEnterpriseIdentity(provider: EnterpriseProvider, subject: string): EnterpriseIdentity {
  return { provider, organizationId: 'demo-' + provider, subject };
}

export function historicalEnterpriseIdentity(subject: string) {
  return mockEnterpriseIdentity(defaultEnterpriseProvider, subject);
}

export function isSameEnterpriseIdentity(left: EnterpriseIdentity, right: EnterpriseIdentity) {
  return left.provider === right.provider && left.organizationId === right.organizationId && left.subject === right.subject;
}

export function enterpriseAccountLabel(identity: EnterpriseIdentity) {
  return enterpriseProviderName(identity.provider) + ' · ' + identity.subject;
}

export const enterpriseSetupPath = '/setup/enterprise';

export function isEnterpriseProvider(value: unknown): value is EnterpriseProvider {
  return enterpriseProviders.some(provider => provider.id === value);
}

export function requireEnterpriseMode(mode: EnterpriseProvider | null): EnterpriseProvider {
  if (!mode) throw new Error('企业登录尚未初始化。');
  return mode;
}
