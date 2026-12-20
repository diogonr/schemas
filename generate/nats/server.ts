// NATS publishes no schema of nats-server.conf: its keys are read from the parser, the `switch` statements of
// server/opts.go.
import { undocumented } from '../../lib/docs.ts';
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { fields, types } from '../../lib/go.ts';
import { anyCase, choice, document, many } from '../../lib/shape.ts';
import { string as literal, matches, type Node, parse, within } from '../../lib/source.ts';
import { githubReleases, semverVersioning } from '../../lib/versions.ts';

const REPOSITORY = 'nats-io/nats-server';

// The nodes of a case of a key switch, and the keys it is for: undefined for `default`.
interface Case {
  names?: string[];
  nodes: Node[];
}

// A `switch` over a key, and whether the parser folds the key's case.
interface KeySwitch {
  insensitive: boolean;
  cases: Case[];
}

// Function and method declarations: the name and the body.
const FUNCTION = `
  (function_declaration name: (identifier) @name body: (block) @body)
  (method_declaration name: (field_identifier) @name body: (block) @body)`;

// Function name to its body. A later file declares a name over an earlier one.
function functions(roots: Node[]): Map<string, Node> {
  const found = new Map<string, Node>();
  for (const root of roots) for (const { name, body } of matches(root, FUNCTION)) found.set(name.text, body);
  return found;
}

// The matches of a query under each of `nodes`, in order.
// Whether a pattern matches under any of `nodes`.
const has = (nodes: Node[], query: string) => within(nodes, query).length > 0;

// `switch k {` or `switch strings.ToLower(mk) {`; a type switch is another node.
const KEY_SWITCH = `
  (expression_switch_statement value: (identifier) @subject) @switch
  (expression_switch_statement
    value: (call_expression
      function: (selector_expression operand: (identifier) @strings (#eq? @strings "strings")
        field: (field_identifier) @lower (#eq? @lower "ToLower"))
      arguments: (argument_list . (identifier) .)) @subject) @switch`;

// The cases of a switch body. Only a case of string literals is a label: another case, such as `case x:`, is read as
// part of the case before it.
function caseBodies(node: Node): Case[] {
  const cases: Case[] = [];
  for (const child of node.namedChildren as Node[]) {
    if (child.type === 'default_case') {
      cases.push({ nodes: child.namedChildren as Node[] });
      continue;
    }
    if (child.type !== 'expression_case') continue;
    const values = (child.childForFieldName('value') as Node).namedChildren as Node[];
    const statements = (child.namedChildren as Node[]).filter(part => part.type !== 'expression_list');
    if (values.every(value => value.type === 'interpreted_string_literal'))
      cases.push({ names: values.map(value => literal(value)), nodes: statements });
    else cases.at(-1)?.nodes.push(child);
  }
  return cases;
}

// The `switch` statements over a key under `nodes`, each with its cases.
function switches(nodes: Node[]): KeySwitch[] {
  const found: KeySwitch[] = [];
  for (const { switch: statement, subject } of within(nodes, KEY_SWITCH)) {
    if (statement.childForFieldName('initializer')) continue;
    const cases = caseBodies(statement);
    if (cases.some(item => item.names)) found.push({ insensitive: subject.type === 'call_expression', cases });
  }
  return found;
}

// The key switch of a function: the one with the most cases.
const keySwitch = (body: Node): KeySwitch | undefined =>
  switches([body]).sort((a, b) => b.cases.length - a.cases.length)[0];

const string: Schema = { type: 'string' },
  boolean: Schema = { type: 'boolean' };
