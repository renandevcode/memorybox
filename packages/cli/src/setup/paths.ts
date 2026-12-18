import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientKind } from '@memorybox/core';
import { getDefaultDaemonPaths, type DaemonPaths } from '@memorybox/daemon';
import type { CliIo } from '../types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveHomeDir(io: Pick<CliIo, 'cwd' | 'env'>, homeFlag?: string): string {
  if (homeFlag !== undefined && homeFlag.trim().length > 0) {
    return path.resolve(io.cwd, homeFlag);
  }
  const envHome = io.env['HOME']?.trim();
  if (envHome !== undefined && envHome.length > 0) {
    return path.resolve(envHome);
  }
  const envUserProfile = io.env['USERPROFILE']?.trim();
  if (envUserProfile !== undefined && envUserProfile.length > 0) {
    return path.resolve(envUserProfile);
  }
  return path.resolve(os.homedir());
}

export function resolveBaseDir(
  io: Pick<CliIo, 'cwd' | 'env'>,
  baseDirFlag?: string,
  homeFlag?: string,
): string {
  if (baseDirFlag !== undefined && baseDirFlag.trim().length > 0) {
    return path.resolve(io.cwd, baseDirFlag);
  }
  const envMemoryBoxHome = io.env['MEMORYBOX_HOME']?.trim();
  if (envMemoryBoxHome !== undefined && envMemoryBoxHome.length > 0) {
    return path.resolve(io.cwd, envMemoryBoxHome);
  }
  return path.join(resolveHomeDir(io, homeFlag), '.memorybox');
}

export function resolveDaemonPaths(
  io: Pick<CliIo, 'cwd' | 'env'>,
  options: { readonly baseDirFlag?: string; readonly homeFlag?: string } = {},
): DaemonPaths {
  return getDefaultDaemonPaths(resolveBaseDir(io, options.baseDirFlag, options.homeFlag));
}

export function resolveClaudeConfigPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  return path.join(homeDir, '.claude.json');
}

export function resolveClaudeSettingsPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  return path.join(homeDir, '.claude', 'settings.json');
}

export function resolveCodexConfigPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  const codexHome = io.env['CODEX_HOME']?.trim();
  if (codexHome !== undefined && codexHome.length > 0) {
    return path.join(path.resolve(io.cwd, codexHome), 'config.toml');
  }
  return path.join(homeDir, '.codex', 'config.toml');
}

export function resolveCodexHooksPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  const codexHome = io.env['CODEX_HOME']?.trim();
  if (codexHome !== undefined && codexHome.length > 0) {
    return path.join(path.resolve(io.cwd, codexHome), 'hooks.json');
  }
  return path.join(homeDir, '.codex', 'hooks.json');
}

export function resolveAntigravityMcpConfigPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  return path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
}

export function resolveAntigravityHooksPath(
  io: Pick<CliIo, 'cwd' | 'env'>,
  homeDir: string,
  flag?: string,
): string {
  if (flag !== undefined && flag.trim().length > 0) {
    return path.resolve(io.cwd, flag);
  }
  return path.join(homeDir, '.gemini', 'config', 'hooks.json');
}

export function resolveClientTokenPath(runDir: string, clientKind: ClientKind): string {
  return path.join(runDir, `${clientKind}.token`);
}

function resolvePackageDistBin(
  packageSpecifier: string,
  fallbackRelativeFromCliRoot: string,
): string {
  try {
    const resolvedUrl = import.meta.resolve(packageSpecifier);
    const entryPath = fileURLToPath(resolvedUrl);
    return path.join(path.dirname(entryPath), 'bin.js');
  } catch {
    const cliRoot = path.resolve(__dirname, '..', '..');
    return path.resolve(cliRoot, fallbackRelativeFromCliRoot);
  }
}

export function resolveShimBinPath(cwd: string, override?: string): string {
  if (override !== undefined && override.trim().length > 0) {
    return path.resolve(cwd, override);
  }
  return resolvePackageDistBin('@memorybox/mcp-shim', '../mcp-shim/dist/bin.js');
}

export function resolveDaemonBinPath(cwd: string, override?: string): string {
  if (override !== undefined && override.trim().length > 0) {
    return path.resolve(cwd, override);
  }
  return resolvePackageDistBin('@memorybox/daemon', '../daemon/dist/bin.js');
}

export function resolveCliBinPath(cwd: string, override?: string): string {
  if (override !== undefined && override.trim().length > 0) {
    return path.resolve(cwd, override);
  }
  const cliRoot = path.resolve(__dirname, '..', '..');
  return path.join(cliRoot, 'dist', 'bin.js');
}

export function resolveDefaultUserId(env: Readonly<Record<string, string | undefined>>): string {
  const fromEnv = env['USER']?.trim() || env['USERNAME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  try {
    const username = os.userInfo().username.trim();
    if (username.length > 0) {
      return username;
    }
  } catch {
    // Fallback below when OS userInfo is unavailable in container/headless env.
  }
  return 'local-dev';
}
