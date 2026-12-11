import { storageKeys } from '../data/storageKeys';

import { defaultEnterpriseProvider, enterpriseProviders, historicalEnterpriseIdentity, isSameEnterpriseIdentity, mockEnterpriseIdentity, requireEnterpriseMode } from './identity';
import type { EnterpriseIdentity, EnterpriseProvider } from './identity';

// Each fixture provider is its own organization and identity namespace.
const demoEmployees = [
  { subject: 'employee-1001', name: '季然', department: '产品运营部' },
  { subject: 'employee-1002', name: '程语', department: '研发部' },
];

export const employees = enterpriseProviders.flatMap(({ id }) =>
  demoEmployees.map(employee => ({ ...mockEnterpriseIdentity(id, employee.subject), ...employee })));
const findEmployee = (identity: EnterpriseIdentity) => employees.find(employee => isSameEnterpriseIdentity(employee, identity));

const namespace = storageKeys.enterprisePrefix;
const keys = ['request', 'grant', 'proof', 'challenge'] as const;
type Key = typeof keys[number];

function put(key: Key, value: unknown) {
  sessionStorage.setItem(namespace + key, JSON.stringify(value));
}
function get<T>(key: Key): T | null {
  try { return JSON.parse(sessionStorage.getItem(namespace + key) ?? 'null'); }
  catch { return null; }
}
export function clearEnterpriseFlow() {
  try { for (const key of keys) sessionStorage.removeItem(namespace + key); }
  catch { /* Demo login and logout also work when browser storage is blocked. */ }
}
type Timed = { expires: number };
function isLive(value: Timed | null) { return value && value.expires > Date.now(); }

export interface DeviceReauthentication {
  userId: string;
  sessionNonce: string;
}

export function startRequest(mode: EnterpriseProvider | null, from?: string, deviceReauthentication?: DeviceReauthentication) {
  const provider = requireEnterpriseMode(mode);
  clearEnterpriseFlow();
  const state = crypto.randomUUID();
  put('request', { state, from, provider, deviceReauthentication, expires: Date.now() + 300_000 });
  return state;
}
type Request = Timed & {
  state: string;
  from?: string;
  provider?: EnterpriseProvider;
  deviceReauthentication?: DeviceReauthentication;
};
type StoredIdentity = { subject: string; identity?: EnterpriseIdentity };
const resolveIdentity = (record: StoredIdentity) => record.identity ?? historicalEnterpriseIdentity(record.subject);
type Grant = Request & StoredIdentity;
export function authorizeEmployee(state: string, subject: string, mode: EnterpriseProvider | null) {
  const provider = requireEnterpriseMode(mode);
  const request = get<Request>('request');
  if (!request || !isLive(request) || state !== request.state || (request.provider ?? defaultEnterpriseProvider) !== provider) {
    throw new Error('授权请求已失效，请重新发起企业登录。');
  }
  const identity = subject === 'external-visitor'
    ? { provider, organizationId: 'external-' + provider, subject: 'employee-1001' }
    : mockEnterpriseIdentity(provider, subject);
  if (!findEmployee(identity)) {
    sessionStorage.removeItem(namespace + 'grant');
    throw new Error('当前账号是非本公司员工，无权登录。');
  }
  put('grant', { ...request, subject, identity });
}

export function exchangeGrant(state: string | null, mode: EnterpriseProvider | null) {
  const provider = requireEnterpriseMode(mode);
  const request = get<Request>('request');
  const grant = get<Grant>('grant');
  if (!request || !isLive(request) || state !== request.state || !grant || !isLive(grant) || grant.state !== state
    || (request.provider ?? defaultEnterpriseProvider) !== provider || resolveIdentity(grant).provider !== provider
    || !findEmployee(resolveIdentity(grant))) {
    throw new Error('企业回调无效或已使用，请重新发起企业登录。');
  }
  clearEnterpriseFlow();
  put('proof', {
    subject: grant.subject, identity: resolveIdentity(grant), from: request.from,
    deviceReauthentication: request.deviceReauthentication, nonce: crypto.randomUUID(), expires: Date.now() + 1_800_000,
  });
}
type Proof = Timed & StoredIdentity & { nonce: string; from?: string; deviceReauthentication?: DeviceReauthentication };
export function requireProof(mode: EnterpriseProvider | null) {
  const proof = get<Proof>('proof');
  const employee = proof && findEmployee(resolveIdentity(proof));
  if (!proof || !isLive(proof) || !employee || employee.provider !== mode) {
    throw new Error('员工身份凭据已失效，请重新发起企业登录。');
  }
  return { ...proof, identity: resolveIdentity(proof), employee };
}
export function currentEmployee(mode: EnterpriseProvider | null) {
  try {
    const { employee, expires } = requireProof(mode);
    return { employee, expires };
  }
  catch { return undefined; }
}
export interface Challenge extends Timed {
  nonce: string;
  userId: string;
  proofNonce: string;
  secret?: string;
}
export function createChallenge(mode: EnterpriseProvider | null, userId: string, secret?: string) {
  const proof = requireProof(mode);
  put('challenge', { userId, proofNonce: proof.nonce, secret, nonce: crypto.randomUUID(), expires: Date.now() + 300_000 });
}
export function requireChallenge(mode: EnterpriseProvider | null): Challenge {
  const proof = requireProof(mode);
  const challenge = get<Challenge>('challenge');
  if (!challenge || !isLive(challenge) || proof.nonce !== challenge.proofNonce) {
    throw new Error('登录验证已失效，请重新发起企业登录。');
  }
  return challenge;
}
