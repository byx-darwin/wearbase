import { readSessionNonce } from '../data/repository';
import { integrationAction } from './integrationAccess';
import { otpDigits, smsChannels, smsPolicyLimits, smsVariablePattern, supportsOtp, variableNames } from './smsModel';
import type { SmsConfig, SmsConfigChange, SmsScenario, SmsState, SmsTemplate } from './smsModel';

const maxChallenges = 1000;

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function name(value: unknown, label: string) {
  const normalized = text(value);
  if (!normalized || new TextEncoder().encode(normalized).length > 128 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error('请输入有效的' + label + '。');
  }
  return normalized;
}

function entityId(id: unknown, entities: readonly { id: string }[]) {
  if (id === undefined) return crypto.randomUUID();
  if (typeof id !== 'string' || !entities.some(item => item.id === id)) {
    throw new Error('配置已变更，请重新读取后再操作。');
  }
  return id;
}

function upsert<T extends { id: string }>(list: T[], item: T) {
  const index = list.findIndex(existing => existing.id === item.id);
  if (index < 0) list.push(item);
  else list[index] = item;
}

function saveTemplate(state: SmsState, change: Extract<SmsConfigChange, { kind: 'template' }>): SmsTemplate {
  const { fields } = change;
  const id = entityId(change.id, state.templates);
  const channel = smsChannels.find(item => item.id === fields?.channelId);
  if (!channel) throw new Error('请选择可用的短信通道。');
  const signName = name(fields?.signName, '短信签名');
  const templateId = text(fields?.templateId);
  const templatePattern = channel.provider === 'ALIYUN_SMS' ? /^SMS_\d{1,24}$/ : /^\d{1,24}$/;
  if (!templatePattern.test(templateId)) throw new Error('云端模板 ID 格式与所选提供方不符。');
  const templateText = text(fields?.templateText);
  if (!templateText || templateText.length > 1000 ||
      /\{\{|\}\}/.test(templateText.replace(smsVariablePattern, '')) || variableNames(templateText).length > 12) {
    throw new Error('请输入有效的短信正文，变量格式为 {{name}}。');
  }
  if (state.scenarios.some(scene => scene.templateId === id) && !supportsOtp(templateText)) {
    throw new Error('验证码场景正在使用此模板，正文须包含 {{code}} 且仅使用此变量。');
  }
  const template: SmsTemplate = { id, channelId: channel.id, name: name(fields?.name, '模板名称'), signName, templateId, templateText };
  upsert(state.templates, template);
  return template;
}

function saveScenario(state: SmsState, change: Extract<SmsConfigChange, { kind: 'scenario' }>): SmsScenario {
  const { fields } = change;
  const id = entityId(change.id, state.scenarios);
  const template = state.templates.find(item => item.id === fields?.templateId);
  if (!template || !supportsOtp(template.templateText)) {
    throw new Error('请选择含有 {{code}} 且仅使用此变量的短信模板。');
  }
  const scenarioName = name(fields?.name, '场景名称');
  if (state.scenarios.some(item => item.id !== id && item.name === scenarioName)) throw new Error('已有同名验证码场景。');
  const { ttlSeconds, resendSeconds, maxAttempts } = fields;
  const limits = smsPolicyLimits;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < limits.minTtlSeconds || ttlSeconds > limits.maxTtlSeconds) {
    throw new Error(`有效期须为 ${limits.minTtlSeconds} 至 ${limits.maxTtlSeconds} 秒内的整数。`);
  }
  if (!Number.isInteger(resendSeconds) || resendSeconds < limits.minResendSeconds || resendSeconds > ttlSeconds) {
    throw new Error('重发间隔须为正整数，且不能超过有效期。');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > limits.maxAttempts) {
    throw new Error(`最多错误次数须为 1 至 ${limits.maxAttempts} 内的整数。`);
  }
  const scenario = { id, name: scenarioName, templateId: template.id, ttlSeconds, resendSeconds, maxAttempts };
  upsert(state.scenarios, scenario);
  return scenario;
}

export function readSmsConfig(actor: string) {
  return integrationAction('sms', 'read', actor, (data): SmsConfig => {
    const { revision, templates, scenarios } = data.integrations.sms;
    return { revision, channels: smsChannels, templates, scenarios };
  });
}

