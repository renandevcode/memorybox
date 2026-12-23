import { createHash, randomUUID, verify } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  SKILL_SCOPE_ORDER,
  SKILL_TEXT_MAX_BYTES,
  SkillIdentifierSchema,
  SkillPackManifestSchema,
  SkillScopeSchema,
  type SkillAgent,
  type SkillLock,
  type SkillPackManifest,
  type SkillPackPin,
} from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';
import { z } from 'zod';
import { canonicalJsonStringify, computeSha256 } from './hash.js';
import { parseEd25519PublicKey } from './security/lease.js';

const MAX_RELEASE = 1024 * 1024;
const TrustSchema = z
  .object({
    keys: z
      .array(
        z
          .object({
            key_id: SkillIdentifierSchema,
            scope: SkillScopeSchema,
            pack_id: SkillIdentifierSchema,
            public_key_pem: z.string().max(4096),
          })
          .strict(),
      )
      .max(128),
  })
  .strict();
const ReleaseSchema = z
  .object({
    manifest: SkillPackManifestSchema,
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
    files: z.record(z.string().max(SKILL_TEXT_MAX_BYTES)),
    origin: z.string().regex(/^git:[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  })
  .strict();

type Trust = z.infer<typeof TrustSchema>;
export type SkillPackBundle = z.input<typeof ReleaseSchema>;

export interface ResolvedSkillPack {
  readonly manifest: SkillPackManifest;
  readonly pin: SkillPackPin;
  readonly files: Readonly<Record<string, string>>;
  readonly origin: string;
}

export function skillSigningPayload(manifest: SkillPackManifest): Buffer {
  return Buffer.from('memorybox.skill-pack.v1\n' + canonicalJsonStringify(manifest));
}

function packIdentity(pack: Pick<SkillPackPin, 'scope' | 'pack_id'>): string {
  return pack.scope + '/' + pack.pack_id;
}

function releasePin(manifest: SkillPackManifest): SkillPackPin {
  const { scope, pack_id, version, compatible_agents, skills } = manifest;
  return {
    scope,
    pack_id,
    version,
    digest: computeSha256(
      canonicalJsonStringify({
        scope,
        pack_id,
        version,
        compatible_agents: [...compatible_agents].sort(),
        skills: [...skills].sort((a, b) => compare(a.id, b.id)),
      }),
    ),
  };
}

export function validateSkillText(text: string): void {
  if (
    Buffer.byteLength(text) > SKILL_TEXT_MAX_BYTES ||
    text.trim().length === 0 ||
    /\p{Cc}/u.test(text.replace(/[\n\r\t]/g, '')) ||
    /^\s*(?:#!|---\s*(?:\r?\n|$))/.test(text) ||
    redactText(text).redacted !== text
  ) {
    throw new Error(
      'Skill must be bounded UTF-8 guidance without executable headers, frontmatter or secrets',
    );
  }
}

function verifyBundle(input: unknown, trust: Trust): ResolvedSkillPack {
  const release = ReleaseSchema.parse(input);
  const { manifest, signature, files, origin } = release;
  const keys = trust.keys.filter(
    (key) => key.key_id === manifest.signing_key_id && packIdentity(key) === packIdentity(manifest),
  );
  const key = keys[0];
  if (
    keys.length !== 1 ||
    key === undefined ||
    !verify(
      null,
      skillSigningPayload(manifest),
      parseEd25519PublicKey(key.public_key_pem),
      Buffer.from(signature, 'base64'),
    )
  ) {
    throw new Error('Skill Pack Ed25519 signature or signing authority is invalid');
  }
  if (Object.keys(files).length !== manifest.skills.length) {
    throw new Error('Skill Pack files do not match the manifest');
  }
  for (const skill of manifest.skills) {
    const text = files[skill.path];
    if (text === undefined || createHash('sha256').update(text).digest('hex') !== skill.sha256) {
      throw new Error('Skill Pack SHA-256 mismatch for ' + skill.id);
    }
    validateSkillText(text);
  }
  return { manifest, pin: releasePin(manifest), files, origin };
}

function compare(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareVersions(a: string, b: string): number {
  const split = (version: string) => version.split('+', 1)[0]!.match(/^([\d.]+)(?:-(.+))?$/)!;
  const [, aCore, aPre] = split(a);
  const [, bCore, bPre] = split(b);
  const core = aCore!.split('.').map(BigInt);
  const other = bCore!.split('.').map(BigInt);
  for (const [index, number] of core.entries()) {
    if (number !== other[index]) return number < other[index]! ? -1 : 1;
  }
  if (aPre === undefined || bPre === undefined)
    return Number(aPre === undefined) - Number(bPre === undefined);
  const aParts = aPre.split('.');
  const bParts = bPre.split('.');
  for (let index = 0; index < Math.min(aParts.length, bParts.length); index++) {
    const left = aParts[index]!;
    const right = bParts[index]!;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) < BigInt(right) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return compare(left, right);
  }
  return aParts.length - bParts.length;
}

export async function readSkillJson(file: string, maxBytes = MAX_RELEASE): Promise<unknown> {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid Skill Pack JSON file');
    const bytes = Buffer.alloc(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead !== stat.size) throw new Error('Skill Pack JSON file changed while reading');
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)),
    );
  } finally {
    await handle.close();
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function directoryEntries(directory: string): Promise<string[]> {
  try {
    if (!(await fs.lstat(directory)).isDirectory())
      throw new Error('Invalid Skill Pack cache directory');
    return (await fs.readdir(directory)).sort(compare);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function validateTransition(
  previous: readonly ResolvedSkillPack[],
  candidate: ResolvedSkillPack,
): void {
  const latest = previous.at(-1);
  if (latest === undefined) return;
  const next = candidate.manifest;
  if (next.release_sequence <= latest.manifest.release_sequence) {
    throw new Error('Skill Pack release sequence must increase');
  }
  const revoked = new Set(next.revoked_versions);
  if (latest.manifest.revoked_versions.some((version) => !revoked.has(version))) {
    throw new Error('Skill Pack revocations are permanent');
  }
  const known = previous.find(({ pin }) => pin.version === next.version);
  if (known !== undefined && known.pin.digest !== candidate.pin.digest) {
    throw new Error('Skill Pack version content is immutable');
  }
  if (
    known === undefined &&
    previous.some(({ pin }) => compareVersions(next.version, pin.version) < 0)
  ) {
    throw new Error('Skill Pack rollback must target previously approved content');
  }
}

export class SkillPackCache {
  private readonly root: string;
  private readonly trustFile: string;

  constructor(
    baseDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.root = path.join(baseDir, 'skill-packs');
    this.trustFile = path.join(baseDir, 'skills-trust.json');
  }

  private async trust(): Promise<Trust> {
    return TrustSchema.parse(await readSkillJson(this.trustFile));
  }

  private async history(
    directory: string,
    identity: string,
    trust: Trust,
  ): Promise<ResolvedSkillPack[]> {
    const history: ResolvedSkillPack[] = [];
    for (const name of await directoryEntries(directory)) {
      if (/^\.install-[a-f0-9-]{36}$/.test(name)) continue;
      if (!/^\d{16}\.json$/.test(name)) throw new Error('Unexpected Skill Pack cache entry');
      const file = path.join(directory, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || (stat.mode & 0o333) !== 0)
        throw new Error('Skill Pack cache entry is mutable');
      const release = verifyBundle(await readSkillJson(file), trust);
      if (
        packIdentity(release.pin) !== identity ||
        history.length + 1 !== Number(name.slice(0, 16))
      ) {
        throw new Error('Skill Pack cache entry identity mismatch');
      }
      validateTransition(history, release);
      history.push(release);
    }
    return history;
  }

  async install(bundle: SkillPackBundle): Promise<SkillPackPin> {
    const trust = await this.trust();
    const release = verifyBundle(bundle, trust);
    if (Date.parse(release.manifest.expires_at) <= this.now().getTime()) {
      throw new Error('Skill Pack release is expired');
    }
    const identity = packIdentity(release.pin);
    const directory = path.join(this.root, identity);
    // Check every cache component before using it. The cache lives in the trusted user's base dir.
    for (const component of [this.root, path.dirname(directory), directory]) {
      await fs.mkdir(component, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(component)).isDirectory())
        throw new Error('Invalid Skill Pack cache directory');
    }
    const temporary = path.join(directory, '.install-' + randomUUID());
    const data = JSON.stringify(ReleaseSchema.parse(bundle));
    if (Buffer.byteLength(data) > MAX_RELEASE) throw new Error('Skill Pack release is too large');
    const handle = await fs.open(temporary, 'wx', 0o400);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }

      // A generation slot is claimed atomically. Concurrent publishers revalidate against
      // the winning release before trying the following slot.
      for (;;) {
        const history = await this.history(directory, identity, trust);
        const latest = history.at(-1);
        if (
          latest !== undefined &&
          canonicalJsonStringify(latest.manifest) === canonicalJsonStringify(release.manifest)
        )
          return latest.pin;
        validateTransition(history, release);
        if (Date.parse(release.manifest.expires_at) <= this.now().getTime()) {
          throw new Error('Skill Pack release is expired');
        }
        const filename = String(history.length + 1).padStart(16, '0') + '.json';
        try {
          await fs.link(temporary, path.join(directory, filename));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        const dir = await fs.open(directory, 'r');
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
        return release.pin;
      }
    } finally {
      await fs.unlink(temporary);
    }
  }

  async selected(lock?: SkillLock): Promise<ResolvedSkillPack[]> {
    const selected: ResolvedSkillPack[] = [];
    const now = this.now().getTime();
    if (lock !== undefined) {
      if (lock.packs.length === 0) return selected;
      const trust = await this.trust();
      await directoryEntries(this.root);
      for (const pin of lock.packs) {
        const identity = packIdentity(pin);
        await directoryEntries(path.join(this.root, pin.scope));
        const history = await this.history(path.join(this.root, identity), identity, trust);
        const head = history.at(-1);
        const pack = history.findLast(
          (entry) => entry.pin.digest === pin.digest && entry.pin.version === pin.version,
        );
        if (
          pack === undefined ||
          head?.manifest.revoked_versions.includes(pin.version) ||
          Date.parse(pack.manifest.expires_at) <= now
        ) {
          throw new Error('Pinned Skill Pack is unavailable, revoked or expired: ' + identity);
        }
        selected.push(pack);
      }
      return selected;
    }
    const scopes = await directoryEntries(this.root);
    const cachedTrust = scopes.length > 0 ? await this.trust() : undefined;
    for (const name of scopes) {
      const scope = SkillScopeSchema.parse(name);
      for (const id of await directoryEntries(path.join(this.root, scope))) {
        const pack_id = SkillIdentifierSchema.parse(id);
        const identity = packIdentity({ scope, pack_id });
        const history = await this.history(path.join(this.root, identity), identity, cachedTrust!);
        const latest = history.at(-1);
        if (latest === undefined) continue;
        if (Date.parse(latest.manifest.expires_at) <= now)
          throw new Error('Active Skill Pack is expired: ' + identity);
        selected.push(latest);
      }
    }
    return selected;
  }
}

export function resolveSkills(packs: readonly ResolvedSkillPack[], agent?: SkillAgent) {
  const ordered = packs
    .filter(({ manifest }) => agent === undefined || manifest.compatible_agents.includes(agent))
    .sort(
      (a, b) =>
        SKILL_SCOPE_ORDER.indexOf(a.pin.scope) - SKILL_SCOPE_ORDER.indexOf(b.pin.scope) ||
        compare(a.pin.pack_id, b.pin.pack_id),
    );
  const skills = new Map<
    string,
    Array<{ pack: SkillPackPin; origin: string; sha256: string; text: string }>
  >();
  for (const pack of ordered) {
    for (const { id, path: file, sha256 } of pack.manifest.skills) {
      const candidates = skills.get(id) ?? [];
      candidates.push({ pack: pack.pin, origin: pack.origin, sha256, text: pack.files[file]! });
      skills.set(id, candidates);
    }
  }
  return skills;
}
