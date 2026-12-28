// AgentsView publishes no schema. The struct that decodes `config.toml` gives its keys and their types; the code that
// validates a setting gives the values and range it takes, and the documentation's tables say what it is for.
import semver from 'semver';
import { undocumented, unwrap } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import * as go from '../lib/go.ts';
import { deprecated, document } from '../lib/shape.ts';
import { children, field, matches, type Node, string } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

const CONFIG = 'internal/config';
const DOCS = 'docs/configuration.md';

// What the config package takes from elsewhere, by the name its code gives the package.
const PACKAGES = {
  worktree: 'internal/worktree/rule.go',
  parser: 'internal/parser/types.go',
  friction: 'internal/friction/signal.go',
  extract: 'internal/recall/extract/prompts.go',
  server: 'internal/server/huma_routes_config.go',
};

const lookup = <T>(map: Map<string, T>, name: string): T => {
  const found = map.get(name);
  if (found === undefined) throw new Error(`agentsview: no ${name}`);
  return found;
};

// ---- Reading the code

// The entries of a composite literal: what each stands for, whether or not the list names its type again.
const entries = (list: Node): Node[] =>
  children(field(list, 'body')).map(entry => (entry.type === 'literal_element' ? children(entry)[0] : entry));

// The fields of one entry written `{ Name: value }`.
function keyed(entry: Node): Record<string, Node> {
  const body = entry.type === 'composite_literal' ? field(entry, 'body') : entry;
  return Object.fromEntries(
    children(body)
      .filter(element => element.type === 'keyed_element')
      .map(element => {
        const [key, value] = children(element).map(part =>
          part.type === 'literal_element' ? children(part)[0] : part,
        );
        return [key.text, value];
      }),
  );
}

// The condition a comparison belongs to also asks something else, so it is no limit of its own.
function conditional(node: Node): boolean {
  for (let above = node.parent; above && above.type !== 'block'; above = above.parent)
    if (above.type === 'binary_expression' && above.childForFieldName('operator')?.type === '&&') return true;
  return false;
}

// What `body` holds the expression `text` to: the values it is compared with or that a `switch` over it lists, and the
// range outside of which the function reports an error.
export function limits(body: Node, text: string, pkg: go.Package): { values: (string | number)[]; range: Schema } {
  const values: (string | number)[] = [];
  const range: Schema = {};
  for (const { node } of matches(body, '(binary_expression) @node')) {
    if (field(node, 'left').text !== text) continue;
    const value = go.valueOf(field(node, 'right'), pkg);
    const operator = field(node, 'operator').type;
    if (typeof value === 'string') values.push(value);
    if (typeof value !== 'number' || conditional(node)) continue;
    if (operator === '<') range.minimum = value;
    if (operator === '<=') range.minimum = value + 1;
    if (operator === '>') range.maximum = value;
    if (operator === '>=') range.maximum = value - 1;
  }
  for (const { over, node } of matches(body, '(expression_switch_statement value: (_) @over) @node')) {
    if (over.text !== text) continue;
    for (const option of children(node).filter(child => child.type === 'expression_case'))
      for (const label of children(field(option, 'value'))) {
        const value = go.valueOf(label, pkg);
        if (value !== undefined) values.push(value);
      }
  }
  return { values: [...new Set(values)].filter(value => value !== ''), range };
}

// ---- What the types do not say. A `*` in a path stands for a name of the user's.

