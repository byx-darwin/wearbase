export type SmsTemplateFields = { channelId: string; name: string; signName: string; templateId: string; templateText: string };
export type SmsScenarioFields = {
  name: string;
  templateId: string;
  ttlSeconds: number;
  resendSeconds: number;
  maxAttempts: number;
};

export type SmsChannel = Readonly<{ id: string; provider: 'ALIYUN_SMS' | 'TENCENT_SMS'; name: string }>;
export type SmsTemplate = SmsTemplateFields & { id: string };
export type SmsScenario = SmsScenarioFields & { id: string };

export type SmsConfigChange =
  | { kind: 'template'; id?: string; fields: SmsTemplateFields }
  | { kind: 'scenario'; id?: string; fields: SmsScenarioFields };

export const smsChannels: readonly SmsChannel[] = [
  { id: 'ALIYUN_SMS', provider: 'ALIYUN_SMS', name: '阿里云短信' },
  { id: 'TENCENT_SMS', provider: 'TENCENT_SMS', name: '腾讯云短信' },
];

export const defaultSmsPolicy = { ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5 };
export const smsPolicyLimits = { minTtlSeconds: 30, maxTtlSeconds: 1800, minResendSeconds: 1, maxAttempts: 10 };
export const otpDigits = 6;

interface SmsChallenge {
  id: string;
  scenarioId: string;
  phone: string;
  sessionNonce: string;
  code: string;
  expiresAt: number;
  resendAt: number;
  maxAttempts: number;
  failures: number;
  used: boolean;
}

export interface SmsState {
  revision: number;
  templates: SmsTemplate[];
  scenarios: SmsScenario[];
  challenges: SmsChallenge[];
}

export interface SmsConfig extends Omit<SmsState, 'challenges'> {
  channels: readonly SmsChannel[];
}

export const smsVariablePattern = /\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g;
export function variableNames(template: string) {
  return [...new Set(Array.from(template.matchAll(smsVariablePattern), match => match[1]))];
}

export function supportsOtp(templateText: string) {
  const names = variableNames(templateText);
  return names.length === 1 && names[0] === 'code';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function loadSmsState(stored?: unknown): SmsState {
  const empty: SmsState = { revision: 0, templates: [], scenarios: [], challenges: [] };
  if (!isRecord(stored)) return empty;
  if (Array.isArray(stored.templates) && Array.isArray(stored.scenarios)) {
    return {
      revision: typeof stored.revision === 'number' ? stored.revision : 0,
      templates: stored.templates,
      scenarios: stored.scenarios,
      challenges: Array.isArray(stored.challenges) ? stored.challenges : [],
    };
  }

  for (const channel of smsChannels) {
    const legacy = stored[channel.id];
    if (!isRecord(legacy)) continue;
    const { signName, templateId, templateText } = legacy;
    if (typeof signName !== 'string' || typeof templateId !== 'string' || typeof templateText !== 'string') continue;
    const id = 'legacy-' + channel.id;
    empty.templates.push({ id, channelId: channel.id, name: channel.name + '模板', signName, templateId, templateText });
    if (supportsOtp(templateText)) {
      empty.scenarios.push({ id: 'otp-' + channel.id, name: channel.name + '验证码', templateId: id, ...defaultSmsPolicy });
    }
  }
  return empty;
}
