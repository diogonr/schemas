import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accepted, annotated, convert, runtimes } from '../generate/colima.ts';
import { readPackage } from '../lib/go.ts';
import { parse } from '../lib/source.ts';

const DEFAULTS = `# Number of CPUs.
# Default: 2
cpu: 2

# Driver (a, b).
# Default: a (for x), b (for y)
driver: b

# Name.
name: null

# Network.
network:
  # Hosts.
  hosts:
    host.internal: other
`;
const CONFIG = `package config
type Config struct {
	CPU     int     \`yaml:"cpu,omitempty"\`
	Driver  string  \`yaml:"driver"\`
	Name    string  \`yaml:"name"\`
	Network Network \`yaml:"network"\`
	Mounts  []Mount \`yaml:"mounts"\`
	Docker  map[string]any \`yaml:"docker"\`
}
type Network struct {
	Hosts map[string]string \`yaml:"hosts"\`
}
type Mount struct {
	Mode *string \`yaml:"mode"\`
}`;

test('colima: types the keys from the struct and describes them from the default file', async () => {
  const schema = convert(await readPackage([CONFIG]), annotated(DEFAULTS), { 'mounts.mode': ['r', 'w'] });
  assert.deepEqual(schema.properties, {
    cpu: { type: 'integer', description: 'Number of CPUs.\nDefault: 2', default: 2 },
    // A default in words is none.
    driver: { type: 'string', enum: ['a', 'b'], description: 'Driver (a, b).\nDefault: a (for x), b (for y)' },
    name: { type: ['string', 'null'], description: 'Name.' },
    network: {
      type: 'object',
      description: 'Network.',
      properties: {
        hosts: {
          type: 'object',
          description: 'Hosts.',
          additionalProperties: { type: ['string', 'number', 'boolean'] },
        },
      },
    },
    mounts: { type: 'array', items: { type: 'object', properties: { mode: { type: 'string', enum: ['r', 'w'] } } } },
    docker: { type: 'object' },
  });
});

test('colima: fails on a key or a choice that the struct lacks', async () => {
  const config = await readPackage([CONFIG]);
  assert.throws(() => convert(config, annotated('disk: 1\n'), {}), /Config has no disk/);
  assert.throws(() => convert(config, new Map(), { vmType: ['qemu'] }), /Config has no vmType/);
});

test('colima: reads the values that the validation accepts on any system', async () => {
  const root = await parse(
    'go',
    `package configmanager
func ValidateConfig() {
	valid := map[string]bool{"9p": true, "sshfs": true}
	if mac() {
		valid["virtiofs"] = true
	}
}`,
  );
  assert.deepEqual(accepted(root, 'valid'), ['9p', 'sshfs', 'virtiofs']);
  assert.throws(() => accepted(root, 'other'), /no other/);
});

test('colima: leaves out a hidden runtime', async () => {
  const file = (name: string, hidden: boolean) => `package runtime
const Name = "${name}"
func init() { environment.RegisterContainer(Name, newRuntime, ${hidden}) }`;
  assert.deepEqual(await runtimes([file('docker', false), file('kubernetes', true)]), ['docker']);
});
