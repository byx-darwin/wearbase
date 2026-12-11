import type { Directory } from '../data/model';
import { matchingStep } from './totp';

export async function useFreshCode(data: Directory, actor: string, secret: string, code: string) {
  const step = await matchingStep(secret, code);
  if (step === null) throw new Error('验证码无效，请检查设备时间并重新输入。');
  const steps = data.verificationSteps ??= {};
  if (step <= (steps[actor] ?? -1)) throw new Error('验证码已使用，请等待验证器生成下一组数字。');
  steps[actor] = step;
}