const strings: Schema = { type: 'array', items: string };
const oneOrMore = many(string);
const duration: Schema = {
  type: ['string', 'integer'],
  description: 'A Go duration such as "2m"; a bare number is seconds (deprecated).',
};
const listen: Schema = { type: ['integer', 'string'], description: 'A port, or "host:port".' };
const size: Schema = {
  type: ['integer', 'string'],
  pattern: '^(-?[0-9]+[KMGT])?$',
  description: 'Bytes, or a string ending in K, M, G or T.',
};
const enabled: Schema = {
  type: 'string',
  pattern: '^([Ee][Nn][Aa][Bb][Ll][Ee][Dd]?|[Dd][Ii][Ss][Aa][Bb][Ll][Ee][Dd]?)$',
};
const TYPES: Record<string, string> = {
  int64: 'integer',
  float64: 'number',
  string: 'string',
  bool: 'boolean',
  '[]any': 'array',
  '[]string': 'array',
  'map[string]any': 'object',
};
// Read before the switch, so their case asserts nothing.
const VALUES: Record<string, Schema> = { system: { type: 'string' }, system_account: { type: 'string' } };
// Maps whose keys are the user's own, by the key that holds them.
const MAPS: Record<string, Schema> = {
  server_metadata: string,
  feature_flags: boolean,
  default_js_domain: string,
  resolver_preload: string,
  headers: string,
};

const list = (items: Schema): Schema => ({ type: 'array', items });
const either = (...anyOf: Schema[]): Schema => ({ anyOf });
const map = (values: Schema): Schema => ({ type: 'object', additionalProperties: values });

// What a `default` case does when it refuses unknown keys, such as `err := &unknownConfigFieldErr{` or
// `return &configErr{tk, "unsupported field"}`: the type it makes, a return of `&configErr{…}`, or what it says.
const REFUSES_UNKNOWN = `
  ((type_identifier) @type (#eq? @type "unknownConfigFieldErr"))
  (return_statement (expression_list (unary_expression operator: "&"
    operand: (composite_literal type: (type_identifier) @error (#eq? @error "configErr")))))
  ((interpreted_string_literal) @message (#match? @message "[Uu]nknown field|unsupported field"))`;
// A call of `IsUsedVariable`, which lets a key that names a variable through.
const USED_VARIABLE = `(call_expression
  function: (selector_expression field: (field_identifier) @name (#eq? @name "IsUsedVariable")))`;

// Whether unknown keys are refused, and the patterns that still let some through.
function strictness(found: KeySwitch, fallback: Node[], names: string[]) {
  const closed = has(fallback, REFUSES_UNKNOWN);
  const patterns: Record<string, Schema> = {};
  if (closed) {
    // The parser folds case, and lets an unknown key pass when it is a variable used elsewhere.
    if (found.insensitive) patterns[`^(${names.map(name => anyCase(name, { upperFirst: true })).join('|')})$`] = {};
    if (has(fallback, USED_VARIABLE))
      patterns['^[A-Z_][A-Z0-9_]*$'] = { description: 'A variable, referenced elsewhere as $NAME.' };
  }
  return { closed, patterns };
}

// `v, ok := m["name"]`, or `=`: the statement and the name.
const LOOKUP = `
  ([(short_var_declaration left: (expression_list . (identifier) . (identifier) @ok .)
      right: (expression_list . (index_expression operand: (identifier) index: (interpreted_string_literal) @name) .))
    (assignment_statement left: (expression_list . (identifier) . (identifier) @ok .)
      right: (expression_list . (index_expression operand: (identifier) index: (interpreted_string_literal) @name) .))
   ] @lookup (#eq? @ok "ok"))`;
// A type assertion such as `v.(int64)`: its operand and type.
const ASSERTION = '(type_assertion_expression operand: (_) @operand type: (_) @type) @assertion';
// A name, such as that of a called function, as an identifier or after a dot.
const NAME = '[(identifier) (field_identifier)] @name';

// The value of a looked-up key, from the code between its lookup and the next one: the nodes that start there.
function lookedUpValue(nodes: Node[], from: number, to: number): Schema {
  const inside = (node: Node) => node.startIndex >= from && node.startIndex < to;
  if (within(nodes, NAME).some(({ name }) => inside(name) && name.text === 'parseDuration')) return duration;
  const asserted = within(nodes, ASSERTION)
    .filter(({ assertion, type }) => inside(assertion) && ['int64', 'string', 'bool'].includes(type.text))
    .sort((a, b) => a.type.startIndex - b.type.startIndex)[0];
  return asserted ? { type: TYPES[asserted.type.text] } : {};
}

