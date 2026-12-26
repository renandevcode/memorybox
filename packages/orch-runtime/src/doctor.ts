import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
import { resolveMemoryBoxContextConfig } from './context-client.js';
import { resolveMemoryBoxReviewConfig } from './review-client.js';
import { resolveDefaultMemoryBoxSocketPath } from './outbox-drainer.js';
import {
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  resolveSandboxEmptyDir,
  type BwrapProbeResult,
} from './sandbox.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  readonly id: string;
  readonly status: DoctorCheckStatus;
  readonly message: string;
  readonly remediation?: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checked_at: string;
  readonly user: string;
  readonly effective_path: string;
  readonly checks: readonly DoctorCheckResult[];
  readonly summary: string;
}

export interface RunOrchDoctorOptions {
  readonly orchestratorHome?: string;
  readonly homeDir?: string;
  readonly pathEnv?: string;
  readonly socketPath?: string;
  readonly bwrapBinary?: string;
  readonly minFreeBytes?: number;
  readonly nowMs?: number;
  /** Optional environment override for deterministic token presence checks (never logged). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
  /** Optional custom command runner for deterministic unit tests. */
  readonly execSyncProbe?: (
    executable: string,
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
  ) => { readonly ok: boolean; readonly stdout: string; readonly stderr: string };
}

const DEFAULT_DOCTOR_MIN_FREE_BYTES = 500 * 1024 * 1024; // 500 MiB

export function buildEffectiveDaemonPath(
  homeDir: string = os.homedir(),
  currentPath: string = process.env['PATH'] ?? '',
): string {
  const candidates = [
    ...currentPath.split(path.delimiter).filter((seg) => seg.trim().length > 0),
    path.join(homeDir, '.local', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return Array.from(new Set(candidates)).join(path.delimiter);
}

export function findExecutableOnPath(binary: string, pathEnv: string): string | null {
  if (path.isAbsolute(binary)) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch {
      return null;
    }
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

function isSameOrSubpath(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getMaskedSensitiveDirs(homeDir: string, orchestratorHome: string): readonly string[] {
  return [
    path.resolve(orchestratorHome),
    path.resolve(homeDir, '.memorybox'),
    path.resolve(homeDir, '.orchestrator'),
    path.resolve(homeDir, '.codex'),
    path.resolve(homeDir, '.gemini', 'antigravity-cli'),
    path.resolve(homeDir, '.config', 'antigravity'),
    path.resolve(homeDir, '.cache', 'antigravity'),
  ];
}

export function checkMaskedBinarySymlinks(input: {
  readonly binaries: readonly string[];
  readonly pathEnv: string;
  readonly homeDir: string;
  readonly orchestratorHome: string;
}): DoctorCheckResult {
  const maskedDirs = getMaskedSensitiveDirs(input.homeDir, input.orchestratorHome);
  const violations: string[] = [];

  for (const bin of input.binaries) {
    const resolvedEntry = findExecutableOnPath(bin, input.pathEnv);
    if (resolvedEntry === null) continue;
    try {
      const lstat = fs.lstatSync(resolvedEntry);
      if (!lstat.isSymbolicLink()) continue;
      const realTarget = fs.realpathSync(resolvedEntry);
      const hittingMask = maskedDirs.find((mask) => isSameOrSubpath(mask, realTarget));
      if (hittingMask !== undefined) {
        violations.push(`${bin} (${resolvedEntry} -> ${realTarget} inside masked ${hittingMask})`);
      }
    } catch {
      violations.push(`${bin} (${resolvedEntry} has a broken symlink)`);
    }
  }

  if (violations.length > 0) {
    return {
      id: 'masked_symlinks',
      status: 'fail',
      message: redactText(
        `Symlink aponta para diretório mascarado no bwrap: ${violations.join('; ')}`,
      ).redacted,
      remediation:
        'Reinstale o binário fora de ~/.codex, ~/.memorybox ou ~/.orchestrator (ex.: ~/.local/bin) sem symlink para pastas mascaradas.',
    };
  }

  return {
    id: 'masked_symlinks',
    status: 'pass',
    message:
      'Nenhum binário de executor aponta via symlink para diretórios mascarados (~/.codex, ~/.memorybox, ~/.orchestrator).',
  };
}

function probeUnixSocket(
  socketPath: string,
  timeoutMs = 600,
): Promise<{
  readonly reachable: boolean;
  readonly detail: string;
}> {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) {
      resolve({ reachable: false, detail: `Socket ausente em ${socketPath}` });
      return;
    }
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (reachable: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ reachable, detail });
    };
    const timer = setTimeout(() => {
      finish(false, `Timeout ao conectar em ${socketPath}`);
    }, timeoutMs);
    socket.once('connect', () => finish(true, `Conectado a ${socketPath}`));
    socket.once('error', (err) => finish(false, err.message));
  });
}

