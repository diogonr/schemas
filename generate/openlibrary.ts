import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { download } from '../lib/upstream.ts';

const types = ['series', 'redirect', 'link'] as const;
type Kind = (typeof types)[number];
const url = (kind: Kind) => `https://openlibrary.org/type/${kind}.json`;

interface Property {
  name: string;
  expected_type: { key: string };
  unique: boolean;
  description?: string;
}

function read(kind: Kind, source: string) {
  const definition = JSON.parse(source);
  if (
    definition.key !== `/type/${kind}` ||
    !Number.isSafeInteger(definition.revision) ||
    definition.revision < 1 ||
    !Array.isArray(definition.properties)
  )
    throw new Error(`Invalid Open Library ${kind} definition`);
  return definition as { revision: number; properties: Property[] };
}

const string = { type: 'string' };
const reference = (key: Schema) => ({ type: 'object', required: ['key'], properties: { key } });
const typed = (type: string) => ({
  type: 'object',
  required: ['type', 'value'],
  properties: { type: { const: type }, value: string },
});

function fields(properties: Property[], shapes: Record<string, Schema>) {
  const result: Record<string, Schema> = {};
  for (const { name, expected_type, unique, description } of properties) {
    const shape = shapes[expected_type.key];
    if (!name || Object.hasOwn(result, name) || !shape || typeof unique !== 'boolean')
      throw new Error(`Unsupported Open Library property ${name} (${expected_type.key})`);
    result[name] = {
      ...(unique ? shape : { type: 'array', items: shape }),
      ...(description && { description }),
    };
  }
  return result;
}

function record(kind: 'series' | 'redirect', properties: Record<string, Schema>): Schema {
  const date = typed('/type/datetime');
  return {
    type: 'object',
    required: ['key', 'type', ...(kind === 'redirect' ? ['location'] : [])],
    properties: {
      key: kind === 'series' ? { type: 'string', pattern: '^/series/OL[0-9]+L$' } : string,
      type: reference({ const: `/type/${kind}` }),
      revision: { type: 'integer', minimum: 1 },
      latest_revision: { type: 'integer', minimum: 1 },
      created: date,
      last_modified: date,
      ...properties,
    },
  };
}

export function records(files: Record<Kind, string>, version: string) {
  const definitions = types.map(kind => read(kind, files[kind]));
  const [series, redirect, link] = definitions;
  if (definitions.map(definition => definition.revision).join('.') !== version)
    throw new Error('Open Library definitions do not match the requested revisions');
  const shapes: Record<string, Schema> = {
    '/type/string': string,
    '/type/text': { anyOf: [string, typed('/type/text')] },
    '/type/language': reference(string),
    '/type/work': reference(string),
    '/type/link': { type: 'object', properties: fields(link.properties, { '/type/string': string }) },
  };
  return {
    schemas: {
      // The record store accepts extra fields. Current series use name alongside the declared title field.
      series: record('series', { name: string, ...fields(series.properties, shapes) }),
      redirect: record('redirect', fields(redirect.properties, shapes)),
    },
  };
}

const generator = defineGenerator({
  app: 'openlibrary',
  async versions() {
    const revisions = await Promise.all(types.map(async kind => read(kind, await download(url(kind))).revision));
    return [{ version: revisions.join('.'), prerelease: false }];
  },
  sources({ release }) {
    const revisions = release.version.split('.');
    if (!/^\d+\.\d+\.\d+$/.test(release.version)) throw new Error('Expected series.redirect.link revisions');
    return {
      series: `${url('series')}?v=${revisions[0]}`,
      redirect: `${url('redirect')}?v=${revisions[1]}`,
      link: `${url('link')}?v=${revisions[2]}`,
    };
  },
  source: () => 'https://openlibrary.org/developers/dumps',
  convert: (files, { release }) => records(files, release.version),
  expect: {
    series: { has: ['name', 'title', 'subjects', 'description', 'works', 'links'] },
    redirect: { has: ['location'] },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