// Where a function checks a setting: the function, and the expression that holds the setting there.
const CHECKED: Record<string, [name: string, expression: string]> = {
  tool_result_images: ['ParseToolResultImages', 'ToolResultImages(value)'],
  cursor_max_transcript_mb: ['Config.applyCursorMaxTranscriptMB', 'mb'],
  assets_max_mb: ['Config.validateSections', 'c.AssetsMaxMB'],
  'proxy.mode': ['normalizeProxyConfig', 'cfg.Mode'],
  'proxy.public_port': ['normalizeProxyConfig', 'cfg.PublicPort'],
  'pg.raw_poll_seconds': ['PGConfig.ValidateRawDerivation', 'p.RawPollSeconds'],
  'pg.raw_attempt_seconds': ['PGConfig.ValidateRawDerivation', 'p.RawAttemptSeconds'],
  'pg.raw_max_attempts': ['PGConfig.ValidateRawDerivation', 'p.RawMaxAttempts'],
  'vector.roles': ['VectorConfig.Validate', 'role'],
  'vector.recall_max_revision_lag': ['VectorConfig.Validate', 'c.RecallMaxRevisionLag'],
  'vector.embeddings.dimension': ['VectorConfig.Validate', 'c.Embeddings.Dimension'],
  'vector.embeddings.max_input_chars': ['VectorConfig.Validate', 'c.Embeddings.MaxInputChars'],
  'vector.embeddings.model_context_tokens': ['VectorConfig.Validate', 'c.Embeddings.ModelContextTokens'],
  'vector.embeddings.servers.*.api': ['VectorEmbeddingsServerConfig.validate', 'c.API'],
  'vector.embeddings.servers.*.batch_size': ['VectorEmbeddingsServerConfig.validate', 'c.BatchSize'],
  'vector.embeddings.servers.*.max_batch_tokens': ['VectorEmbeddingsServerConfig.validate', 'c.MaxBatchTokens'],
  'vector.embeddings.servers.*.concurrency': ['VectorEmbeddingsServerConfig.validate', 'c.Concurrency'],
  'vector.embeddings.servers.*.max_retries': ['VectorEmbeddingsServerConfig.validate', 'c.MaxRetries'],
  'recall.extract.candidate_findings': ['RecallExtractConfig.Validate', 'c.CandidateFindings'],
  'recall.extract.max_window_chars': ['RecallExtractConfig.Validate', 'c.MaxWindowChars'],
  'recall.extract.max_tokens': ['RecallExtractConfig.Validate', 'c.MaxTokens'],
  'recall.extract.servers.*.concurrency': ['RecallExtractServerConfig.validate', 's.Concurrency'],
  'friction.backfill_days': ['FrictionConfig.Validate', 'c.BackfillDays'],
  'friction.kata.min_sessions': ['FrictionConfig.Validate', 'c.Kata.MinSessions'],
  'custom_model_pricing.*.input_microdollars_per_mtok': ['decodeCustomModelPricing', 'rate.InputMicrodollarsPerMTok'],
  'custom_model_pricing.*.output_microdollars_per_mtok': ['decodeCustomModelPricing', 'rate.OutputMicrodollarsPerMTok'],
  'custom_model_pricing.*.cache_creation_microdollars_per_mtok': [
    'decodeCustomModelPricing',
    'rate.CacheCreationMicrodollarsPerMTok',
  ],
  'custom_model_pricing.*.cache_creation_1h_microdollars_per_mtok': [
    'decodeCustomModelPricing',
    'rate.CacheCreation1hMicrodollarsPerMTok',
  ],
  'custom_model_pricing.*.cache_read_microdollars_per_mtok': [
    'decodeCustomModelPricing',
    'rate.CacheReadMicrodollarsPerMTok',
  ],
};

// Text settings that `time.ParseDuration` reads. Left empty, they take their default.
const DURATIONS = [
  'vector.embeddings.servers.*.timeout',
  'recall.extract.servers.*.timeout',
  'recall.extract.quiet_period',
  'recall.extract.failure_backoff',
];
// Those that `ParseBackstopInterval` reads, which also takes `off`.
const BACKSTOPS = ['vector.embed.backstop_interval', 'recall.extract.backstop_interval'];

const SPAN = '[+-]?(0|((\\d+(\\.\\d*)?|\\.\\d+)(ns|us|µs|μs|ms|s|m|h))+)';
const duration = (): Schema => ({ type: 'string', pattern: `^${SPAN}$` });

// Keys an entry must have, which the code that reads the list reports when they are missing.
const REQUIRED: Record<string, string[]> = {
  remote_hosts: ['host'],
  session_sources: ['agent', 'dir'],
  archive_sources: ['name'],
  worktree_mappings: ['path_prefix'],
};

// Tables of the documentation: the file, a key only that table has, and the table of config.toml it is about.
const TABLES: [file: string, key: string, at: string][] = [
  [DOCS, 'cursor_secret', ''],
  [DOCS, 'live_tokens', 'agents.codex-cloud'],
  [DOCS, 'exact_matches', 'automated'],
  [DOCS, 'integrations.docbank.url', ''],
  [DOCS, 'archive_sources', ''],
  ['docs/remote-access.md', 'proxy.mode', ''],
  ['docs/pg-sync.md', 'exclude_projects', 'pg'],
  ['docs/clickhouse-sync.md', 'default_clickhouse', 'clickhouse'],
  ['docs/token-usage.md', 'price_as', 'custom_model_pricing.*'],
];