function defaultExecProbe(
  executable: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(executable, [...argv], {
    env: { ...env },
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.error === undefined && res.status === 0,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.error ? res.error.message : (res.stderr ?? '')).trim(),
  };
}

function checkLingerStatus(user: string): DoctorCheckResult {
  const lingerFile = `/var/lib/systemd/linger/${user}`;
  if (fs.existsSync(lingerFile)) {
    return {
      id: 'loginctl_linger',
      status: 'pass',
      message: `loginctl linger habilitado para "${user}" (${lingerFile}).`,
    };
  }
  const probe = spawnSync('loginctl', ['show-user', user, '-p', 'Linger', '--value'], {
    encoding: 'utf8',
    timeout: 3_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (probe.error === undefined && probe.status === 0) {
    const val = (probe.stdout ?? '').trim().toLowerCase();
    if (val === 'yes') {
      return {
        id: 'loginctl_linger',
        status: 'pass',
        message: `loginctl linger habilitado para "${user}".`,
      };
    }
    return {
      id: 'loginctl_linger',
      status: 'warn',
      message: `loginctl linger está desativado para "${user}" (Linger=${val || 'no'}).`,
      remediation: `Execute: sudo loginctl enable-linger ${user} (necessário para o orch-daemon continuar rodando sem sessão gráfica ativa).`,
    };
  }
  return {
    id: 'loginctl_linger',
    status: 'warn',
    message: 'Não foi possível verificar loginctl linger neste ambiente.',
    remediation: `No host Linux, confirme com: sudo loginctl enable-linger ${user}`,
  };
}

function checkDiskSpace(targetDir: string, minFreeBytes: number): DoctorCheckResult {
  let probeDir = path.resolve(targetDir);
  while (!fs.existsSync(probeDir) && path.dirname(probeDir) !== probeDir) {
    probeDir = path.dirname(probeDir);
  }
  try {
    const stats = fs.statfsSync(probeDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const freeMiB = Math.round(freeBytes / (1024 * 1024));
    const minMiB = Math.round(minFreeBytes / (1024 * 1024));
    if (freeBytes < minFreeBytes) {
      return {
        id: 'disk_space',
        status: 'fail',
        message: `Espaço em disco insuficiente em ${probeDir}: ${freeMiB} MiB livre (mínimo ${minMiB} MiB).`,
        remediation: 'Libere espaço em disco antes de iniciar execuções do orquestrador.',
      };
    }
    return {
      id: 'disk_space',
      status: 'pass',
      message: `Espaço em disco saudável em ${probeDir}: ${freeMiB} MiB disponíveis.`,
    };
  } catch (err) {
    return {
      id: 'disk_space',
      status: 'warn',
      message: `Não foi possível medir espaço livre em ${probeDir}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const AGY_TOKEN_FILENAMES = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
] as const;

function readPolicyConfiguredAdapters(orchestratorHome: string): ReadonlySet<string> {
  const adapters = new Set<string>();
  const policyPath = path.join(orchestratorHome, 'policy.json');
  try {
    const rawText = fs.readFileSync(policyPath, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return adapters;
    }
    const obj = parsed as Record<string, unknown>;
    const collect = (entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return;
      const adapter = (entry as Record<string, unknown>)['adapter'];
      if (typeof adapter === 'string' && adapter.trim().length > 0) {
        adapters.add(adapter.trim().toLowerCase());
      }
    };
    collect(obj['maker']);
    if (Array.isArray(obj['makers'])) {
      for (const item of obj['makers']) collect(item);
    }
    if (Array.isArray(obj['checkers'])) {
      for (const item of obj['checkers']) collect(item);
    }
  } catch {
    // Missing or unreadable policy.json — skip policy-gated auth probes
  }
  return adapters;
}

export function checkAgyFileBackedAuth(homeDir: string): DoctorCheckResult {
  const tokenDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  const found: string[] = [];
  const unsafePerms: string[] = [];
  for (const name of AGY_TOKEN_FILENAMES) {
    const candidate = path.join(tokenDir, name);
    try {
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile()) continue;
      if ((stat.mode & 0o077) !== 0) {
        unsafePerms.push(name);
      } else {
        found.push(name);
      }
    } catch {
      // ignore missing token file
    }
  }

  if (unsafePerms.length > 0 && found.length === 0) {
    return {
      id: 'agy_auth',
      status: 'fail',
      message: `Credencial do agy em ${tokenDir} com permissões abertas (${unsafePerms.join(', ')}); o sandbox exige arquivo privado (0600).`,
      remediation:
        'Execute: chmod 600 ~/.gemini/antigravity-cli/antigravity-oauth-token* ou AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login',
    };
  }

  if (found.length === 0) {
    return {
      id: 'agy_auth',
      status: 'fail',
      message: `Nenhum arquivo antigravity-oauth-token* encontrado em ${tokenDir} (obrigatório para executar agy dentro do bwrap).`,
      remediation: 'Execute no host: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login',
    };
  }

  return {
    id: 'agy_auth',
    status: 'pass',
    message: `Credencial file-backed do agy pronta em ${tokenDir} (${found.join(', ')}).`,
  };
}

function parseCredentialExpiryMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function checkClaudeOAuthCredentials(
  homeDir: string,
  nowMs: number = Date.now(),
): DoctorCheckResult {
  const credPath = path.join(homeDir, '.claude', '.credentials.json');
  if (!fs.existsSync(credPath)) {
    return {
      id: 'claude_auth',
      status: 'fail',
      message: `Credenciais OAuth do Claude ausentes em ${credPath}.`,
      remediation: 'Execute no host: claude /login',
    };
  }
  try {
    const raw = fs.readFileSync(credPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        id: 'claude_auth',
        status: 'fail',
        message: `Arquivo ${credPath} inválido (JSON não-objeto).`,
        remediation: 'Execute no host: claude /login',
      };
    }
    const oauth = (parsed as Record<string, unknown>)['claudeAiOauth'];
    if (typeof oauth !== 'object' || oauth === null || Array.isArray(oauth)) {
      return {
        id: 'claude_auth',
        status: 'fail',
        message: `Seção claudeAiOauth ausente em ${credPath}.`,
        remediation: 'Execute no host: claude /login',
      };
    }
    const expiresAtMs = parseCredentialExpiryMs((oauth as Record<string, unknown>)['expiresAt']);
    if (expiresAtMs === null) {
      return {
        id: 'claude_auth',
        status: 'fail',
        message: `Campo expiresAt ausente ou inválido em ${credPath}.`,
        remediation: 'Execute no host: claude /login',
      };
    }
    const expiresIso = new Date(expiresAtMs).toISOString();
    if (expiresAtMs <= nowMs) {
      return {
        id: 'claude_auth',
        status: 'fail',
        message: `Token OAuth do Claude em ${credPath} está expirado (expirou em ${expiresIso}); dentro do bwrap somente-leitura não é possível renovar.`,
        remediation: 'Execute no host: claude /login',
      };
    }
    return {
      id: 'claude_auth',
      status: 'pass',
      message: `Token OAuth do Claude em ${credPath} válido até ${expiresIso}.`,
    };
  } catch (err) {
    return {
      id: 'claude_auth',
      status: 'fail',
      message: redactText(
        `Falha ao ler ${credPath}: ${err instanceof Error ? err.message : String(err)}`,
      ).redacted,
      remediation: 'Execute no host: claude /login',
    };
  }
}

function readEnvFileTokenOverlay(
  orchestratorHome: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
  const hasContext =
    (baseEnv['ORCH_CONTEXT_TOKEN']?.trim().length ?? 0) > 0 ||
    (baseEnv['MEMORYBOX_TOKEN']?.trim().length ?? 0) > 0;
  const hasReview = (baseEnv['ORCH_REVIEW_TOKEN']?.trim().length ?? 0) > 0;
  if (hasContext && hasReview) {
    return baseEnv;
  }
  const envPath = path.join(orchestratorHome, '.env');
  let raw: string;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return baseEnv;
  }
  const overlay: Record<string, string | undefined> = { ...baseEnv };
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key !== 'ORCH_CONTEXT_TOKEN' && key !== 'MEMORYBOX_TOKEN' && key !== 'ORCH_REVIEW_TOKEN') {
      continue;
    }
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    }
    if (val.length > 0 && (overlay[key]?.trim().length ?? 0) === 0) {
      overlay[key] = val;
    }
  }
  return overlay;
}

/**
 * Mandatory host preflight (`orch doctor`, Fase 2.2-A):
 * Runs probes under the same user, effective daemon `PATH`, and real `bwrap` sandbox used by
 * `orch-daemon`: validates `bwrap`, `codex`, `codex-code-mode-host`, `agy`, masked symlinks,
 * `daemon.sock`, free disk space, `loginctl enable-linger`, and `systemd-inhibit`.
 */
export async function runOrchDoctor(options: RunOrchDoctorOptions = {}): Promise<DoctorReport> {
  const homeDir = options.homeDir ?? os.homedir();
  const orchestratorHome = options.orchestratorHome ?? path.join(homeDir, '.orchestrator');
  const effectivePath = options.pathEnv ?? buildEffectiveDaemonPath(homeDir);
  const bwrapBinary = options.bwrapBinary ?? 'bwrap';
  const socketPath = options.socketPath ?? resolveDefaultMemoryBoxSocketPath();
  const minFreeBytes = options.minFreeBytes ?? DEFAULT_DOCTOR_MIN_FREE_BYTES;
  const user = os.userInfo().username;
  const execProbe = options.execSyncProbe ?? defaultExecProbe;

  const checks: DoctorCheckResult[] = [];

  // 1. bwrap availability
  const bwrapProbe = (options.probeBwrap ?? probeBwrapAvailability)(bwrapBinary);
  checks.push(
    bwrapProbe.available
      ? {
          id: 'bwrap',
          status: 'pass',
          message: 'Sandbox Linux (bwrap) operacional com --unshare-user e --unshare-pid.',
        }
      : {
          id: 'bwrap',
          status: 'fail',
          message: redactText(
            `Sandbox bwrap indisponível: ${bwrapProbe.reason ?? 'falha desconhecida'}`,
          ).redacted,
          remediation:
            'Instale bubblewrap e habilite user namespaces (verifique AppArmor/sysctl kernel.unprivileged_userns_clone).',
        },
  );

  // 2. Symlinks pointing into masked dirs (~/.codex, ~/.memorybox, ~/.orchestrator)
  checks.push(
    checkMaskedBinarySymlinks({
      binaries: ['codex', 'codex-code-mode-host', 'agy', 'claude'],
      pathEnv: effectivePath,
      homeDir,
      orchestratorHome,
    }),
  );

  // Prepare temporary worktree dir for real bwrap CLI probes
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-doctor-'));
  const probeWorktree = path.join(probeRoot, 'work');
  fs.mkdirSync(probeWorktree, { recursive: true, mode: 0o700 });
  const emptyRoDir = resolveSandboxEmptyDir(probeRoot);

  const probeBinaryInBwrap = (
    id: string,
    binary: string,
    args: readonly string[],
    remediation: string,
  ): DoctorCheckResult => {
    const resolved = findExecutableOnPath(binary, effectivePath);
    if (resolved === null) {
      return {
        id,
        status: 'fail',
        message: `Binário "${binary}" não encontrado no PATH efetivo do daemon.`,
        remediation,
      };
    }
    if (!bwrapProbe.available) {
      return {
        id,
        status: 'fail',
        message: `Não foi possível validar "${binary}" dentro do bwrap porque o sandbox está indisponível.`,
        remediation,
      };
    }
    try {
      const cmd = buildExecutorSandboxCommand({
        worktreeDir: probeWorktree,
        emptyRoDir,
        homeDir,
        bwrapBinary,
        pathEnv: effectivePath,
        maskDirs: [orchestratorHome],
        networkDisabled: true,
        worktreeReadOnly: true,
        command: [resolved, ...args],
      });
      const res = execProbe(cmd.executable, cmd.argv, cmd.env);
      if (!res.ok) {
        return {
          id,
          status: 'fail',
          message: redactText(
            `Falha ao executar "${binary}" dentro do bwrap: ${res.stderr || res.stdout || 'exit != 0'}`,
          ).redacted.slice(0, 300),
          remediation,
        };
      }
      const firstLine = (res.stdout || res.stderr).split(/\r?\n/)[0]?.trim() ?? 'ok';
      return {
        id,
        status: 'pass',
        message: redactText(`${binary} operacional dentro do bwrap (${firstLine || 'ok'}).`)
          .redacted,
      };
    } catch (err) {
      return {
        id,
        status: 'fail',
        message: redactText(
          `Erro ao montar sandbox para "${binary}": ${err instanceof Error ? err.message : String(err)}`,
        ).redacted,
        remediation,
      };
    }
  };

  try {
    // 3. codex inside real bwrap
    checks.push(
      probeBinaryInBwrap(
        'codex',
        'codex',
        ['--version'],
        'Instale o Codex CLI no PATH do daemon (~/.local/bin ou ~/.nvm) e valide fora de pastas mascaradas.',
      ),
    );

    // 4. codex-code-mode-host inside real bwrap
    const codeModeHostPath = findExecutableOnPath('codex-code-mode-host', effectivePath);
    if (codeModeHostPath === null) {
      checks.push({
        id: 'codex_code_mode_host',
        status: 'fail',
        message: 'Binário "codex-code-mode-host" não encontrado no PATH efetivo do daemon.',
        remediation:
          'Garanta que codex-code-mode-host esteja instalado em ~/.local/bin (sem symlink para ~/.codex).',
      });
    } else if (!bwrapProbe.available) {
      checks.push({
        id: 'codex_code_mode_host',
        status: 'fail',
        message:
          'Não foi possível validar "codex-code-mode-host" dentro do bwrap porque o sandbox está indisponível.',
        remediation: 'Corrija o bwrap primeiro e reexecute `orch doctor`.',
      });
    } else {
      const cmd = buildExecutorSandboxCommand({
        worktreeDir: probeWorktree,
        emptyRoDir,
        homeDir,
        bwrapBinary,
        pathEnv: effectivePath,
        maskDirs: [orchestratorHome],
        networkDisabled: true,
        worktreeReadOnly: true,
        command: ['/usr/bin/test', '-x', codeModeHostPath],
      });
      const res = execProbe(cmd.executable, cmd.argv, cmd.env);
      checks.push(
        res.ok
          ? {
              id: 'codex_code_mode_host',
              status: 'pass',
              message: `codex-code-mode-host acessível e executável dentro do bwrap (${codeModeHostPath}).`,
            }
          : {
              id: 'codex_code_mode_host',
              status: 'fail',
              message: redactText(
                `codex-code-mode-host inacessível dentro do bwrap (${codeModeHostPath}): ${res.stderr || 'não executável'}`,
              ).redacted,
              remediation:
                'Verifique permissões e garanta que codex-code-mode-host não esteja em ou apontando para ~/.codex.',
            },
      );
    }

    // 5. agy inside real bwrap
    checks.push(
      probeBinaryInBwrap(
        'agy',
        'agy',
        ['--version'],
        'Instale o CLI `agy` em ~/.local/bin e confirme a autenticação file-backed antes de executar.',
      ),
    );
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
    fs.rmSync(emptyRoDir, { recursive: true, force: true });
  }

  // 5b. Policy-gated authentication probes (agy file-backed tokens & Claude OAuth expiry)
  const policyAdapters = readPolicyConfiguredAdapters(orchestratorHome);
  if (policyAdapters.has('agy')) {
    checks.push(checkAgyFileBackedAuth(homeDir));
  }
  if (policyAdapters.has('claude')) {
    checks.push(checkClaudeOAuthCredentials(homeDir, options.nowMs ?? Date.now()));
  }

  // 6. Memory Box UDS daemon.sock
  const sockRes = await probeUnixSocket(socketPath);
  checks.push(
    sockRes.reachable
      ? {
          id: 'daemon_sock',
          status: 'pass',
          message: `Memory Box UDS acessível (${socketPath}).`,
        }
      : {
          id: 'daemon_sock',
          status: 'warn',
          message: redactText(`Memory Box daemon.sock indisponível: ${sockRes.detail}`).redacted,
          remediation:
            'Inicie o daemon do Memory Box (`memorybox daemon start`) para enriquecimento de contexto via UDS (fallback offline continua ativo).',
        },
  );

  // 6b. Memory Box integration token check when daemon.sock is reachable
  if (sockRes.reachable) {
    const effectiveEnv = readEnvFileTokenOverlay(orchestratorHome, options.env ?? process.env);
    const contextCfg = resolveMemoryBoxContextConfig(effectiveEnv);
    checks.push(
      contextCfg.token !== undefined
        ? {
            id: 'memorybox_context_token',
            status: 'pass',
            message: `Token de contexto Memory Box configurado (${contextCfg.tokenSource}).`,
          }
        : {
            id: 'memorybox_context_token',
            status: 'warn',
            message:
              'Memory Box daemon.sock acessível, mas ORCH_CONTEXT_TOKEN / MEMORYBOX_TOKEN está ausente (compilação cairá silenciosamente em MEMORY_UNAVAILABLE).',
            remediation:
              'Configure ORCH_CONTEXT_TOKEN (ou MEMORYBOX_TOKEN) em ~/.orchestrator/.env para habilitar context.compile via UDS.',
          },
    );

    const reviewCfg = resolveMemoryBoxReviewConfig(effectiveEnv);
    checks.push(
      reviewCfg.token !== undefined
        ? {
            id: 'memorybox_review_token',
            status: 'pass',
            message: 'Token de revisão humana Memory Box configurado (ORCH_REVIEW_TOKEN).',
          }
        : {
            id: 'memorybox_review_token',
            status: 'warn',
            message:
              'ORCH_REVIEW_TOKEN não configurado; aprovação de memórias em quarentena via Telegram permanece desativada (use mb review/approve no CLI).',
            remediation:
              'Provisione um token client_kind="telegram_hitl" em ORCH_REVIEW_TOKEN no ~/.orchestrator/.env (0600) para habilitar revisão de memórias pelo Telegram.',
          },
    );
  }

  // 7. Disk space
  checks.push(checkDiskSpace(orchestratorHome, minFreeBytes));

  // 8. loginctl enable-linger
  checks.push(checkLingerStatus(user));

  // 9. systemd-inhibit availability
  const inhibitBin = findExecutableOnPath('systemd-inhibit', effectivePath);
  checks.push(
    inhibitBin !== null
      ? {
          id: 'systemd_inhibit',
          status: 'pass',
          message: `systemd-inhibit disponível (${inhibitBin}) para evitar suspensão durante runs ativas.`,
        }
      : {
          id: 'systemd_inhibit',
          status: 'warn',
          message: 'systemd-inhibit não encontrado no PATH (daemon usará fallback gracioso).',
          remediation: 'Instale systemd para manter o host acordado durante execuções noturnas.',
        },
  );

  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');
  const ok = failed.length === 0;
  const summary = ok
    ? warned.length === 0
      ? `orch doctor OK (${checks.length}/${checks.length} sondas verdes)`
      : `orch doctor OK com ${warned.length} aviso(s) (${checks.length - warned.length} verdes)`
    : `orch doctor FALHOU (${failed.length} erro(s): ${failed.map((f) => f.id).join(', ')})`;

  return {
    ok,
    checked_at: new Date().toISOString(),
    user,
    effective_path: effectivePath,
    checks,
    summary,
  };
}

export function formatDoctorReportCli(report: DoctorReport): string {
  const lines: string[] = [report.summary, `Usuário: ${report.user}`, ''];
  for (const check of report.checks) {
    const icon = check.status === 'pass' ? '[OK]' : check.status === 'warn' ? '[AVISO]' : '[FALHA]';
    lines.push(`${icon} ${check.id}: ${check.message}`);
    if (check.remediation !== undefined && check.status !== 'pass') {
      lines.push(`        Conserto sugerido: ${check.remediation}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function summarizeDoctorForBlockedReason(report: DoctorReport): string {
  const failed = report.checks.filter((c) => c.status === 'fail');
  if (failed.length === 0) {
    return report.summary;
  }
  const first = failed[0]!;
  return redactText(
    `${first.message}${first.remediation ? ` | Conserto: ${first.remediation}` : ''}`,
  ).redacted.slice(0, 500);
}
