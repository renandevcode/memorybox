import { redactText } from '@memorybox/redaction';

/** SEC-008: every string leaving the learning pipeline passes through `@memorybox/redaction`. */
export function redactString(value: string): string {
  return redactText(value).redacted;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
