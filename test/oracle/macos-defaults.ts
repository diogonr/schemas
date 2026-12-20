// Read only the types of known defaults. Reports disagreements without emitting preference values, and checks
// whether a persisted integer for a declared boolean is binary. Run on macOS with a published defaults schema.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  declaredProperties,
  type NativeEvidence,
  type NativeObservation,
  type NativeType,
  nativeMismatches,
} from '../../lib/native-types.ts';
import { load, ROOT } from '../../lib/repo.ts';

const plistTypes: Record<string, NativeType> = {
  boolean: 'boolean',
  integer: 'integer',
  float: 'number',
  string: 'string',
  array: 'array',
  dictionary: 'object',
  data: 'data',
  date: 'date',
};

const read = (command: string, args: string[]) => spawnSync(command, args, { encoding: 'utf8' });
const text = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim();

export function audit(file = path.join(ROOT, 'apple/macos/defaults.schema.json')) {
  if (process.platform !== 'darwin') throw new Error('The defaults oracle requires macOS');
  const schema = load(file);
  const domains = new Set([...text('defaults', ['domains']).split(/,\s*/), 'NSGlobalDomain']);
  const properties = declaredProperties(schema).filter(entry => entry.path.length === 2 && domains.has(entry.path[0]));
  const observations: NativeObservation[] = [];
  for (const { path, types } of properties) {
    const result = read('defaults', ['read-type', ...path]);
    if (result.status !== 0) continue;
    const native = result.stdout.match(/^Type is (\w+)\s*$/)?.[1];
    if (!native || !plistTypes[native]) continue;
    const stored = plistTypes[native];
    // Inspect only an integer sample for a declared boolean, and record only whether it was binary.
    const binary =
      stored === 'integer' &&
      types.length === 1 &&
      types[0] === 'boolean' &&
      /^[01]\s*$/.test(read('defaults', ['read', ...path]).stdout);
    observations.push({ path, stored, ...(binary && { binary: true as const }) });
  }
  const source = `defaults on macOS ${text('sw_vers', ['-productVersion'])} (${text('sw_vers', ['-buildVersion'])})`;
  const evidence: NativeEvidence = {
    source,
    schemaId: schema.$id,
    checked: properties.length,
    observed: observations.length,
    mismatches: nativeMismatches(schema, observations),
  };
  return evidence;
}

if (import.meta.main) console.log(JSON.stringify(audit(process.argv[2] && path.resolve(process.argv[2])), null, 2));
