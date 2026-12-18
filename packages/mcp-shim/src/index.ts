export { ShimError, type ShimErrorCode, type ShimErrorOptions } from './errors.js';
export { DEFAULT_REQUEST_TIMEOUT_MS, loadShimConfig, type ShimConfig } from './config.js';
export { DaemonUdsClient, type DaemonUdsClientOptions } from './uds-client.js';
export { createMcpShimServer, type McpShimServerOptions } from './server.js';