// ---- Documentation

const plain = (markdown: string) => markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('\\|', '|');

// The rows of each table of a Markdown file that name a key in their first cell: key to the text of the last cell.
export function tables(markdown: string): Map<string, string>[] {
  return [...markdown.matchAll(/(?:^\|.*\|[ \t]*$\n?)+/gm)].map(
    ([table]) =>
      new Map(
        table.split('\n').flatMap(line => {
          const cells = line.split(/(?<!\\)\|/).slice(1, -1);
          const key = cells[0]?.trim().match(/^`\[*(\w[\w.-]*)\]*`$/)?.[1];
          return key ? [[key, plain((cells.at(-1) as string).trim())] as const] : [];
        }),
      ),
  );
}

// Path to description, from the tables of `TABLES`. The first that describes a key wins.
function documentation(files: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [file, key, at] of TABLES) {
    const rows = tables(files[file]).find(table => table.has(key));
    if (!rows) throw new Error(`agentsview: no table of ${file} has ${key}`);
    for (const [name, text] of rows) {
      const path = at && name !== 'default_clickhouse' ? `${at}.${name}` : name;
      if (!out.has(path)) out.set(path, text);
    }
  }
  return out;
}

// ---- Schema

export interface Agent {
  name: string;
  title: string;
  // Whether it reads directories the user can set, and homes.
  dirs: boolean;
  homes: boolean;
  // Whether its only directory is AgentsView's own.
  own: boolean;
  legacy?: string;
}

// The session providers of `parser.Registry`.
export function agents(parser: go.Package): Agent[] {
  return entries(lookup(parser.variables, 'Registry')).map(entry => {
    const { Type, DisplayName, EnvVar, ConfigKey, HomesSupported, FileBased, DataDirRoot } = keyed(entry);
    const name = go.valueOf(Type, parser);
    if (typeof name !== 'string') throw new Error(`agentsview: no constant ${Type.text}`);
    return {
      name,
      title: string(DisplayName),
      dirs: FileBased?.text === 'true' || !!string(EnvVar),
      homes: HomesSupported?.text === 'true',
      own: !!DataDirRoot,
      legacy: string(ConfigKey),
    };
  });
}

const strings = (): Schema => ({ type: 'array', items: { type: 'string' } });
const object = (properties: Record<string, Schema>, rest: Schema = {}): Schema => ({
  type: 'object',
  properties,
  additionalProperties: false,
  ...rest,
});

// The settings of the providers whose table a function reads by hand, in place of a struct: that function, and what it
// takes. `check` holds the two together.
const BY_HAND: Record<string, { read: string[]; properties: Record<string, Schema> }> = {
  'codex-cloud': {
    read: ['parseCodexCloudTable'],
    properties: {
      enabled: { type: 'boolean' },
      live_tokens: { type: 'boolean' },
      endpoint: { type: 'string' },
      usage_endpoint: { type: 'string' },
    },
  },
  'claude-ai': { read: ['parseClaudeAITable'], properties: { organizations: strings() } },
  chatgpt: {
    read: ['parseChatGPTTable', 'parseChatGPTProjects'],
    properties: {
      include_regular: { type: 'boolean' },
      projects: {
        type: 'array',
        items: object(
          {
            // Compared in lower case and without the space around it.
            id: { type: 'string', pattern: '^\\s*[gG]-[pP]-[0-9a-fA-F]{32}\\s*$' },
            name: { type: 'string', maxLength: 80 },
            selected: { type: 'boolean' },
          },
          { required: ['id'] },
        ),
      },
    },
  },
};

// Fails when a function that reads a table by hand takes other keys than `BY_HAND` says.
function check(config: go.Package): void {
  for (const [agent, { read, properties }] of Object.entries(BY_HAND)) {
    const nested = Object.values(properties).flatMap(({ items }) => Object.keys(items?.properties ?? {}));
    const known = [...Object.keys(properties), ...nested].sort();
    const found = read.flatMap(name => limits(lookup(config.functions, name), 'key', config).values);
    const taken = [...new Set(found)].sort();
    if (taken.join() !== known.join()) throw new Error(`agentsview: agents.${agent} takes ${taken.join(', ')}`);
  }
}

const isDirectory = (agent: Agent) => agent.dirs && !agent.own;

