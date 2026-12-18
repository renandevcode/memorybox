/** Test-only HMAC key (>= 32 bytes). CI may override it via SYNC_HUB_SESSION_SECRET. */
export const TEST_SESSION_SECRET =
  process.env['SYNC_HUB_SESSION_SECRET'] ?? 'memorybox-test-session-secret-0123456789abcdef';
