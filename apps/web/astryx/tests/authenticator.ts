import { createHmac } from 'node:crypto';

export function codeFor(secret: string, time: number) {
  const bits = [...secret].map(char => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const bytes = createHmac('sha1', key).update(counter).digest();
  return ((bytes.readUInt32BE(bytes[19] & 15) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}
