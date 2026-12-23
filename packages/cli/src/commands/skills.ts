import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  SKILL_LOCK_FILENAME,
  SKILL_SCOPE_ORDER,
  SkillAgentSchema,
  SkillIdentifierSchema,
  SkillLockSchema,
  SkillPackCache,
  SkillPackManifestSchema,
  readSkillJson,
  resolveSkills,
  type SkillPackBundle,
} from '@memorybox/core';
import { resolveGitRepoRoot } from '@memorybox/daemon';
import { redactText } from '@memorybox/redaction';
import { writeFileAtomic } from '../setup/backup.js';
import { resolveBaseDir } from '../setup/paths.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

const exec = promisify(execFile);
const HELP = `Usage:
  mb skills explain <skill> [--agent claude|codex|agy] [--base-dir <dir>]
  mb skills lock <scope/pack-id>... [--base-dir <dir>]

Commit ${SKILL_LOCK_FILENAME} at your project's Git root to pin the releases used by the Orchestrator.
Without a lockfile, explain previews the locally installed releases.
`;

async function readGitBundle(
  source: string,
  ref: string | undefined,
  io: CliIo,
): Promise<SkillPackBundle> {
  const remote = source.startsWith('https://');
  if (remote) {
    const url = new URL(source);
    if (url.username || url.password || url.hash || url.search) {
      throw new Error('Skill Pack Git URLs must omit credentials, query strings and fragments');
    }
  } else if (source.includes('://') || source.includes('::')) {
    throw new Error('Skill Pack source must be an HTTPS Git URL or local Git repository');
  }
  if (ref !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9./_-]{0,127}$/.test(ref)) {
    throw new Error('Invalid Skill Pack Git branch or tag');
  }

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-skill-git-'));
  const repo = path.join(directory, 'repo');
  const git = async (args: string[]) =>
    (
      await exec(
        'git',
        [
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.https.allow=always',
          '-c',
          'protocol.file.allow=' + (remote ? 'never' : 'always'),
          ...args,
        ],
        {
          cwd: directory,
          env: {
            PATH: io.env['PATH'] ?? '/usr/bin:/bin',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            LC_ALL: 'C',
          },
          timeout: 30_000,
          maxBuffer: 256 * 1024,
          encoding: 'buffer',
        },
      )
    ).stdout;

  try {
    try {
      await git([
        'clone',
        '--bare',
        '--no-local',
        '--depth=1',
        '--single-branch',
        ...(ref === undefined ? [] : ['--branch', ref]),
        '--',
        remote ? source : path.resolve(io.cwd, source),
        repo,
      ]);
    } catch {
      throw new Error('Cannot fetch the Skill Pack Git release. Cached releases were preserved.');
    }
    const gitRepo = (args: string[]) => git(['--git-dir', repo, ...args]);
    const commit = (await gitRepo(['rev-parse', '--verify', 'HEAD^{commit}']))
      .toString('ascii')
      .trim();
    const tree = (await gitRepo(['ls-tree', '-r', '-z', commit, '--', 'pack'])).toString('utf8');
    const entries = new Map<string, string>();
    for (const line of tree.split('\0').filter(Boolean)) {
      const match = /^100644 blob ([a-f0-9]+)\tpack\/([a-z0-9/.-]+)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) {
        throw new Error('Skill Pack Git tree must contain regular non-executable text files');
      }
      entries.set(match[2], match[1]);
    }
    const read = async (file: string) => {
      const blob = entries.get(file);
      if (blob === undefined) throw new Error('Skill Pack Git tree is missing a declared file');
      entries.delete(file);
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await gitRepo(['cat-file', 'blob', blob]),
      );
    };
    const manifest = SkillPackManifestSchema.parse(JSON.parse(await read('manifest.json')));
    const signature = (await read('manifest.sig')).trim();
    const files = Object.fromEntries(
      await Promise.all(
        manifest.skills.map(async ({ path: file }) => [file, await read(file)] as const),
      ),
    );
    if (entries.size !== 0) throw new Error('Skill Pack Git tree contains undeclared files');
    return { manifest, signature, files, origin: 'git:' + commit };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function syncSkillPacks(options: {
  readonly source?: string;
  readonly ref?: string;
  readonly baseDir: string;
  readonly io: CliIo;
}) {
  const cache = new SkillPackCache(options.baseDir);
  if (options.source === undefined) {
    return (await cache.selected()).map(({ pin }) => pin);
  }
  return [await cache.install(await readGitBundle(options.source, options.ref, options.io))];
}

