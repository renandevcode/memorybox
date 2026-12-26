// Gate runners (repo-preflight, gate-runner, publisher) intentionally set
// MEMORYBOX_ROLE=executor on the outer command environment (SEC-001/SEC-004).
// Clear any inherited executor role inside Vitest workers so unit/integration tests
// exercising interactive CLIs and MCP servers start cleanly without weakening
// production guards; tests covering the executor guard explicitly set
// MEMORYBOX_ROLE='executor' per test case.
if (process.env['MEMORYBOX_ROLE'] === 'executor') {
  delete process.env['MEMORYBOX_ROLE'];
}
