// Colima publishes no schema. The struct that `colima.yaml` decodes into gives its keys and their types, and the default
// file that Colima ships documents each key and states its default.
import { parse as parseYaml } from 'yaml';
import { commentAbove, undocumented } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import * as go from '../lib/go.ts';
import { document } from '../lib/shape.ts';
import { field, matches, type Node, parse, string } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

interface Entry {
  // The comment right above the key.
  docs: string[];
  // The value the file gives the key.
  value: unknown;
}

// Each key of the default file by its dotted path. Mappings are in block style, two spaces a level.
export function annotated(text: string): Map<string, Entry> {
  const values = parseYaml(text);
  const lines = text.split('\n');
  const out = new Map<string, Entry>();
  let path: string[] = [];
  for (const [index, line] of lines.entries()) {
    const [, indent, key] = line.match(/^( *)([\w.-]+):(?: |$)/) ?? [];
    if (!key) continue;
    path = [...path.slice(0, indent.length / 2), key];
    const value = path.reduce((node, part) => node?.[part], values);
    // A key that holds a dot is an entry of a map, such as a host's name.
    if (!key.includes('.')) out.set(path.join('.'), { docs: commentAbove(lines, index, '#'), value });
  }
  return out;
}

// The default a comment states, when it is the value the file shows: `Default: 2` above `cpu: 2`. What it says in words,
// or only of some machines, is no default.
function stated({ docs, value }: Entry): unknown {
  const text = docs.map(line => line.match(/^Default: (.*)$/)?.[1]).find(found => found !== undefined);
  if (text === undefined || value === null) return;
  try {
    return JSON.stringify(parseYaml(text)) === JSON.stringify(value) ? value : undefined;
  } catch {
    return;
  }
}

// The words a comment lists: `Architecture of the virtual machine (x86_64, aarch64, host).`
const listed = (docs: string[]) => docs[0]?.match(/\(([\w-]+(?:, [\w-]+)+)\)\.?$/)?.[1].split(', ') ?? [];

// The values `ValidateConfig` accepts, by the name of the map that holds them: those it starts with and those it adds
// on some systems.
export function accepted(root: Node, name: string): string[] {
  const found = matches(
    root,
    `[(short_var_declaration
        left: (expression_list (identifier) @name)
        right: (expression_list (composite_literal body: (literal_value (keyed_element . (literal_element (interpreted_string_literal) @value))))))
      (assignment_statement
        left: (expression_list (index_expression operand: (identifier) @name index: (interpreted_string_literal) @value)))]`,
  )
    .filter(match => match.name.text === name)
    .map(match => string(match.value));
  if (!found.length) throw new Error(`colima: no ${name}`);
  return [...new Set(found)];
}

// What `environment.RegisterContainer(Name, newRuntime, false)` registers in each runtime's file: its name, unless it is
// hidden.
export async function runtimes(files: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) {
    const [call] = matches(
      await parse('go', file),
      `(call_expression function: (selector_expression field: (field_identifier) @function)
        arguments: (argument_list . (_) @name (_) (_) @hidden .) (#eq? @function "RegisterContainer"))`,
    );
    if (!call) throw new Error('colima: a runtime does not register');
    const name = go.valueOf(call.name, await go.readPackage([file]));
    if (typeof name !== 'string') throw new Error(`colima: no constant ${call.name.text}`);
    if (call.hidden.text === 'false') found.push(name);
  }
  return found;
}

const BASIC: Record<string, Schema> = {
  string: { type: 'string' },
  bool: { type: 'boolean' },
  int: { type: 'integer' },
  float32: { type: 'number' },
  'net.IP': { type: 'string' },
};