export function safeSkillError(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error)).redacted;
}

export async function loadProjectSkillLock(cwd: string) {
  const repo = await resolveGitRepoRoot(cwd);
  const target = path.join(repo ?? cwd, SKILL_LOCK_FILENAME);
  try {
    return SkillLockSchema.parse(await readSkillJson(target, 64 * 1024));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function runSkillsCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        agent: { type: 'string' },
        'base-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help || positionals.length === 0) {
      io.stdout(HELP);
      return EXIT_OK;
    }
    const [command, ...subjects] = positionals;
    const base = resolveBaseDir(io, values['base-dir']);
    const cache = new SkillPackCache(base);
    if (command === 'lock' && subjects.length > 0 && values.agent === undefined) {
      if (io.env['MEMORYBOX_ROLE'] === 'executor') {
        throw new Error('Skill Pack lock updates are unavailable to executors');
      }
      const repo = await resolveGitRepoRoot(io.cwd);
      if (repo === null) throw new Error('Run mb skills lock within a Git repository');
      const packs = await cache.selected();
      const lock = SkillLockSchema.parse({
        schema_version: 1,
        packs: subjects.map((subject) => {
          const pack = packs.find(({ pin }) => pin.scope + '/' + pin.pack_id === subject);
          if (pack === undefined) throw new Error('Requested Skill Pack is unavailable');
          return pack.pin;
        }),
      });
      const result = await writeFileAtomic(
        path.join(repo, SKILL_LOCK_FILENAME),
        JSON.stringify(lock, null, 2) + '\n',
      );
      if (!result.ok) throw result.error;
      io.stdout('Wrote ' + SKILL_LOCK_FILENAME + '\n');
      return EXIT_OK;
    }
    if (command !== 'explain' || subjects.length !== 1) {
      io.stderr(HELP);
      return EXIT_USAGE;
    }
    const id = SkillIdentifierSchema.parse(subjects[0]);
    const agent = values.agent === undefined ? undefined : SkillAgentSchema.parse(values.agent);
    const lock = await loadProjectSkillLock(io.cwd);
    const resolved = resolveSkills(await cache.selected(lock), agent).get(id) ?? [];
    const [winner, ...alternatives] = resolved;
    if (winner === undefined) throw new Error('No eligible Skill Pack provides ' + id);
    const describe = ({ pack, origin }: typeof winner) =>
      [pack.pack_id, pack.version, pack.scope, pack.digest, origin].join(' | ');
    io.stdout(
      [
        'Skill ' + id + (agent === undefined ? '' : ' for ' + agent),
        'Resolved pack | version | scope | digest | origin',
        describe(winner),
        'Precedence: ' + SKILL_SCOPE_ORDER.join(' > ') + '; pack ID orders ties within a scope',
        'Source: ' + (lock === undefined ? 'installed release preview' : 'project lockfile'),
        ...alternatives.map(
          (candidate) =>
            (candidate.sha256 === winner.sha256 ? 'Duplicate: ' : 'Conflict: ') +
            describe(candidate),
        ),
        'Mandatory security, Sandbox, provider and Gate policies apply independently.',
        '',
      ].join('\n'),
    );
    return EXIT_OK;
  } catch (error) {
    io.stderr(safeSkillError(error) + '\n');
    return EXIT_FAILURE;
  }
}
