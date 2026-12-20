// `<name>.format.json`: how a config file maps to the JSON view its schema describes (format.schema.json). SchemaStore's
// validator refuses keywords it does not know, so what a writer needs beyond the schema goes in this file beside it.
import fs from 'node:fs';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { RAW } from './catalog.ts';
import type { Schema } from './emit.ts';
import { isObject } from './minimize.ts';
import { schemastore } from './verify.ts';

const SCHEMA = path.join(import.meta.dirname, '../format.schema.json');
let compiled: ValidateFunction | undefined;
const check = () => {
  compiled ||= new Ajv({ strict: true, allErrors: true }).compile(JSON.parse(fs.readFileSync(SCHEMA, 'utf8')));
  return compiled;
};

interface Keys {
  names: Set<string>;
  patterns: RegExp[];
}

// The keys a schema names at its top level, wherever `strict` may have moved them, and its key patterns.
function keysOf(schema: Schema, out: Keys = { names: new Set(), patterns: [] }): Keys {
  if (!schema || typeof schema !== 'object') return out;
  for (const name of Object.keys(schema.properties || {})) out.names.add(name);
  for (const pattern of Object.keys(schema.patternProperties || {})) out.patterns.push(new RegExp(pattern, 'u'));
  for (const key of ['allOf', 'anyOf', 'oneOf']) for (const part of schema[key] || []) keysOf(part, out);
  for (const key of ['if', 'then', 'else']) keysOf(schema[key], out);
  return out;
}

// The schema of a section: the object a top-level property holds, or an array of it, with references followed.
function sectionOf(schema: Schema, section: string): Schema | undefined {
  let node: Schema | undefined = schema?.properties?.[section];
  for (let i = 0; i < 5 && node; i++) {
    if (node.$ref) node = schema.definitions?.[node.$ref.slice('#/definitions/'.length)];
    else if (node.properties) return node;
    else node = node.anyOf?.find((part: Schema) => part.properties || part.$ref) || node.items;
  }
}
// Whether `schema` has `key` at its top level, or, where the key names the sections it stands in (`scope`) and the
// schema has them, in each of them: an ini file's keys are under their sections.
function known(schema: Schema, key: string, scope: string[] = []): boolean {
  const { names, patterns } = keysOf(schema);
  const has = ({ names, patterns }: Keys) => names.has(key) || patterns.some(re => re.test(key));
  if (has({ names, patterns })) return true;
  const sections = scope.map(section => sectionOf(schema, section));
  return sections.length > 0 && sections.every(section => section && has(keysOf(section)));
}

// Throws unless `format` follows format.schema.json and names only keys `schema` has.
function verifyFormat(format: Schema, schema: Schema, name = 'format') {
  const valid = check();
  if (!valid(format)) throw new Error(`${name}: ${JSON.stringify(valid.errors)}`);
  if (format.records) {
    if (schema.type !== 'array') throw new Error(`${name}: ordered records require an array schema`);
    const variants: Schema[] = schema.items.anyOf ?? [schema.items];
    const explicit = new Map<string, Schema>();
    for (const variant of variants) {
      const kind = variant.properties?.type;
      for (const type of kind?.enum ?? kind?.anyOf?.[0]?.enum ?? []) {
        if (explicit.has(type)) throw new Error(`${name}: ambiguous record type ${type}`);
        explicit.set(type, variant);
      }
    }
    const types = new Set<string>();
    for (const layout of format.records.layouts) {
      const fields: { name: string; optional?: boolean }[] = layout.fields;
      const fieldNames = new Set(fields.map(field => field.name));
      if (fieldNames.size !== fields.length || fields[0]?.name !== 'type')
        throw new Error(`${name}: record fields must be distinct and start with type`);
      for (const type of layout.types) {
        const variant = explicit.get(type);
        if (!variant || types.has(type)) throw new Error(`${name}: unknown or repeated record type ${type}`);
        types.add(type);
        const required = new Set<string>(variant.required || []);
        const forbidden = new Set<string>();
        // Requirements depending only on the discriminator are unconditional within this layout.
        for (const rule of variant.allOf || []) {
          const properties = rule.if?.properties;
          if (!properties?.type || Object.keys(properties).length !== 1) continue;
          const kind = properties.type;
          if (kind.const !== type && !kind.enum?.includes(type)) continue;
          for (const field of rule.then?.required || []) required.add(field);
          for (const [field, value] of Object.entries(rule.then?.properties || {}))
            if (value === false) forbidden.add(field);
        }
        for (const field of fields) {
          if (!Object.hasOwn(variant.properties, field.name) || forbidden.has(field.name))
            throw new Error(`${name}: unknown or forbidden record field ${type}.${field.name}`);
          if (!field.optional) required.delete(field.name);
        }
        if (required.size)
          throw new Error(`${name}: missing required record fields ${type}: ${[...required].join(', ')}`);
      }
    }
    const missing = [...explicit.keys()].filter(type => !types.has(type));
    if (missing.length) throw new Error(`${name}: missing record layouts: ${missing.join(', ')}`);
  }
  const unknown = Object.entries<{ scope?: string[] }>(format.keys)
    .filter(([key, { scope }]) => !known(schema, key, scope))
    .map(([key]) => key);
  if (unknown.length) throw new Error(`${name}: keys the schema does not have: ${unknown.join(', ')}`);
}