// `[agents.ID]`, and the top-level keys that held the same lists before it.
function directories(config: go.Package, all: Agent[], docs: Map<string, string>) {
  const about = go.doc(lookup(config.types, 'AgentDirectoryConfig'));
  // `A nil Dirs leaves … clears them.` and `Homes always add …`
  const [dirs, homes] = [/A nil Dirs[\s\S]*?them\./, /Homes\s[\s\S]*?\./].map(pattern => about.match(pattern)?.[0]);
  const list = (description?: string) => ({ ...strings(), ...(description && { description: unwrap(description) }) });
  const properties = Object.fromEntries(
    all.map(agent => {
      const hand = BY_HAND[agent.name]?.properties ?? {};
      const own = Object.fromEntries(
        Object.entries(hand).map(([key, schema]) => {
          const description = docs.get(`agents.${agent.name}.${key}`);
          return [key, { ...schema, ...(description && { description }) }];
        }),
      );
      return [
        agent.name,
        object(
          { ...own, ...(isDirectory(agent) && { dirs: list(dirs) }), ...(agent.homes && { homes: list(homes) }) },
          { description: docs.get(`agents.${agent.name}`) ?? agent.title },
        ),
      ];
    }),
  );
  const old = (path: string) => deprecated({ ...strings(), description: `Now \`${path}\`.` }, `Use ${path}.`);
  const legacy = Object.fromEntries(
    all.flatMap(({ name, legacy }) => (legacy ? [[legacy, old(`agents.${name}.dirs`)]] : [])),
  );
  // `keys["claude_homes"] = "homes"`
  for (const { key } of matches(
    lookup(config.functions, 'convertAgentTableMap'),
    `(assignment_statement
      left: (expression_list (index_expression operand: (identifier) @map index: (interpreted_string_literal) @key))
      right: (expression_list (interpreted_string_literal) @field)
      (#eq? @map "keys") (#eq? @field "\\"homes\\""))`,
  )) {
    const name = string(key).replace(/_homes$/, '');
    if (!all.some(agent => agent.name === name && agent.homes)) throw new Error(`agentsview: ${key.text} of no agent`);
    legacy[string(key)] = old(`agents.${name}.homes`);
  }
  return { agents: object(properties, { description: 'Settings of each session provider, by its ID.' }), legacy };
}

export interface Sources {
  config: go.Package;
  others: Record<keyof typeof PACKAGES, go.Package>;
  // Documentation files by path.
  docs: Record<string, string>;
}