// Keys that are looked up by name, not switched over: every value is optional and nothing is refused.
function lookups(nodes: Node[]): Schema | undefined {
  const found = within(nodes, LOOKUP).filter(({ name }) => /^\w+$/.test(literal(name)));
  if (!found.length) return;
  const properties = found.map(({ lookup, name }, i) => [
    literal(name),
    lookedUpValue(nodes, lookup.startIndex, found[i + 1]?.lookup.startIndex ?? Number.POSITIVE_INFINITY),
  ]);
  return { type: 'object', properties: Object.fromEntries(properties) };
}

// A call of a function by its name, such as `parseTLS(`, but not `x.parseFoo(`.
const CALL = '(call_expression function: (identifier) @name)';
// A call of a method or of a function of a package: `time.ParseDuration(`.
const QUALIFIED_CALL = `(call_expression
  function: (selector_expression operand: (identifier) @operand field: (field_identifier) @name))`;
// A parser, such as `parseTLS` or `getStorageSize`.
const PARSER = /^(parse|getTLS|getStorage)/;
// `parseURL` and `parseCipher` check a string the case asserts itself.
const CHECKS = ['parseURL', 'parseCipher', 'parseCurvePreferences', 'parseInt'];

// The functions called under `nodes`, by name, in order.
const calls = (nodes: Node[]) => within(nodes, CALL).map(({ name }) => name.text);
// Whether `nodes` call `operand.name(`, or `name(` of any operand.
const callsMethod = (nodes: Node[], name: string, operand?: string) =>
  within(nodes, QUALIFIED_CALL).some(found => found.name.text === name && (!operand || found.operand.text === operand));

// The parsers a case calls that decide what its value may be.
const calledParsers = (nodes: Node[]) => calls(nodes).filter(name => PARSER.test(name) && !CHECKS.includes(name));

// `switch v := v.(type) {`, over a value rather than a key.
const TYPE_SWITCH = '(type_switch_statement value: (identifier) @value (#match? @value "^(v|mv|dmv)$")) @switch';
// A `default` that reports the other types.
const REPORTS = `
  ((identifier) @name (#eq? @name "configErr"))
  ((type_identifier) @name (#eq? @name "configErr"))
  ((field_identifier) @name (#eq? @name "Errorf"))`;

// The JSON types named by the cases of a type switch, in order and without repeats.
function switchedTypes(statement: Node): string[] {
  const goTypes = (statement.namedChildren as Node[])
    .filter(child => child.type === 'type_case')
    .flatMap(child => child.childrenForFieldName('type').map(type => (type as Node).text))
    .filter(type => TYPES[type]);
  return [...new Set(goTypes.map(type => TYPES[type]))];
}

// An assertion such as `v.(string)` or `mv.(map[string]any)` on a value being read.
const ASSERTED = ['v', 'mv', 'dmv', 'pv', 'r', 'iv', 'uv'];
const ASSERTED_TYPES = ['int64', 'string', 'bool', '[]any', 'map[string]any'];
// The types the values under `nodes` are asserted to be, in order.
const assertions = (nodes: Node[]) =>
  within(nodes, ASSERTION)
    .filter(({ operand, type }) => ASSERTED.includes(operand.text) && ASSERTED_TYPES.includes(type.text))
    .map(({ type }) => type.text);
// Whether anything under `nodes` is asserted to be `type`.
const asserts = (nodes: Node[], type: string) => within(nodes, ASSERTION).some(found => found.type.text === type);

// A comparison `x > limit`: the left side and the limit.
const GREATER = '(binary_expression left: (_) @left operator: ">" right: (_) @right)';

// The range a case checks a number against.
function bounds(nodes: Node[]): Schema {
  const range: Schema = {};
  for (const { left, right } of within(nodes, GREATER)) {
    if (right.text === '1<<31-1') range.maximum = 2147483647;
    if (left.text === 'n' && right.text === 'math.MaxUint8') Object.assign(range, { minimum: 1, maximum: 255 });
    if (right.text === '0xFFFF') Object.assign(range, { minimum: 0, maximum: 65535 });
  }
  return range;
}

