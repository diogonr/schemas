// RabbitMQ publishes no schema. Its cuttlefish schemas are what it checks rabbitmq.conf against.

import path from 'node:path';
import { undocumented, unwrap } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator, type Output } from '../lib/generator.ts';
import { document, escapeRegExp } from '../lib/shape.ts';
import { children, matches, type Node, parse } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';
import { parse as xml } from '../lib/xml.ts';

const REPOSITORY = 'rabbitmq/rabbitmq-server';
const FILES = /^deps\/[^/]+\/priv\/schema\/[^/]+\.(schema|partial)$/;
const EXAMPLE = 'deps/rabbit/docs/rabbitmq.conf.example';

// Erlang terms, read from the syntax tree. A tuple is { tuple }, a list an array, a "string" { string }, a binary
// `<<"text">>` its string, an atom its name and a number a number.
type Term = string | number | Term[] | { tuple: Term[] } | { string: string };

const isTuple = (term: Term): term is { tuple: Term[] } => typeof term === 'object' && 'tuple' in term;
const isText = (term: Term): term is { string: string } => typeof term === 'object' && 'string' in term;
const isList = (term: Term): term is Term[] => Array.isArray(term);

function tupleOf(term: Term): Term[] {
  if (!isTuple(term)) throw new Error(`Not a tuple: ${JSON.stringify(term)}`);
  return term.tuple;
}
function textOf(term: Term): string {
  if (!isText(term)) throw new Error(`Not a string: ${JSON.stringify(term)}`);
  return term.string;
}

// `\n`, or a character code in octal: string and quoted atom tokens keep their escapes.
const ESCAPE = /\\(\d{1,3}|[\s\S])/g;

const unquote = (text: string) =>
  text.slice(1, -1).replace(ESCAPE, (_, c: string) => {
    if (/^\d/.test(c)) return String.fromCharCode(Number.parseInt(c, 8));
    return ({ n: '\n', t: '\t' } as Record<string, string>)[c] ?? c;
  });

// `1_000`, `1.5e3` or `16#ff`.
function number(text: string): number {
  const [digits, base] = text.replaceAll('_', '').split('#').reverse();
  return base ? Number.parseInt(digits, Number(base)) : Number(digits);
}

// The terms inside a tuple, list or binary; comments between them are not terms.
const items = (node: Node): Term[] => children(node).map(term);

function term(node: Node): Term {
  switch (node.type) {
    case 'tuple':
      return { tuple: items(node) };
    case 'list':
      return items(node);
    case 'string':
      return { string: unquote(node.text) };
    // Adjacent strings, `"a" "b"`, are one.
    case 'concatables':
      return { string: items(node).map(textOf).join('') };
    case 'atom':
      return node.text.startsWith("'") ? unquote(node.text) : node.text;
    case 'integer':
    case 'float':
      return number(node.text);
    case 'unary_op_expr': {
      const [operator, operand] = node.children;
      if (operator?.type === '-' && operand && ['integer', 'float'].includes(operand.type))
        return -(term(operand) as number);
      break;
    }
    case 'binary': {
      const [element] = children(node);
      const inner = element?.childForFieldName('element');
      if (node.namedChildCount === 1 && inner) return term(inner);
      break;
    }
  }
  throw new Error(`Cannot read term: ${node.text.slice(0, 60)}`);
}

// The `%` lines that end a text.
const TRAILING_COMMENT = /(?:^[ \t]*%.*\n)*(?![\s\S])/m;
// A section banner, an editor's mode line or a licence header.
const HEADER = /^\s*([=-]{3,}|vim:|-\*-)|Mozilla Public/;
const SECTION = /^(?:More\s+(?:TLS|SSL)\s+options|(?:TCP|TLS|SSL)\s+listener\s+settings|Or can be more complex:)\.?$/i;

