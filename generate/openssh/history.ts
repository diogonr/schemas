// Run with a full openssh-portable checkout: node generate/openssh/history.ts CHECKOUT > generate/openssh/since.json
// Read every stable release's keyword table, including aliases and header macros. A keyword already present in the
// oldest available stable tag has an unknown introduction, so leave it out.
import { execFileSync } from 'node:child_process';
import { serverKeywords } from '../openssh.ts';

const checkout = process.argv[2];
if (!checkout) throw new Error('Specify an openssh-portable checkout');
const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
const releases = git('tag', '--list', 'V_*')
  .trim()
  .split('\n')
  .flatMap(tag => {
    const match = /^V_(\d+)_(\d+)(?:_(\d+))?(?:_P(\d+))?$/.exec(tag);
    return match ? [{ tag, order: match.slice(1).map(value => Number(value || 0)) }] : [];
  })
  .sort((a, b) => a.order.reduce((order, value, i) => order || value - b.order[i], 0));
if (!releases.length) throw new Error('No stable release tags');
const seen = new Set<string>();
const since: Record<string, string> = {};
for (const [index, { tag }] of releases.entries()) {
  const keys = await serverKeywords(git('show', `${tag}:servconf.c`), git('show', `${tag}:servconf.h`));
  if (!keys.length) throw new Error(`${tag}: no server keywords`);
  for (const key of keys) {
    if (!seen.has(key) && index) since[key] = tag;
    seen.add(key);
  }
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(since).sort(([a], [b]) => a.localeCompare(b))), null, 2));
