import { readFile } from 'node:fs/promises';

const quotas = { relevant_prior_memory: 8, greenfield_new: 6, stale_or_noisy_history: 6 };
export type Category = keyof typeof quotas;
export type Condition = 'with_briefing' | 'without_briefing';
export interface Task {
  readonly id: string;
  readonly category: Category;
  readonly base: string;
  readonly reference: string;
  readonly objective: string;
  readonly paths: readonly string[];
  readonly gates: readonly Gate[];
}
export interface Gate {
  readonly id: string;
  readonly argv: readonly string[];
}
export interface Slot {
  readonly task: Task;
  readonly condition: Condition;
  readonly repetition: 1 | 2;
  readonly key: string;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected manifest object');
  return value as Record<string, unknown>;
}
function required(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error('Invalid pilot manifest field');
  return value;
}
const safePath = /^(?!.*(?:^|\/)\.\.(?:\/|$))(?:[\w.-]+\/)*[\w.-]+$/;
const sha = /^[0-9a-f]{40}$/;

// Vocabulary of the frozen manifest. Each gate is a fixed argv vector and uses no shell.
export function historicalGates(id: string, value: unknown): Gate[] {
  const text = required(
    value,
    /^pnpm build && pnpm test (?:packages\/[\w./-]+\.test\.ts)(?: packages\/[\w./-]+\.test\.ts)*(?: && pnpm eval)?$/,
  );
  const [, test, evaluate] = text.split(' && ');
  const paths = test!.split(' ').slice(2);
  paths.forEach((file) => required(file, safePath));
  return [
    { id: `${id}-build`, argv: ['build'] },
    { id: `${id}-tests`, argv: ['test', ...paths] },
    ...(evaluate ? [{ id: `${id}-eval`, argv: ['eval'] }] : []),
  ];
}

export async function loadManifest(file: string): Promise<Task[]> {
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  const manifest = record(raw);
  if (
    manifest['schema_version'] !== 1 ||
    manifest['repo'] !== 'memorybox' ||
    !Array.isArray(manifest['tasks']) ||
    manifest['tasks'].length !== 20
  )
    throw new Error('Expected frozen pilot-20 manifest');
  const entries: unknown[] = manifest['tasks'];
  const declared = record(manifest['category_quotas']);
  const tasks = entries.map((value): Task => {
    const row = record(value);
    const id = required(row['task_id'], /^pilot-(?:0[1-9]|1\d|20)$/);
    const category = required(
      row['category'],
      /^(relevant_prior_memory|greenfield_new|stale_or_noisy_history)$/,
    ) as Category;
    const base = required(row['base_sha'], sha);
    const reference = required(row['reference_sha'], sha);
    if (base === reference || !Array.isArray(row['touches_paths']) || !row['touches_paths'].length)
      throw new Error(`Invalid paths or commits for ${id}`);
    const paths: unknown[] = row['touches_paths'];
    return {
      id,
      category,
      base,
      reference,
      paths: paths.map((p) => required(p, safePath)),
      objective: required(row['objective'], /\S/),
      gates: historicalGates(id, row['acceptance_cmd']),
    };
  });
  if (
    new Set(tasks.map((t) => t.id)).size !== 20 ||
    new Set(tasks.map((t) => t.reference)).size !== 20
  )
    throw new Error('Duplicate pilot task or reference');
  for (const [category, count] of Object.entries(quotas)) {
    if (
      declared[category] !== count ||
      tasks.filter((t) => t.category === category).length !== count
    )
      throw new Error('Pilot category quota mismatch');
  }
  return tasks;
}

export const DEFAULT_SEED = 32020;

export function schedule(tasks: readonly Task[], seed = DEFAULT_SEED): Slot[] {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error('Seed must be an unsigned 32-bit integer');
  let state = seed;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const slots: Slot[] = [];
  for (const category of Object.keys(quotas)) {
    const group = tasks
      .filter((t) => t.category === category)
      .sort((a, b) => a.id.localeCompare(b.id));
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [group[i], group[j]] = [group[j]!, group[i]!];
    }
    for (const [i, task] of group.entries()) {
      const a: Condition = i % 2 === 0 ? 'with_briefing' : 'without_briefing';
      const b: Condition = a === 'with_briefing' ? 'without_briefing' : 'with_briefing';
      for (const [condition, repetition] of [
        [a, 1],
        [b, 1],
        [b, 2],
        [a, 2],
      ] as const) {
        slots.push({ task, condition, repetition, key: `${task.id}.${condition}.${repetition}` });
      }
    }
  }
  return slots;
}