export function saveSmsConfig(actor: string, change: SmsConfigChange, expectedRevision: number) {
  return integrationAction('sms', 'save', actor, data => {
    const state = data.integrations.sms;
    if (change?.kind !== 'template' && change?.kind !== 'scenario') throw new Error('请选择短信模板或验证码场景。');
    if (expectedRevision !== state.revision) throw new Error('短信配置已变更，请重新读取后再操作。');
    const saved = change.kind === 'template' ? saveTemplate(state, change) : saveScenario(state, change);
    state.revision++;
    return saved;
  });
}

function renderSms(template: SmsTemplate, values: Record<string, string>) {
  for (const name of variableNames(template.templateText)) {
    const value = values && Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > 160) throw new Error('请填写短信变量，每项最多 160 字。');
  }
  return `【${template.signName}】` + template.templateText.replace(smsVariablePattern, (_, name: string) => values[name]);
}

export function previewSms(actor: string, templateId: string, values: Record<string, string>) {
  return integrationAction('sms', 'readTest', actor, data => {
    const template = data.integrations.sms.templates.find(item => item.id === templateId);
    if (!template) throw new Error('请选择已保存的短信模板。');
    return { content: renderSms(template, values) };
  });
}

function normalizePhone(value: unknown) {
  const phone = text(value);
  if (/^1\d{10}$/.test(phone)) return '+86' + phone;
  if (/^\+[1-9]\d{7,14}$/.test(phone)) return phone;
  throw new Error('请输入 11 位中国大陆手机号或带国家区号的国际号码。');
}

function newCode(excluded: Set<string>) {
  const range = 10 ** otpDigits;
  const cutoff = 2 ** 32 - (2 ** 32 % range);
  const random = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(random);
    if (random[0] >= cutoff) continue;
    const code = String(random[0] % range).padStart(otpDigits, '0');
    if (!excluded.has(code)) return code;
  }
}

export function testSms(actor: string, scenarioId: string, phone: string) {
  return integrationAction('sms', 'writeTest', actor, data => {
    const number = normalizePhone(phone);
    const state = data.integrations.sms;
    const scenario = state.scenarios.find(item => item.id === scenarioId);
    if (!scenario) throw new Error('请选择已保存的验证码场景。');
    const template = state.templates.find(item => item.id === scenario.templateId);
    if (!template || !supportsOtp(template.templateText)) throw new Error('此场景需要有效的验证码模板。');
    if (!smsChannels.some(item => item.id === template.channelId)) throw new Error('此模板需要可用的短信通道。');

    const now = Date.now();
    const previous = state.challenges.find(item => item.scenarioId === scenarioId && item.phone === number);
    if (previous && now < previous.resendAt) {
      throw new Error(`请在 ${Math.ceil((previous.resendAt - now) / 1000)} 秒后重发验证码。`);
    }
    const retained = state.challenges.filter(item => item !== previous && now < Math.max(item.expiresAt, item.resendAt));
    if (retained.length >= maxChallenges) throw new Error('当前待验证的短信较多，请稍后重试。');
    const excluded = new Set(retained.map(item => item.code));
    if (previous) excluded.add(previous.code);
    const demoCode = newCode(excluded);
    const challengeId = crypto.randomUUID();
    const expiresAt = now + scenario.ttlSeconds * 1000;
    const resendAt = now + scenario.resendSeconds * 1000;
    state.challenges = [...retained, {
      id: challengeId, scenarioId, phone: number, sessionNonce: readSessionNonce(), code: demoCode,
      expiresAt, resendAt, maxAttempts: scenario.maxAttempts, failures: 0, used: false,
    }];
    return { challengeId, demoCode, expiresAt, resendAt, content: renderSms(template, { code: demoCode }) };
  });
}

export async function verifySmsCode(actor: string, scenarioId: string, phone: string, challengeId: string, code: string) {
  const error = await integrationAction('sms', 'verify', actor, data => {
    const number = normalizePhone(phone);
    const challenge = data.integrations.sms.challenges.find(item =>
      item.id === challengeId && item.scenarioId === scenarioId && item.phone === number &&
      item.sessionNonce === readSessionNonce(),
    );
    if (!challenge || challenge.used || Date.now() >= challenge.expiresAt) return '验证码已失效，请重新发送。';
    if (challenge.failures >= challenge.maxAttempts) return '验证码错误次数已达上限，请重新发送。';
    if (challenge.code !== code) {
      challenge.failures++;
      return challenge.failures < challenge.maxAttempts ? '验证码错误。' : '验证码错误次数已达上限，请重新发送。';
    }
    challenge.used = true;
    return null;
  });
  // Persist the failed attempt under the directory lock before returning an HTTP error.
  if (error) throw new Error(error);
  return { verified: true };
}