export function convert({ config, others, docs: pages }: Sources): Schema {
  const docs = documentation(pages);
  const all = agents(others.parser);
  check(config);

  const typed = (pkg: go.Package, type: string) =>
    [...pkg.constants.values()].filter(constant => constant.type === type && constant.value !== '').map(c => c.value);
  const names = (list: Agent[]) => list.map(agent => agent.name);
  // The constants of `ProviderStoredAgents`: a provider may store sessions under a second ID.
  const stored = matches(lookup(others.parser.functions, 'ProviderStoredAgents'), '(identifier) @name')
    .map(({ name }) => others.parser.constants.get(name.text)?.value)
    .filter(value => value !== undefined);
  const listed = (pkg: go.Package, name: string) =>
    entries(lookup(pkg.variables, name)).map(entry => go.valueOf(entry, pkg) as string);

  // Closed sets that no function above compares.
  const choices: Record<string, (string | number)[]> = {
    archive_content: typed(config, 'ArchiveContent'),
    'terminal.mode': typed(others.server, 'terminalMode'),
    disabled_agents: names(all.filter(agent => agent.dirs)),
    'session_sources.agent': names(all.filter(isDirectory)),
    'vector.agents': [...new Set([...names(all), ...stored])],
    'insights.default_agent': listed(config, 'insightAgentNames'),
    'friction.kata.kinds': listed(others.friction, 'FileableKinds'),
    'recall.extract.prompts.profile': entries(lookup(others.extract.variables, 'builtinProfiles')).map(entry =>
      string(keyed(entry).Name),
    ),
    'worktree_mappings.layout': limits(lookup(others.worktree.functions, 'Rule.Normalize'), 'r.Layout', others.worktree)
      .values,
  };
  // `{"max_threads", "AGENTSVIEW_…", 0, func …}`
  const tuning = Object.fromEntries(
    entries(lookup(config.variables, 'clickHouseTuningSpecs')).map(row => {
      const [key, , minimum] = children(row).map(cell => go.literal(children(cell)[0]));
      return [`clickhouse.${key}`, { minimum }];
    }),
  );
  const used = new Set<string>();

  // A type's schema with what the code asks of the setting at `path`.
  function constrain(path: string, schema: Schema): Schema {
    if (schema.type === 'array') return { ...schema, items: constrain(path, schema.items) };
    if (DURATIONS.includes(path) || BACKSTOPS.includes(path) || tuning[path]) used.add(path);
    if (DURATIONS.includes(path)) return { type: 'string', pattern: `^(${SPAN})?$` };
    if (BACKSTOPS.includes(path)) return { type: 'string', pattern: `^\\s*([oO][fF][fF]|${SPAN})?\\s*$` };
    if (tuning[path]) return { ...schema, ...tuning[path] };
    let values = choices[path];
    let range: Schema = {};
    if (CHECKED[path]) {
      const [name, expression] = CHECKED[path];
      const found = limits(lookup(config.functions, name), expression, config);
      if (schema.type === 'string') values = found.values;
      else range = found.range;
      if (!values?.length && !Object.keys(range).length)
        throw new Error(`agentsview: ${name} does not check ${expression}`);
    } else if (!values) return schema;
    else if (!values.length) throw new Error(`agentsview: no values of ${path}`);
    used.add(path);
    return { ...schema, ...(values?.length && { enum: values }), ...range };
  }

  function goType(node: Node, path: string, pkg: go.Package): Schema {
    switch (node.type) {
      case 'pointer_type':
        return goType(node.namedChild(0) as Node, path, pkg);
      case 'slice_type':
        return { type: 'array', items: goType(field(node, 'element'), path, pkg) };
      case 'map_type': {
        const value = field(node, 'value');
        // Handed on as it is, whatever it holds.
        if (value.text === 'any') return { type: 'object' };
        return { type: 'object', additionalProperties: goType(value, `${path}.*`, pkg) };
      }
      case 'qualified_type': {
        const from = field(node, 'package').text;
        const name = field(node, 'name').text;
        if (node.text === 'time.Duration') return duration();
        const other = others[from as keyof typeof PACKAGES];
        if (other) return named(name, path, other);
      }
    }
    if (node.text === 'string') return { type: 'string' };
    if (node.text === 'bool') return { type: 'boolean' };
    if (/^int(64)?$/.test(node.text)) return { type: 'integer' };
    if (node.text === 'float64') return { type: 'number' };
    if (node.type === 'type_identifier') return named(node.text, path, pkg);
    throw new Error(`agentsview: ${path} has the type ${node.text}`);
  }

  function named(name: string, path: string, pkg: go.Package): Schema {
    const type = field(lookup(pkg.types, name), 'type');
    if (type.type === 'struct_type') return struct(type, path, pkg);
    const values = typed(pkg, name);
    return { ...goType(type, path, pkg), ...(values.length && { enum: values }) };
  }

  // The keys of a struct by their toml tags, those of an embedded one among them.
  function properties(node: Node, path: string, pkg: go.Package): Record<string, Schema> {
    const out: Record<string, Schema> = {};
    for (const { names, type, tag, doc } of go.fields(node)) {
      const key = go.tags(tag).toml?.split(',')[0];
      if (!names.length && !key) Object.assign(out, properties(field(lookup(pkg.types, type.text), 'type'), path, pkg));
      if (!key || key === '-') continue;
      const at = path ? `${path}.${key}` : key;
      out[key] = describe(at, constrain(at, goType(type, at, pkg)), doc || about(type, pkg));
    }
    return out;
  }

  // The comment of the struct a field holds, itself or in a list or map, for a table whose field has none.
  function about(type: Node, pkg: go.Package): string {
    const item = type.childForFieldName('value') ?? type.childForFieldName('element') ?? type;
    const spec = item.type === 'type_identifier' ? pkg.types.get(item.text) : undefined;
    return spec?.childForFieldName('type')?.type === 'struct_type' ? go.doc(spec) : '';
  }

  const describe = (path: string, schema: Schema, comment = ''): Schema => {
    const description = docs.get(path) ?? unwrap(comment);
    return description ? { ...schema, description } : schema;
  };

  function struct(node: Node, path: string, pkg: go.Package): Schema {
    return object(properties(node, path, pkg), REQUIRED[path] && { required: REQUIRED[path] });
  }

  const table = (name: string, path: string) => named(name, path, config);
  const comment = (name: string) => go.doc(lookup(config.types, name));

  // The struct `config.toml` is decoded into is local to its function.
  const file = matches(
    lookup(config.functions, 'Config.applyConfigTOML'),
    '(var_spec name: (identifier) @name type: (struct_type) @type (#eq? @name "file"))',
  )[0]?.type;
  if (!file) throw new Error('agentsview: applyConfigTOML decodes no struct');
  // The struct of the whole configuration has the comments.
  const documented = new Map(
    go.fields(field(lookup(config.types, 'Config'), 'type')).flatMap(({ names, tag, doc }): [string, string][] => {
      const key = go.tags(tag).toml?.split(',')[0];
      const name = key && key !== '-' ? key : names[0];
      return [[name, doc]];
    }),
  );
  const root: Record<string, Schema> = {};
  for (const { names, type, tag } of go.fields(file)) {
    const key = go.tags(tag).toml;
    // Read by hand, so its type is `any`; the struct it ends in has its keys.
    const schema = key === 'raw_sync' ? table('RawSyncConfig', key) : goType(type, key, config);
    const doc = documented.get(key) || documented.get(names[0]) || about(type, config);
    root[key] = describe(key, constrain(key, schema), key === 'raw_sync' ? comment('RawSyncConfig') : doc);
  }

  // One target's settings, or a table for each of several.
  for (const key of ['pg', 'clickhouse']) {
    const { description, ...target } = root[key];
    root[key] = {
      ...target,
      additionalProperties: target,
      description: `${description}\n\nHolds the settings of one target, or a table of them for each named target, not both. No target may be named \`all\` or \`local\`.`,
    };
  }
  root.remote_access = deprecated({ ...root.remote_access, description: 'Now `require_auth`.' }, 'Use require_auth.');
  // Tables that functions of their own read.
  root.remote = describe('remote', table('RemoteConfig', 'remote'), comment('RemoteConfig'));
  root.custom_model_pricing = describe('custom_model_pricing', {
    type: 'object',
    additionalProperties: table('CustomModelRate', 'custom_model_pricing.*'),
  });
  const { agents: byAgent, legacy } = directories(config, all, docs);

  const missed = [...Object.keys(CHECKED), ...Object.keys(choices), ...Object.keys(tuning), ...DURATIONS, ...BACKSTOPS];
  const unused = missed.filter(path => !used.has(path));
  if (unused.length) throw new Error(`agentsview: no setting ${unused.join(', ')}`);
  return document({
    title: 'AgentsView config.toml',
    additionalProperties: false,
    properties: { ...root, agents: byAgent, ...legacy },
  });
}