// The value of a case that calls no parser: its type assertions say what it takes.
function assertedValue(nodes: Node[]): Schema {
  const asserted = [...new Set(assertions(nodes))];
  if (asserted.includes('[]any')) return asserts(nodes, 'string') ? strings : { type: 'array' };
  if (asserted.length !== 1) return {};
  return { type: TYPES[asserted[0]], ...bounds(nodes) };
}

// Parsers whose block has the name of the function.
const BLOCKS = [
  'parseCluster',
  'parseGateway',
  'parseLeafNodes',
  'parseLeafAuthorization',
  'parseAuthorization',
  'parseJetStreamLimits',
  'parseJetStreamLimitsBatch',
  'parseJetStreamTPM',
  'parseWebsocket',
  'parseMQTT',
  'parseSimpleAuth',
  'parseAuthCallout',
  'parseUserPermissions',
  'parseAccountLimits',
  'parseProxies',
  'parseAccount',
  'parseOCSPResponseCache',
  'parseOCSPPeer',
];

// The top-level parser assigns directly to Options fields. Reuse their Go doc comments and flag help text
// where the same field backs a command-line option, avoiding guesses based only on key spelling.
function optionDescriptions(roots: Node[], type = 'Options'): Map<string, string> {
  const descriptions = new Map<string, string>();
  const flags = `(call_expression
    function: (selector_expression field: (field_identifier) @method (#match? @method "Var$"))
    arguments: (argument_list . (unary_expression operator: "&" operand: (selector_expression
      operand: (identifier) @options (#eq? @options "opts") field: (field_identifier) @field))
      . (_) . (_) . (interpreted_string_literal) @help))`;
  for (const root of roots) {
    if (type === 'Options')
      for (const { field, help } of matches(root, flags)) descriptions.set(field.text, literal(help));
    const options = types(root).get(type)?.childForFieldName('type');
    if (options?.type !== 'struct_type') continue;
    for (const field of fields(options)) {
      const inline = field.node.nextSibling;
      const text =
        field.doc ||
        (inline?.type === 'comment' && inline.startPosition.row === field.node.endPosition.row
          ? inline.text.replace(/^\/\/\s*/, '')
          : '');
      if (text) for (const name of field.names) descriptions.set(name, text);
    }
  }
  return descriptions;
}

const OPTION_ASSIGNMENT = `(assignment_statement left: (expression_list (selector_expression
  operand: (_) @receiver field: (field_identifier) @field)))`;

// The parser and the exact receiver of the documented Go struct fields it assigns.
const FIELD_RECEIVERS: Record<string, [string, string]> = {
  processConfigFileLine: ['Options', 'o'],
  parseMQTT: ['MQTTOpts', 'o.MQTT'],
  parseRemoteLeafNodes: ['RemoteLeafOpts', 'remote'],
  parseGateway: ['GatewayOpts', 'o.Gateway'],
  parseLeafNodes: ['LeafNodeOpts', 'opts.LeafNode'],
  parseTLS: ['TLSConfigOpts', 'tc'],
};

type Documentation = Record<string, Map<string, string>>;

// Read exact property rows only from a named documentation section, bounded by the next heading.
function tableDescriptions(text: string, headings: string[]): Map<string, string> {
  const result = new Map<string, string>();
  let selected = false;
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^#+\s+(.+)$/);
    if (heading) selected = headings.includes(heading[1].replaceAll('`', '').trim());
    if (!selected) continue;
    const row = line.match(/^\s*\|\s*(?:\[)?`([\w-]+)`(?:\]\([^)]*\))?\s*\|([^|]+)\|/);
    if (row) result.set(row[1], row[2].trim().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
  }
  return result;
}

