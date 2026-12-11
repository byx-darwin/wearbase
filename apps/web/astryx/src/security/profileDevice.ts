import type { Directory } from '../data/model';
import { updateOwnProfile } from '../data/repository';
import { createSecret } from './totp';
import { useFreshCode } from './verification';

type Member = Directory['users'][number];

export function activeDeviceReplacement(user: Member, nonce: string) {
  const pending = user.authenticatorReplacement;
  if (pending?.sessionNonce === nonce && Date.now() < pending.expiresAt) return pending;
}

function requireDeviceReplacement(user: Member, nonce: string) {
  const pending = activeDeviceReplacement(user, nonce);
  if (!pending) throw new Error('当前会话无权更换设备，请先重新验证登录。');
  return pending;
}

export function startAuthenticatorReplacement(code?: string) {
  return updateOwnProfile(async (user, nonce, data) => {
    let pending = activeDeviceReplacement(user, nonce);
    if (!user.enterprise) {
      const original = data.authenticators[user.id];
      if (original && (!pending || code !== undefined)) {
        if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('请输入原设备显示的 6 位动态码。');
        await useFreshCode(data, user.id, original, code);
      }
      pending ??= user.authenticatorReplacement = { sessionNonce: nonce, expiresAt: Date.now() + 300_000 };
    }
    if (!pending) pending = requireDeviceReplacement(user, nonce);
    pending.secret ??= createSecret();
    return { secret: pending.secret };
  });
}

export function confirmAuthenticatorReplacement(code: string) {
  return updateOwnProfile(async (user, nonce, data) => {
    const pending = requireDeviceReplacement(user, nonce);
    if (!pending.secret) throw new Error('请先生成新设备的绑定二维码。');
    // The replay counter belongs to the previous key. Failed confirmations
    // discard this draft and leave both its key and its counter in place.
    if (data.verificationSteps) delete data.verificationSteps[user.id];
    await useFreshCode(data, user.id, pending.secret, code);
    requireDeviceReplacement(user, nonce);
    data.authenticators[user.id] = pending.secret;
    delete user.authenticatorReplacement;
  });
}

export function cancelAuthenticatorReplacement() {
  return updateOwnProfile((user, nonce) => {
    if (user.authenticatorReplacement?.sessionNonce === nonce) delete user.authenticatorReplacement;
  });
}
