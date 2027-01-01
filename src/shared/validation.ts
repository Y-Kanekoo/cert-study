/** 継承プロパティへの書き込みに使われうる名前。ID としても JSON のキーとしても受け付けない */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && !FORBIDDEN_KEYS.has(value);
}