// The schema of the struct `Config`, with the text and defaults of the default file. `choices` are the values of a key by
// its path, a list's entries by the path of the list.
export function convert(config: go.Package, defaults: Map<string, Entry>, choices: Record<string, string[]>): Schema {
  const used = new Set<string>();
  const seen = new Set<string>();
  function goType(node: Node, path: string): Schema {
    if (node.type === 'pointer_type') return goType(node.namedChild(0) as Node, path);
    if (node.type === 'slice_type') return { type: 'array', items: goType(field(node, 'element'), path) };
    if (node.type === 'map_type') {
      const value = field(node, 'value').text;
      // Handed on as it is, whatever it holds.
      if (value === 'any') return { type: 'object' };
      // The YAML decoder takes any plain value as the text it is written as.
      if (value === 'string')
        return { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } };
    }
    if (BASIC[node.text]) return { ...BASIC[node.text] };
    const spec = config.types.get(node.text);
    const type = spec && field(spec, 'type');
    if (type?.type !== 'struct_type') throw new Error(`colima: ${path} has the type ${node.text}`);
    return { type: 'object', properties: properties(type, path) };
  }
  function properties(struct: Node, path = ''): Record<string, Schema> {
    return Object.fromEntries(
      go.fields(struct).map(({ type, tag }) => {
        const key = go.tags(tag).yaml?.split(',')[0];
        if (!key) throw new Error(`colima: a field of ${path || 'Config'} has no key`);
        const at = path ? `${path}.${key}` : key;
        const schema = goType(type, at);
        const entry = defaults.get(at);
        const values = choices[at] ?? (entry && listed(entry.docs));
        if (choices[at]) used.add(at);
        if (values?.length) schema.enum = values;
        if (!entry) return [key, schema];
        seen.add(at);
        const fallback = stated(entry);
        // `hostname: null`
        if (entry.value === null) schema.type = [schema.type, 'null'];
        const description = entry.docs.join('\n').trim();
        return [
          key,
          { ...schema, ...(description && { description }), ...(fallback !== undefined && { default: fallback }) },
        ];
      }),
    );
  }
  const spec = config.types.get('Config');
  if (!spec) throw new Error('colima: no struct Config');
  const schema = document({ title: 'colima.yaml', properties: properties(field(spec, 'type')) });
  const unused = [
    ...Object.keys(choices).filter(path => !used.has(path)),
    ...[...defaults.keys()].filter(path => !seen.has(path)),
  ];
  if (unused.length) throw new Error(`colima: Config has no ${unused.join(', ')}`);
  return schema;
}

const RUNTIME = 'environment/container';

const generator = defineGenerator({
  app: 'colima',
  repository: 'abiosoft/colima',
  versions: githubReleases('abiosoft/colima', { versioning: semverVersioning }),
  sources: {
    config: 'config/config.go',
    validation: 'config/configmanager/configmanager.go',
    defaults: 'embedded/defaults/colima.yaml',
    lima: 'environment/vm/lima/limaconfig/config.go',
    docker: `${RUNTIME}/docker/docker.go`,
    containerd: `${RUNTIME}/containerd/containerd.go`,
    incus: `${RUNTIME}/incus/incus.go`,
  },
  license: 'LICENSE',
  async convert(files) {
    const config = await go.readPackage([files.config]);
    const lima = await go.readPackage([files.lima]);
    const validation = await parse('go', files.validation);
    const modes = [config, lima].flatMap(({ constants }) =>
      [...constants].filter(([name]) => name.startsWith('ProvisionMode')).map(([, { value }]) => String(value)),
    );
    return {
      schemas: {
        colima: undocumented(
          convert(config, annotated(files.defaults), {
            // `IsNoneRuntime` compares with a word that has no constant.
            runtime: [...(await runtimes([files.docker, files.containerd, files.incus])), 'none'],
            vmType: accepted(validation, 'validVMTypes'),
            mountType: accepted(validation, 'validMountTypes'),
            portForwarder: accepted(validation, 'validPortForwarders'),
            'provision.mode': modes,
          }),
        ),
      },
    };
  },
  expect: {
    colima: {
      keys: 28,
      has: ['cpu', 'docker', 'mounts', 'provision', ['kubernetes', 'k3sArgs'], ['network', 'gatewayAddress']],
      enums: 6,
    },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
