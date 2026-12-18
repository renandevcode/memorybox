import { err, ok, type Result } from '../result.js';

export const TEAM_NOTIFY_MAX_SUMMARY_LENGTH = 280;
export const TEAM_NOTIFY_UNTRUSTED_PREFIX = '[NOTIFY] ';

/**
 * Unicode bidirectional override/isolate/mark characters that can spoof display order
 * or hide malicious prompt/UI text (CVE-2021-42574 "Trojan Source" class).
 */
const BIDI_CONTROL_REGEX = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** Non-printable C0/C1 control characters (excluding \t, \n, \r which collapse to spaces). */
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** Zero-width and BOM invisible characters that can obfuscate secrets or keywords. */
const ZERO_WIDTH_CHARS_REGEX = /[\u200B-\u200D\uFEFF]/g;

/** Line breaks, tabs, and Unicode line/paragraph separators collapsed to single ASCII space. */
const WHITESPACE_COLLAPSE_REGEX = /[\r\n\t\u2028\u2029\s]+/g;

/** Markdown fenced code blocks neutralized so notices cannot escape data boundaries. */
const CODE_FENCE_REGEX = /`{3,}/g;

/**
 * Deterministically sanitizes a team notification summary:
 * - Rejects NUL bytes and Unicode bidi override/isolate controls (fail-closed);
 * - Strips remaining non-printable C0/C1 controls and zero-width characters;
 * - Collapses all line breaks/tabs/whitespace to single spaces (strict single-line);
 * - Neutralizes triple-backtick code fences (` ``` ` -> `'''`);
 * - Trims and enforces `1 <= length <= 280`.
 */
export function sanitizeNotificationSummary(
  raw: string,
  maxLength = TEAM_NOTIFY_MAX_SUMMARY_LENGTH,
): Result<string, string> {
  if (typeof raw !== 'string') {
    return err('Notification summary must be a string.');
  }

  if (raw.includes('\0')) {
    return err('Notification summary must not contain NUL bytes.');
  }

  if (BIDI_CONTROL_REGEX.test(raw)) {
    return err('Notification summary must not contain Unicode bidirectional control characters.');
  }

  const sanitized = raw
    .replace(DISALLOWED_CONTROL_CHARS_REGEX, '')
    .replace(ZERO_WIDTH_CHARS_REGEX, '')
    .replace(CODE_FENCE_REGEX, "'''")
    .replace(WHITESPACE_COLLAPSE_REGEX, ' ')
    .trim();

  if (sanitized.length === 0) {
    return err('Notification summary must not be empty after sanitization.');
  }

  if (sanitized.length > maxLength) {
    return err(`Notification summary exceeds maximum length of ${maxLength} characters.`);
  }

  return ok(sanitized);
}

/**
 * Formats a sanitized colleague notification with explicit untrusted framing (`[NOTIFY] `)
 * clamped within `maxChars` (default 280) so it is always recognized as data-only.
 */
export function formatUntrustedNotificationSummary(
  rawSummary: string,
  maxChars = TEAM_NOTIFY_MAX_SUMMARY_LENGTH,
): string {
  const sanitized = sanitizeNotificationSummary(rawSummary, Number.MAX_SAFE_INTEGER);
  const base = sanitized.ok
    ? sanitized.value
    : rawSummary
        .replace(/\0/g, '')
        .replace(BIDI_CONTROL_REGEX, '')
        .replace(DISALLOWED_CONTROL_CHARS_REGEX, '')
        .replace(ZERO_WIDTH_CHARS_REGEX, '')
        .replace(CODE_FENCE_REGEX, "'''")
        .replace(WHITESPACE_COLLAPSE_REGEX, ' ')
        .trim();

  const effectiveLimit = Math.max(TEAM_NOTIFY_UNTRUSTED_PREFIX.length + 1, maxChars);
  const alreadyPrefixed = base.startsWith(TEAM_NOTIFY_UNTRUSTED_PREFIX);
  const combined = alreadyPrefixed ? base : `${TEAM_NOTIFY_UNTRUSTED_PREFIX}${base}`;

  if (combined.length <= effectiveLimit) {
    return combined;
  }

  return `${combined.slice(0, effectiveLimit - 3).trimEnd()}...`;
}