// The comment block right above a mapping: its `@doc` if it has one, without the Erlang examples. A file's header
// and a section banner say nothing about the one key below them.
function comment(before: string, setting: string): { description: string; separated?: boolean } {
  const adjacent = before.match(TRAILING_COMMENT)?.[0] ?? '';
  // Some mappings put a blank line after the Erlang example naming the underlying setting.
  const separated = !adjacent && /\n[ \t]*\n$/.test(before);
  const block = adjacent || (separated ? before.replace(/[ \t]*\n$/, '').match(TRAILING_COMMENT)?.[0] : '') || '';
  let lines = block
    .split('\n')
    .filter(Boolean)
    .map(line => line.replace(/^\s*%+ ?/, ''));
  const doc = lines.findIndex(line => line.startsWith('@doc'));
  if (doc >= 0) lines = lines.slice(doc);
  else if (block.length === before.length || lines.some(line => HEADER.test(line))) return { description: '' };
  if (
    separated &&
    doc < 0 &&
    !lines.some(line => new RegExp(`^\\s*\\{${escapeRegExp(setting.split('.').at(-1) || '')},`).test(line))
  )
    return { description: '' };
  // An example starts with `{` or `[`.
  const example = lines.findIndex(line => /^\s*[{[]/.test(line));
  if (example >= 0) lines = lines.slice(0, example);
  const description = lines
    .map(line => line.replace(/^@doc\s*/, '').replace(/^@see\s+/, 'See '))
    .join('\n')
    .trim();
  return { description: SECTION.test(description) ? '' : description, separated };
}

// The file's `{mapping, …}` and `{include_partial, …}` forms.
const DECLARATION = '(source_file (tuple . (atom) @kind (#match? @kind "^(mapping|include_partial)$")) @form)';

// One `{mapping, "key", "setting", [options]}`.
interface Mapping {
  key: string;
  options: Term[];
  setting?: string;
  partial?: string;
  separated?: boolean;
  description: string;
}

// `{include_partial, Name, {partial, "x"}, [{prefix, "a"}, …]}`: the partial's mappings under the prefix.
async function included([name, list]: Term[], partials: Map<string, string>): Promise<Mapping[]> {
  const settings = Object.fromEntries(
    (list as Term[]).map(entry => {
      const [option, value] = tupleOf(entry);
      return [option as string, isText(value) ? value.string : (value as string)];
    }),
  );
  const partialName = textOf(tupleOf(name)[1]);
  const partial = partials.get(partialName);
  if (!partial) throw new Error(`Unknown partial: ${partialName}`);
  const found: Mapping[] = [];
  // The prefix alone then takes the one word that turns the listener or feature off.
  if (settings.disable_with) {
    const datatype = { tuple: ['datatype', { tuple: ['enum', [settings.disable_with]] }] };
    found.push({ key: settings.prefix, options: [datatype], description: '' });
  }
  for (const mapping of await mappings(partial, partials))
    found.push({ ...mapping, key: `${settings.prefix}.${mapping.key}`, partial: partialName });
  return found;
}

// The mappings of one file, with the partials it includes.
async function mappings(text: string, partials: Map<string, string>): Promise<Mapping[]> {
  const root = await parse('erlang', text);
  if (root.hasError) {
    const [error] = root.descendantsOfType('ERROR');
    throw new Error(`Cannot parse cuttlefish schema at ${error?.text.slice(0, 60) ?? 'a missing token'}`);
  }
  const found: Mapping[] = [];
  for (const { form } of matches(root, DECLARATION)) {
    const [kind, ...rest] = tupleOf(term(form));
    if (kind === 'mapping') {
      const [key, setting, options] = rest;
      found.push({
        key: textOf(key),
        options: options as Term[],
        setting: textOf(setting),
        ...comment(text.slice(0, form.startIndex), textOf(setting)),
      });
    } else found.push(...(await included(rest, partials)));
  }
  return found;
}

const BOUNDS: Record<string, string> = {
  min: 'minimum',
  max: 'maximum',
  gt: 'exclusiveMinimum',
  lt: 'exclusiveMaximum',
};
function bounds(constraints: Term): Schema {
  if (constraints === 'positive') return { minimum: 1 };
  if (constraints === 'non_negative') return { minimum: 0 };
  return Object.assign(
    {},
    ...(constraints as Term[]).map(constraint => {
      if (constraint === 'positive' || constraint === 'non_negative') return bounds(constraint);
      const [name, value] = isTuple(constraint) ? constraint.tuple : [];
      if (typeof name !== 'string' || !BOUNDS[name]) throw new Error(`Unknown constraint: ${name ?? constraint}`);
      return { [BOUNDS[name]]: value };
    }),
  );
}
// Datatypes named by an atom. `true` and `false` are atoms like any other.
const SIMPLE_TYPES: Record<string, Schema> = {
  integer: { type: 'integer' },
  byte: { type: 'integer', minimum: 0, maximum: 255 },
  float: { type: 'number' },
  boolean: { type: 'boolean' },
  flag: { type: 'string', enum: ['on', 'off'] },
  bytesize: { type: ['integer', 'string'] },
  atom: { type: ['string', 'boolean'] },
};
const TEXT_TYPES = ['string', 'binary', 'file', 'ip', 'domain_socket', 'tagged_string', 'tagged_binary'];

function namedType(type: string): Schema {
  if (Object.hasOwn(SIMPLE_TYPES, type)) return structuredClone(SIMPLE_TYPES[type]);
  if (TEXT_TYPES.includes(type)) return { type: 'string' };
  throw new Error(`Unknown datatype: ${type}`);
}

// `{enum, [a, b]}`; `true` and `false` among the words may also be booleans.
function enumType(words: Term[]): Schema {
  const values = words.map(String);
  const booleans = values.filter(value => value === 'true' || value === 'false').map(value => value === 'true');
  if (!booleans.length) return { type: 'string', enum: values };
  return { type: ['string', 'boolean'], enum: [...values, ...booleans] };
}

// A datatype is an atom, such as `integer`, or a tuple such as `{enum, […]}` or `{integer, […constraints]}`.
function datatype(type: Term): Schema {
  if (typeof type === 'string') return namedType(type);
  const [kind, argument] = tupleOf(type);
  if (kind === 'enum') return enumType(argument as Term[]);
  if (kind === 'atom') return { type: 'string', enum: [argument] };
  if (kind === 'integer') return { type: 'integer', ...bounds(argument) };
  if (kind === 'float') return { type: 'number', ...bounds(argument) };
  if (kind === 'duration') return { type: ['integer', 'string'] };
  if (kind === 'list') return { type: 'string' };
  throw new Error(`Unknown datatype: ${kind}`);
}
// A value that any of the types takes.
function union(schemas: Schema[]): Schema {
  if (schemas.length === 1) return schemas[0];
  // Beside free text, listed words add nothing.
  if (schemas.some(s => [s.type].flat().includes('string') && !s.enum)) {
    const types = [...new Set(schemas.flatMap(s => s.type))];
    const limits = Object.assign({}, ...schemas.map(({ type: _type, enum: _enum, ...rest }) => rest));
    return { type: types.length > 1 ? types : types[0], ...limits };
  }
  return { anyOf: schemas };
}

// Validators whose whole rule JSON Schema can say. The others look at the node's files or parse text.
const VALIDATORS: Record<string, Schema> = {
  non_negative_integer: { minimum: 0 },
  non_zero_positive_integer: { minimum: 1 },
  port: { minimum: 1, maximum: 65534 },
  max_message_size: { minimum: 1, maximum: 536870912 },
  mirroring_sync_batch_size: { minimum: 1, maximum: 1000000 },
  connection_close_timeout: { maximum: 5000 },
  positive_16_bit_unsigned_integer: { minimum: 1, maximum: 65535 },
  positive_32_bit_unsigned_integer: { minimum: 1, maximum: 4294967295 },
  https_uri: { pattern: '^https://' },
  valid_regex: { minLength: 1 },
};

// The values of every `{name, Value}` option of a mapping.
const optionValues = (options: Term[], name: string): Term[] =>
  options.filter(option => isTuple(option) && option.tuple[0] === name).map(option => tupleOf(option)[1]);

// The default of a term as the JSON view writes it: a "string", a list of one string, a number or an atom.
function plainDefault(value: Term): string | number | undefined {
  if (isText(value)) return value.string;
  if (!isList(value)) return value as string | number;
  const oneString = value.every(isText) && value.length === 1;
  return oneString ? textOf(value[0]) : undefined;
}

function defaultValue(options: Term[], schema: Schema): string | number | boolean | undefined {
  const [written] = optionValues(options, 'default');
  if (written === undefined) return;
  const value = plainDefault(written);
  const types = [schema, ...(schema.anyOf || [])].flatMap(s => s.type);
  if ((value === 'true' || value === 'false') && types.includes('boolean')) return value === 'true';
  return value;
}

function property({ options, description }: Mapping): Schema {
  const [type] = optionValues(options, 'datatype');
  // Without a datatype cuttlefish takes a string.
  const types = type === undefined ? ['string'] : [type].flat();
  const validators = optionValues(options, 'validators').flat();
  const limits = Object.assign({}, ...validators.map(name => isText(name) && VALIDATORS[name.string]));
  // A list of words needs no limits.
  const limited = types.map(datatype).map(s => (s.enum ? s : { ...s, ...limits }));
  const schema = union(limited);
  const value = defaultValue(options, schema);
  return { ...schema, ...(description && { description }), ...(value !== undefined && { default: value }) };
}

// One part of a key, where `\.` is a dot inside a name.
const PART = '(?:[^.\\\\]|\\\\.)+';
// Whether a key has a part the user names, such as `$name`.
const variable = (key: string) => key.split('.').some(part => part.startsWith('$'));

// A key with `$` parts as a pattern.
function keyPattern(key: string, literals: string[]): string {
  const parts = key.split('.').map(part => (part.startsWith('$') ? PART : escapeRegExp(part)));
  const pattern = `^${parts.join('\\.')}$`;
  // A key with its own mapping is not also one of the named ones.
  const own = literals.filter(literal => new RegExp(pattern).test(literal));
  return own.length ? `^(?!(?:${own.map(escapeRegExp).join('|')})$)${pattern.slice(1)}` : pattern;
}

// `sources` are the schema and partial files by path.
// Descriptions above exact assignments in the upstream example configuration. Double-hash lines are prose;
// single-hash assignments (including commented alternatives) end their block.
function exampleDescriptions(text: string): Map<string, string> {
  const found = new Map<string, string>();
  let lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const prose = line.match(/^##(?: |$)(.*)$/);
    if (prose) {
      lines.push(prose[1]);
      continue;
    }
    const entry = line.match(/^(?:#\s*)?([\w.-]+)\s*=/);
    if (entry && lines.length) {
      const description = unwrap(lines);
      if (description && !SECTION.test(description) && !found.has(entry[1])) found.set(entry[1], description);
    }
    lines = [];
  }
  return found;
}

// The RabbitMQ guide has both Markdown and HTML tables. Use only a configuration-key/description table and exact
// keys (not example instance names or unrelated Erlang options). Strip embedded default examples from HTML cells.
// A guide often explains a configuration variable immediately before an ini example that sets it. Match a single
// backticked key (or unambiguous leaf name) in that paragraph to an actual assignment in the example.
function referenceProse(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const fence = lines[index].match(/^```([^\s]*)\s*$/);
    if (!fence) continue;
    const end = lines.findIndex((line, at) => at > index && /^```\s*$/.test(line));
    if (end < 0) break;
    if (!['', 'ini', 'conf', 'properties', 'text'].includes(fence[1])) {
      index = end;
      continue;
    }
    const keys = [
      ...new Set(
        lines.slice(index + 1, end).flatMap(line => {
          const assignment = line.match(/^\s*(?:#\s*)?([\w.-]+)\s*=/);
          return assignment ? [assignment[1]] : [];
        }),
      ),
    ];
    const prose: string[] = [];
    let at = index - 1;
    while (at >= 0 && !lines[at].trim()) at--;
    while (at >= 0 && lines[at].trim() && !/^\s*(?:#|\||```|<|[-*]\s)/.test(lines[at]))
      prose.unshift(lines[at--].trim());
    const description = unwrap(prose);
    const mentions = new Set([...description.matchAll(/`([\w.-]+)`/g)].map(([, key]) => key));
    const named = keys.filter(key => mentions.has(key) || mentions.has(key.split('.').at(-1) || ''));
    if (named.length === 1 && description && !found.has(named[0])) found.set(named[0], description);
    index = end;
  }
  return found;
}

function referenceDescriptions(documents: string[]): Map<string, string> {
  const found = new Map<string, string>();
  const keyOf = (text: string) => text.replaceAll('`', '').trim();
  const add = (key: string, value: string) => {
    if (/^[\w.$-]+$/.test(key) && value && !found.has(key))
      found.set(key, value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
  };
  const columns = (headings: string[]) => ({
    key: headings.findIndex(text => /^(?:Configuration Key|Key|.*rabbitmq\.conf.*Setting)$/i.test(text)),
    description: headings.findIndex(text => /^(?:Description|Documentation)$/i.test(text)),
  });
  for (const text of documents) {
    for (const match of text.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/g)) {
      const rows = xml(match[0], { html: true }).find('tr');
      const { key, description } = columns(rows[0]?.find('th').map(cell => cell.line) || []);
      if (key < 0 || description < 0) continue;
      for (const row of rows.slice(1)) {
        const cells = row.find('td');
        const cell = cells[description];
        if (!cells[key] || !cell) continue;
        const prose = cell.children
          .filter(child => typeof child === 'string' || child.name !== 'div')
          .map(child => (typeof child === 'string' ? child : child.text))
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        add(keyOf(cells[key].line), prose);
      }
    }
    let indices = { key: -1, description: -1 };
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('|')) {
        indices = { key: -1, description: -1 };
        continue;
      }
      const cells = line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map(cell => cell.trim());
      const header = columns(cells);
      if (header.key >= 0 && header.description >= 0) {
        indices = header;
        continue;
      }
      if (indices.key < 0 || indices.description < 0) continue;
      const key = cells[indices.key]?.match(/^`([\w.$-]+)`$/)?.[1];
      if (key) add(key, cells[indices.description]);
    }
  }
  for (const text of documents) for (const [key, description] of referenceProse(text)) add(key, description);
  return found;
}

// Erlang's documented tuple options are the actual options to which these Cuttlefish partials map. Use the first
// descriptive paragraph, avoiding native default values and legacy option replacement advice when RabbitMQ differs.
function otpDescriptions(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const doc of text.matchAll(/-doc\s+"""([\s\S]*?)"""\./g)) {
    const lines = doc[1].split('\n');
    for (const [index, line] of lines.entries()) {
      const option = line.match(/^- \*\*`\{(\w+),[^`]+`[^*]*\*\*(?:\s*\[\]\(\)\{[^}]+\})?\s*(?:-\s*)?(.*)$/);
      if (!option || found.has(option[1])) continue;
      const paragraph: string[] = option[2] ? [option[2]] : [];
      let at = index + 1;
      while (at < lines.length && !lines[at].trim() && !paragraph.length) at++;
      while (at < lines.length && /^\s+\S/.test(lines[at])) paragraph.push(lines[at++].trim());
      const description = unwrap(paragraph).split(/(?<=\.)\s+(?=[Dd]efaults?\b)/)[0];
      if (description && !/^(?:Use option|Deprecated)/i.test(description)) found.set(option[1], description);
    }
  }
  return found;
}

interface Documentation {
  guides?: string[];
  ssl?: string;
  tcp?: string[];
}

export async function convert(sources: Map<string, string>, docs: Documentation = {}): Promise<Schema> {
  const documented = exampleDescriptions(sources.get(EXAMPLE) || '');
  const reference = referenceDescriptions(docs.guides || []);
  const ssl = otpDescriptions(docs.ssl || '');
  // These four file/credential options are the same inputs in every TLS partial. The guide describes the
  // listener's certificate and key as server files; the shared parser also supports client-side files.
  for (const key of ['cacertfile', 'certfile', 'keyfile', 'password']) {
    const description = reference.get(`ssl_options.${key}`);
    if (description)
      ssl.set(
        key,
        description.replace(/^Server /, '').replace(/^./, char => char.toUpperCase()),
      );
  }
  const tcp = new Map((docs.tcp || []).flatMap(text => [...otpDescriptions(text)]));
  const partials = new Map<string, string>(),
    schemas: string[] = [];
  for (const [file, text] of [...sources].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (file.endsWith('.partial')) partials.set(path.basename(file, '.partial'), text);
    else if (file.endsWith('.schema')) schemas.push(text);
  }
  const all = new Map<string, Schema>();
  const declarations = (await Promise.all(schemas.map(text => mappings(text, partials)))).flat();
  const mapped = new Map<string, Set<string>>();
  for (const mapping of declarations) {
    if (!mapping.setting) continue;
    const keys = mapped.get(mapping.setting) || new Set<string>();
    keys.add(mapping.key);
    mapped.set(mapping.setting, keys);
  }
  for (const mapping of declarations) {
    const aliases = optionValues(mapping.options, 'alias')
      .slice(0, 1)
      .filter(isText)
      .map(alias => alias.string);
    for (const key of [mapping.key, ...aliases].filter(Boolean)) {
      const native =
        mapping.partial === 'ssl_options' ? ssl : mapping.partial === 'tcp_listen_options' ? tcp : undefined;
      const exact = reference.get(key) || documented.get(key) || documented.get(mapping.key);
      const separated =
        mapping.separated && mapping.setting && mapped.get(mapping.setting)?.size === 1
          ? mapping.description
          : undefined;
      const description =
        (!mapping.separated && mapping.description) ||
        exact ||
        separated ||
        (mapping.setting && native?.get(mapping.setting)) ||
        '';
      all.set(key, property({ ...mapping, description }));
    }
  }
  const keys = [...all.keys()].sort();
  const literals = keys.filter(key => !variable(key));
  return document({
    title: 'rabbitmq.conf',
    properties: Object.fromEntries(literals.map(key => [key, all.get(key)])),
    patternProperties: Object.fromEntries(keys.filter(variable).map(key => [keyPattern(key, literals), all.get(key)])),
    additionalProperties: false,
  });
}

// Keys any release has, whether as a name or under a pattern.
const EXPECTED = ['listeners.tcp.default', 'default_user', 'ssl_options.verify', 'management.tcp.port'];

function incomplete({ schemas: { rabbitmq } }: Output): string[] {
  const keys = Object.keys(rabbitmq.properties).length;
  const patterns = Object.keys(rabbitmq.patternProperties);
  const accepts = (key: string) =>
    key in rabbitmq.properties || patterns.some(pattern => new RegExp(pattern).test(key));
  return keys < 400 || patterns.length < 60 || !EXPECTED.every(accepts)
    ? [`${keys} keys, ${patterns.length} patterns`]
    : [];
}

const generator = defineGenerator({
  app: 'rabbitmq',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning }),
  sources: {},
  async convert(_, context) {
    const version = context.release.version.match(/^v(\d+\.\d+)/)?.[1];
    const guide = `https://raw.githubusercontent.com/rabbitmq/rabbitmq-website/main/versioned_docs/version-${version}/`;
    const optional = async (url: string) => {
      try {
        return await context.download(url);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('404 ')) return '';
        throw error;
      }
    };
    const otp = 'https://raw.githubusercontent.com/erlang/otp/OTP-28.3/lib/';
    const supportedOtp = !!version && version.localeCompare('4.4', undefined, { numeric: true }) >= 0;
    const [sources, guides, ssl, tcp] = await Promise.all([
      context.tree(file => FILES.test(file) || file === EXAMPLE),
      Promise.all(
        [
          'configure.md',
          'ssl/index.md',
          'oauth2.md',
          'limits.md',
          'auth-cache-backend.md',
          'ldap.md',
          'cluster-formation.md',
          'mqtt.md',
          'stomp.md',
          'stream.md',
          'networking.md',
          'logging.md',
          'management/index.md',
          'memory.md',
          'definitions.md',
          'web-mqtt.md',
          'web-stomp.md',
        ].map(async file => {
          const text = await optional(guide + file);
          return file === 'configure.md'
            ? text.split('The following configuration settings can be set in\nthe [advanced config file]')[0]
            : text;
        }),
      ),
      supportedOtp ? context.download(`${otp}ssl/src/ssl.erl`) : '',
      supportedOtp
        ? Promise.all(['inet', 'gen_tcp'].map(file => context.download(`${otp}kernel/src/${file}.erl`)))
        : [],
    ]);
    return { schemas: { rabbitmq: undocumented(await convert(sources, { guides, ssl, tcp })) } };
  },
  expect: incomplete,
  source: context => `https://github.com/${REPOSITORY}/tree/${context.ref}/deps`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
