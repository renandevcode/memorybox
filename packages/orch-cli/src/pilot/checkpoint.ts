import { spawn } from 'node:child_process';
import { open, readFile, rename } from 'node:fs/promises';
import * as path from 'node:path';
import type { Observation } from './report.js';

interface Progress {
  readonly fingerprint: string;
  observations: Observation[];
  active?: { key: string; state: 'RUNNING' | 'WAITING_QUOTA' | 'CALIBRATION' };
}
export async function persist(file: string, value: unknown): Promise<void> {
  const temp = file + '.next';
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  const parent = await open(path.dirname(file), 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
export async function locked<T>(output: string, fn: () => Promise<T>): Promise<T> {
  const file = path.join(output, 'pilot.lock');
  // flock locks the open file description shared by the parent and child.
  // The OS releases it if the pilot exits or is killed.
  const handle = await open(file, 'a', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const locker = spawn('flock', ['--nonblock', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', handle.fd],
      });
      locker.once('error', reject);
      locker.once('close', (code) =>
        code === 0 ? resolve() : reject(new Error('Pilot output directory is locked')),
      );
    });
    return await fn();
  } finally {
    await handle.close();
  }
}
export async function progress(
  file: string,
  fingerprint: string,
  resume: boolean,
): Promise<Progress> {
  let exists = false;
  let prior: Progress | undefined;
  try {
    prior = JSON.parse(await readFile(file, 'utf8')) as Progress;
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (resume && !prior) throw new Error('No checkpoint to resume');
  if (exists && !resume)
    throw new Error('Checkpoint exists. Use --resume or another output directory.');
  if (prior?.fingerprint !== undefined && prior.fingerprint !== fingerprint)
    throw new Error('Pilot configuration changed since checkpoint');
  if (prior && (!Array.isArray(prior.observations) || prior.fingerprint !== fingerprint))
    throw new Error('Invalid pilot checkpoint');
  return prior ?? { fingerprint, observations: [] };
}
