import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agents, limits, tables } from '../generate/agentsview.ts';
import { readPackage } from '../lib/go.ts';

const pkg = await readPackage([
  `package config
const most = 4096
const (
	Block string = "block"
	Allow string = "allow"
)
func (c *Config) Validate() error {
	if c.Size < 0 || c.Size > most {
		return errors.New("size")
	}
	if c.Tokens <= 0 {
		return errors.New("tokens")
	}
	if c.Batch > 0 && c.Batch < 8 {
		return errors.New("batch")
	}
	if c.API != "" && c.API != "openai" && c.API != "kit" {
		return errors.New("api")
	}
	switch c.Findings {
	case "", Block, Allow:
	default:
		return errors.New("findings")
	}
	return nil
}`,
]);
const body = pkg.functions.get('Config.Validate');
assert.ok(body);

test('agentsview: reads the range and the values a function holds a setting to', () => {
  assert.deepEqual(limits(body, 'c.Size', pkg), { values: [], range: { minimum: 0, maximum: 4096 } });
  assert.deepEqual(limits(body, 'c.Tokens', pkg), { values: [], range: { minimum: 1 } });
  assert.deepEqual(limits(body, 'c.API', pkg).values, ['openai', 'kit']);
  assert.deepEqual(limits(body, 'c.Findings', pkg).values, ['block', 'allow']);
});

test('agentsview: a limit under a further condition is none', () => {
  assert.deepEqual(limits(body, 'c.Batch', pkg), { values: [], range: {} });
});

test('agentsview: reads the session providers and which directories each takes', async () => {
  const parser = await readPackage([
    `package parser
const AgentA AgentType = "a"
const (
	AgentB AgentType = "b"
	AgentC AgentType = "c"
)
var Registry = []AgentDef{
	{Type: AgentA, DisplayName: "A", EnvVar: "A_DIR", ConfigKey: "a_dirs", HomesSupported: true},
	{Type: AgentB, DisplayName: "B", FileBased: true, DataDirRoot: "sources/b"},
	{Type: AgentC, DisplayName: "C"},
}`,
  ]);
  assert.deepEqual(agents(parser), [
    { name: 'a', title: 'A', dirs: true, homes: true, own: false, legacy: 'a_dirs' },
    { name: 'b', title: 'B', dirs: true, homes: false, own: true, legacy: undefined },
    { name: 'c', title: 'C', dirs: false, homes: false, own: false, legacy: undefined },
  ]);
});

test('agentsview: reads the settings of the tables of a page', () => {
  const page = `| Key | Default | Description |
| --- | --- | --- |
| \`url\` | (required) | See [the guide](/docs/) for \`a\\|b\` |
| \`[[hosts]]\` | | Hosts |

Text.

| Flag | Meaning |
| --- | --- |
| \`--all\` | No setting |
`;
  assert.deepEqual(tables(page), [
    new Map([
      ['url', 'See the guide for `a|b`'],
      ['hosts', 'Hosts'],
    ]),
    new Map(),
  ]);
});