// A JSON view and the exact native text a writer should produce (including the final newline).
export interface FormatExample {
  input: Record<string, unknown>;
  output: string;
}

// Like the release index, keep each generated example on one line for readable diffs.
export const serializeExamples = (examples: FormatExample[]) =>
  `{"examples":[\n${examples.map(example => JSON.stringify(example)).join(',\n')}\n]}\n`;

// Check the examples against the published schema and the format's actual directive names and sections.
export function verifyExamples(document: unknown, format: Schema, schema: Schema, name: string): void {
  if (!isObject(document) || !Array.isArray(document.examples) || !document.examples.length)
    throw new Error(`${name}: expected a nonempty examples array`);
  const ajv = schemastore(String(schema.$schema).replace(/#$/, ''));
  const validate = ajv.compile(schema);
  const has = (key: string) => Object.hasOwn(format.keys, key);
  try {
    for (const [index, example] of document.examples.entries()) {
      const at = `${name} example ${index + 1}`;
      if (
        !isObject(example) ||
        !isObject(example.input) ||
        !Object.keys(example.input).length ||
        typeof example.output !== 'string' ||
        !example.output.trim() ||
        !example.output.endsWith('\n')
      )
        throw new Error(`${at}: expected an input object and native output string ending in a newline`);
      if (!validate(example.input)) throw new Error(`${at}: ${ajv.errorsText(validate.errors)}`);
      const lines = example.output.split('\n');
      const ini = ['systemd', 'quadlet'].includes(format.syntax);
      for (const [key, value] of Object.entries(example.input)) {
        if (has(key) && known(schema, key)) {
          if (format.syntax === 'openssh' && !lines.some(line => line.startsWith(`${key} `)))
            throw new Error(`${at}: missing output directive ${key}`);
          continue;
        }
        const section = sectionOf(schema, key);
        if (!section || !isObject(value) || !Object.keys(value).length)
          throw new Error(`${at}: no format rule for ${key}`);
        for (const directive of Object.keys(value)) {
          if (!has(directive) || !format.keys[directive].scope?.includes(key) || !known(section, directive))
            throw new Error(`${at}: no format rule for ${key}.${directive}`);
        }
        if (ini) {
          if (!lines.includes(`[${key}]`)) throw new Error(`${at}: missing output section [${key}]`);
          for (const directive of Object.keys(value))
            if (!lines.some(line => line.startsWith(`${directive}=`)))
              throw new Error(`${at}: missing output directive ${key}.${directive}`);
        }
      }
    }
  } finally {
    ajv.removeSchema(schema);
  }
}

// What a generator gives for a format file: the release the rules were read from, and the keys.
export interface Format {
  syntax: string;
  upstream: { url: string; version: string };
  keys: Schema;
  defaults?: Schema;
  records?: Schema;
  examples?: (schema: Schema) => FormatExample[];
}

// A format document, its keys sorted as the schema sorts them.
const formatDocument = ({ syntax, upstream, keys, defaults, records }: Format) => ({
  $schema: `${RAW}main/format.schema.json`,
  syntax,
  upstream,
  ...(defaults && { defaults }),
  ...(records && { records }),
  keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
});

export { formatDocument, keysOf, verifyFormat };