const generator = defineGenerator({
  app: 'agentsview',
  repository: 'kenn-io/agentsview',
  // Earlier releases keep these settings in other files and functions.
  versions: githubReleases('kenn-io/agentsview', {
    versioning: semverVersioning,
    filter: release => !!semver.valid(release.tag_name) && semver.gte(release.tag_name, '0.53.0'),
  }),
  sources: {},
  license: 'LICENSE',
  async convert(_, { tree }) {
    const pages = new Set(TABLES.map(([file]) => file));
    const single = new Set<string>([...Object.values(PACKAGES), ...pages]);
    const files = await tree(
      file =>
        single.has(file) ||
        (file.startsWith(`${CONFIG}/`) && /^[^/]+(?<!_test)\.go$/.test(file.slice(CONFIG.length + 1))),
    );
    const text = (file: string) => lookup(files, file);
    const others = Object.fromEntries(
      await Promise.all(
        Object.entries(PACKAGES).map(async ([name, file]) => [name, await go.readPackage([text(file)])] as const),
      ),
    ) as Sources['others'];
    const config = await go.readPackage([...files].filter(([file]) => file.startsWith(CONFIG)).map(([, body]) => body));
    return {
      schemas: {
        config: undocumented(convert({ config, others, docs: Object.fromEntries([...pages].map(p => [p, text(p)])) })),
      },
    };
  },
  expect: {
    config: {
      keys: 110,
      has: [
        'remote',
        'remote_hosts',
        'session_sources',
        'custom_model_pricing',
        ['agents', 'claude', 'dirs'],
        ['agents', 'codex', 'homes'],
        ['pg', 'url'],
        ['clickhouse', 'max_threads'],
        ['vector', 'embeddings', 'servers'],
        ['recall', 'extract', 'request', 'extra_body'],
      ],
      enums: 4,
    },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
