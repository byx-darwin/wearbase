// RFC 6238 with a 160-bit SHA-1 key, six decimal digits and 30-second steps.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const issuer = 'Astryx Admin';

export function createSecret() {
  // Each byte supplies five independent random bits, with no modulo bias.
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => alphabet[byte & 31]).join('');
}

export function enrollmentUri(secret: string, account: string) {
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return 'otpauth://totp/' + encodeURIComponent(issuer) + ':' + encodeURIComponent(account) + '?' + params;
}

function decodeSecret(secret: string) {
  const encoded = secret.toUpperCase().replace(/=+$/, '');
  if (!encoded || /[^A-Z2-7]/.test(encoded)) return null;
  const key = new Uint8Array(Math.floor(encoded.length * 5 / 8));
  let bits = 0, buffer = 0, index = 0;
  for (const char of encoded) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      key[index++] = (buffer >> bits) & 255;
    }
  }
  return key.length ? key : null;
}

export async function matchingStep(secret: string, code: string): Promise<number | null> {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const bytes = decodeSecret(secret);
  if (!bytes) return null;
  if (!crypto.subtle) throw new Error('验证器需要在 HTTPS 或本机地址下使用。');
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const current = Math.floor(Date.now() / 30_000);
  for (const step of [current, current - 1, current + 1]) {
    if (step < 0) continue;
    const counter = new ArrayBuffer(8);
    new DataView(counter).setBigUint64(0, BigInt(step));
    const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter));
    const offset = digest.getUint8(digest.byteLength - 1) & 15;
    const value = ((digest.getUint32(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
    if (value === code) return step;
  }
  return null;
}

export async function verifyCode(secret: string, code: string): Promise<boolean> {
  return (await matchingStep(secret, code)) !== null;
}
