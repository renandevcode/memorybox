import type { CheckerOutcomeKind } from './types.js';

export function classifyCheckerFailure(diagnostic: string): CheckerOutcomeKind | undefined {
  if (/^bwrap:|sandbox violation|sandbox escape/m.test(diagnostic)) return 'SANDBOX_VIOLATION';
  if (
    /\b401\b.*unauthorized|invalid[_ ](?:api[_ ]key|credentials)|authentication[_ ](?:error|interrupted|failed)|not (?:logged|signed) in|missing bearer/i.test(
      diagnostic,
    )
  ) {
    return 'AUTH_ERROR';
  }
  if (
    /quota[_ ](?:exhausted|exceeded)|usage limit|hit your limit|insufficient_quota/i.test(
      diagnostic,
    )
  ) {
    return 'QUOTA_EXHAUSTED';
  }
  if (/\b429\b|rate[_ -]?limit|too many requests|resource_exhausted/i.test(diagnostic))
    return 'RATE_LIMIT';
  if (
    /\bHTTP\s+50[023]\b|status(?: code)?[ =:]+50[023]\b|50[023]\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout)|service unavailable|provider unavailable|overloaded/i.test(
      diagnostic,
    )
  )
    return 'PROVIDER_UNAVAILABLE';
  if (/deadline exceeded|\bETIMEDOUT\b|request timed out/i.test(diagnostic)) return 'INFRA_TIMEOUT';
  return undefined;
}
