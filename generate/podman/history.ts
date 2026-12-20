// Run with a directory of quadlet.go snapshots named vMAJOR.MINOR.PATCH.go, one per stable release from v4.4.0.
// The first source table that lists a section/key gives its introduction release.
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { historicalKeys } from './quadlet.ts';

const directory = process.argv[2];
if (!directory) throw new Error('Specify a directory containing release snapshots');
const tags = fs
  .readdirSync(directory)
  .filter(name => /^v\d+\.\d+\.\d+\.go$/.test(name))
  .map(name => name.slice(0, -3))
  .sort(semver.compare);
if (tags[0] !== 'v4.4.0') throw new Error('History must start at Quadlet introduction v4.4.0');
const since: Record<string, string> = {};
for (const tag of tags) {
  const keys = await historicalKeys(fs.readFileSync(path.join(directory, `${tag}.go`), 'utf8'));
  if (!keys.length) throw new Error(`${tag}: no Quadlet keys`);
  for (const key of keys) since[key] ??= tag;
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(since).sort(([a], [b]) => a.localeCompare(b))), null, 2));