// The introductory paragraph of a guide section describes the named configuration block itself.
function introduction(text: string, heading: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex(line => line.replace(/^#+\s+/, '').trim() === heading);
  if (at < 0) return;
  const start = lines.slice(at + 1).findIndex(line => line.trim());
  if (start < 0) return;
  const paragraph: string[] = [];
  for (const line of lines.slice(at + 1 + start)) {
    if (!line.trim() || /^(#|\||```|{%)/.test(line)) break;
    paragraph.push(line.trim());
  }
  return paragraph.join(' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') || undefined;
}

const DOCS = 'nats-io/nats.docs';
const DOC_TABLES: Record<string, [string, string[]]> = {
  processConfigFileLine: [
    'README.md',
    [
      'Connectivity',
      'Clustering',
      'Subject Mappings',
      'Connection Timeouts',
      'Limits',
      'Centralized Authentication and Authorization',
      'Decentralized Authentication and Authorization',
      'Runtime Configuration',
      'Cluster Configuration, Monitoring and Tracing',
    ],
  ],
  parseAccounts: ['securing_nats/accounts.md', ['Accounts']],
  parseGateway: ['gateways/gateway.md', ['Gateway Configuration Block', 'Gateway Configuration']],
  parseLeafNodes: ['leafnodes/leafnode_conf.md', ['leafnodes Configuration Block']],
  parseRemoteLeafNodes: ['leafnodes/leafnode_conf.md', ['LeafNode remotes Entry Block']],
  parseLeafAuthorization: ['leafnodes/leafnode_conf.md', ['Authorization Block']],
  parseGateways: ['gateways/gateway.md', ['Gateway Entry']],
  parseExportStreamOrService: ['securing_nats/accounts.md', ['Export Configuration Map']],
  parseImportStreamOrService: ['securing_nats/accounts.md', ['Import Configuration Map']],
  parseUserPermissions: ['securing_nats/authorization.md', ['Permissions Configuration Map']],
  parseJetStream: ['README.md', ['JetStream Server settings']],
  parseJetStreamForAccount: ['README.md', ['JetStream Account Settings']],
  parseJetStreamLimits: ['README.md', ['JetStream Server Limits']],
  parseAccountMsgTrace: ['README.md', ['Tracing open telemetry style']],
};

function server(roots: Node[], documented: Documentation): Schema {
  const all = functions(roots);
  const descriptions = new Map(
    Object.entries(FIELD_RECEIVERS).map(([parser, [type]]) => [parser, optionDescriptions(roots, type)]),
  );
  const definitions: Record<string, Schema> = {};

  const body = (name: string): Node => {
    const found = all.get(name);
    if (!found) throw new Error(`No func ${name}`);
    return found;
  };

  // The object a key switch reads. Unknown keys are refused only where its `default` refuses them.
  function object(found: KeySwitch, parser?: string): Schema {
    const receiver = parser && FIELD_RECEIVERS[parser]?.[1];
    const fields = parser ? descriptions.get(parser) : undefined;
    const docs = parser ? documented[parser] : undefined;
    const properties: Record<string, Schema> = {};
    const names: string[] = [];
    let fallback: Node[] = [];
    for (const item of found.cases) {
      if (!item.names) {
        fallback = item.nodes;
        continue;
      }
      const [first, ...others] = item.names;
      const inferred = properties[first] || infer(item, first);
      const assigned = receiver
        ? [
            ...new Set(
              within(item.nodes, OPTION_ASSIGNMENT)
                .filter(match => match.receiver.text === receiver || match.receiver.text.startsWith(`${receiver}.`))
                .map(match => `${match.receiver.text}.${match.field.text}`.slice(receiver.length + 1).split('.')[0]),
            ),
          ]
        : [];
      const field =
        assigned.find(name => name.toLowerCase() === first.replaceAll('_', '').toLowerCase()) ??
        (assigned.length === 1 ? assigned[0] : undefined);
      const description =
        (field && fields?.get(field)) || (docs && item.names.map(name => docs.get(name)).find(Boolean));
      const value = description && !inferred.description ? { ...inferred, description } : inferred;
      for (const name of item.names) {
        properties[name] = value;
        names.push(name);
      }
      for (const name of others) properties[name] = { ...value, description: `Same as "${first}".` };
    }
    const { closed, patterns } = strictness(found, fallback, names);
    return {
      type: 'object',
      properties,
      ...(Object.keys(patterns).length && { patternProperties: patterns }),
      ...(closed && { additionalProperties: false }),
    };
  }

  // A reference to the definition of a block parser, read on first use.
  const block = (name: string): Schema => {
    if (!(name in definitions)) {
      // Taken before reading, so that a parser that reaches itself does not recurse.
      definitions[name] = {};
      const found = keySwitch(body(name));
      if (!found) throw new Error(`No key switch in ${name}`);
      Object.assign(definitions[name], object(found, name));
    }
    return { $ref: `#/definitions/${name}` };
  };

  const writeDeadlinePolicy = (): Schema => {
    const values = matches(
      body('parseWriteDeadlinePolicy'),
      '(expression_case value: (expression_list . (interpreted_string_literal) @value .))',
    )
      .map(({ value }) => literal(value))
      .filter(value => /^\w+$/.test(value));
    return choice(values);
  };

  const accountMappings = (): Schema => {
    const destination = block('parseAccountMapDest');
    return map(either(string, destination, list(destination)));
  };

  // What each block parser accepts.
  const PARSERS: Record<string, () => Schema> = {
    ...Object.fromEntries(BLOCKS.map(name => [name, () => block(name)])),
    getTLSConfig: () => block('parseTLS'),
    parseTLS: () => block('parseTLS'),
    parseUsers: () => list(block('parseUsers')),
    parseLeafUsers: () => list(block('parseLeafUsers')),
    parseRemoteLeafNodes: () => list(block('parseRemoteLeafNodes')),
    parseGateways: () => list(block('parseGateways')),
    parseProxiesTrusted: () => list(block('parseProxiesTrusted')),
    parseAccountExports: () => list(block('parseExportStreamOrService')),
    parseAccountImports: () => list(block('parseImportStreamOrService')),
    parseURLs: () => strings,
    parsePermSubjects: () => oneOrMore,
    parseStringArray: () => oneOrMore,
    parseAllowedConnectionTypes: () => oneOrMore,
    parseVariablePermissions: () => either(string, strings, block('parseSubjectPermission')),
    parseAllowResponses: () => either(boolean, block('parseAllowResponses')),
    parseAccounts: () => either(strings, map(block('parseAccounts'))),
    parseAccountMappings: accountMappings,
    parseAccountMsgTrace: () => either(string, block('parseAccountMsgTrace')),
    parseServiceLatency: () => either(string, block('latency')),
    parseTLSVersion: () => string,
    parseCompression: () => either(string, boolean, block('parseCompression')),
    parseJetStreamForAccount: () => either(boolean, enabled, block('parseJetStreamForAccount')),
    parseJetStream: () => either(boolean, enabled, block('parseJetStream')),
    parseDuration: () => duration,
    parseListen: () => listen,
    getStorageSize: () => size,
    parseWriteDeadlinePolicy: writeDeadlinePolicy,
  };

  // The value of a case with a type switch. `nested` is the key switch inside it, if any.
  function typeSwitched(statement: Node, called: string[], nested: KeySwitch | undefined): Schema {
    // A type switch is exhaustive only when its `default` reports the other types.
    const fallback = matches(statement, '(default_case) @fallback')[0]?.fallback;
    if (!fallback || !matches(statement, REPORTS).some(({ name }) => name.startIndex > fallback.startIndex)) return {};

    const branch = (type: string): Schema => {
      if (type === 'array') {
        const ofStrings =
          asserts([statement], 'string') ||
          calls([statement]).includes('parseURLs') ||
          has([statement], '(slice_type element: (type_identifier) @element (#eq? @element "string"))');
        return ofStrings ? strings : { type };
      }
      if (type !== 'object') return { type };
      if (nested) return object(nested);
      const parser = called.find(name => /^parseOCSP/.test(name));
      return parser ? PARSERS[parser]() : lookups([statement]) || { type };
    };

    const union = switchedTypes(statement).map(branch);
    return union.length > 1 ? either(...union) : union[0] || {};
  }

  // The schema of the value one case of a key switch reads.
  function infer(item: Case, key: string): Schema {
    const { nodes } = item;
    const called = calledParsers(nodes);
    const unknown = called.find(name => !PARSERS[name]);
    if (unknown) throw new Error(`Unknown parser ${unknown} of "${key}"`);
    if (MAPS[key]) return map(MAPS[key]);
    // Only a switch inside a loop reads keys; the others read values.
    const loops = has(nodes, '(range_clause) @range');
    const nested = loops ? switches(nodes).find(found => found.cases.length > 1) : undefined;
    if (VALUES[key]) return VALUES[key];
    if (calls(nodes).includes('processDest') || callsMethod(nodes, 'processDest')) return string;
    const types = within(nodes, TYPE_SWITCH)[0];
    if (types) return typeSwitched(types.switch, called, nested);
    if (nested) {
      const isList = asserts(nodes, '[]any');
      return isList ? list(object(nested)) : object(nested);
    }
    if (called.includes('parseURLs') && called.includes('parseURL')) return oneOrMore;
    if (called.length) return PARSERS[called[0]]();
    if (callsMethod(nodes, 'ParseDuration', 'time'))
      return { type: 'string', description: 'A Go duration such as "2m".' };
    if (within(nodes, NAME).some(({ name }) => name.text === 'setJetStreamEkCipher')) return string;
    return assertedValue(nodes);
  }

  // Latency is read by lookups, and its subject is required.
  definitions.latency = { ...lookups([body('parseServiceLatency')]), required: ['subject'] };
  const root = object(keySwitch(body('processConfigFileLine')) as KeySwitch, 'processConfigFileLine');
  return document({
    title: 'nats-server.conf',
    description: 'The nats-server configuration as a JSON object, blocks as objects, variables resolved.',
    ...root,
    definitions,
  });
}

export async function convert(sources: string[], docs: Record<string, string> = {}): Promise<Schema> {
  const documented = Object.fromEntries(
    Object.entries(DOC_TABLES).map(([parser, [file, headings]]) => [
      parser,
      tableDescriptions(docs[file] || '', headings),
    ]),
  );
  for (const [parser, key, heading] of [
    ['processConfigFileLine', 'jetstream', 'JetStream Server settings'],
    ['parseAccounts', 'jetstream', 'JetStream Account Settings'],
    ['parseAccounts', 'msg_trace', 'Tracing open telemetry style'],
  ]) {
    const description = introduction(docs['README.md'] || '', heading);
    if (description) documented[parser].set(key, description);
  }
  return server(await Promise.all(sources.map(source => parse('go', source))), documented);
}

const generator = defineGenerator({
  app: 'nats',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning, pages: 1 }),
  // A later file declares a name over an earlier one.
  sources: {
    options: 'server/opts.go',
    peer: 'server/ocsp_peer.go',
    responses: 'server/ocsp_responsecache.go',
    license: 'LICENSE',
  },
  async convert({ options, peer, responses, license }, { release, download, github }) {
    // Use the documentation revision published by the server release date, including during rebuilds.
    const date =
      release.published ||
      (await github<{ published_at: string }>(`${REPOSITORY}/releases/tags/${release.version}`).then(
        result => Date.parse(result.published_at),
        error => {
          if (error instanceof Error && error.message.startsWith('404 ')) return 0;
          throw error;
        },
      ));
    const commits = date
      ? await github<{ sha: string }[]>(
          `${DOCS}/commits?per_page=1&until=${encodeURIComponent(new Date(date).toISOString())}`,
        )
      : [];
    const files = [...new Set(Object.values(DOC_TABLES).map(([file]) => file))];
    const docs: Record<string, string> = {};
    if (commits.length)
      await Promise.all(
        files.map(async file => {
          try {
            docs[file] = await download(
              `https://raw.githubusercontent.com/${DOCS}/${commits[0].sha}/running-a-nats-service/configuration/${file}`,
            );
          } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('404 ')) throw error;
          }
        }),
      );
    return {
      schemas: { server: undocumented(await convert([options, peer, responses], docs)) },
      // The licence names the repository and release it belongs to.
      license: `${REPOSITORY} ${release.version}\n\n${license}`,
    };
  },
  expect: { server: { keys: 90, has: ['port', 'jetstream', 'accounts', 'authorization', 'tls'] } },
  source: 'options',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
