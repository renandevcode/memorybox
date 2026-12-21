import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import YAML from 'yaml';

/**
 * Loads a PlanSpec input file in `.json`, `.yaml`, or `.yml` format.
 */
export async function loadPlanInputFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, 'utf8');
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    return YAML.parse(raw);
  }
  if (ext === '.json') {
    return JSON.parse(raw);
  }
  // Fallback: try JSON first, then YAML
  try {
    return JSON.parse(raw);
  } catch {
    return YAML.parse(raw);
  }
}
