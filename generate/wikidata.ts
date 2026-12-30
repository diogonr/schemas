// Wikimedia documents the wire format in two extensions. Wikidata itself lists the enabled datatypes and the
// datavalue type each uses, including those added by other extensions.
import { createHash } from 'node:crypto';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { git } from '../lib/repo.ts';
import { document } from '../lib/shape.ts';
import { bytes, download } from '../lib/upstream.ts';

const core = 'https://raw.githubusercontent.com/wikimedia/mediawiki-extensions-Wikibase/master/docs/topics/json.md';
const lexemes =
  'https://raw.githubusercontent.com/wikimedia/mediawiki-extensions-WikibaseLexeme/master/docs/topics/json.md';
const listing = 'https://www.wikidata.org/wiki/Special:ListDatatypes?uselang=en';
const headers = { 'User-Agent': 'diogonr-schemas/1.0 (https://github.com/diogonr/schemas)' };

const string = { type: 'string' };
const integer = { type: 'integer' };
const number = { type: 'number' };
const array = (items: Schema) => ({ type: 'array', items });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
});
const map = (additionalProperties: Schema, pattern?: string) => ({
  type: 'object',
  additionalProperties,
  ...(pattern && { propertyNames: { pattern } }),
});
const ref = (name: string) => ({ $ref: `#/definitions/${name}` });
const constant = (value: string) => ({ type: 'string', const: value });
// biome-ignore lint/suspicious/noThenProperty: draft-07 uses "then" for the consequent of "if".
const when = (condition: Schema, consequence: Schema) => ({ if: condition, then: consequence });
const pattern = (pattern: string) => ({ type: 'string', pattern });
const item = '^Q[1-9][0-9]*$';
const property = '^P[1-9][0-9]*$';
const lexeme = '^L[1-9][0-9]*$';
const form = '^L[1-9][0-9]*-F[1-9][0-9]*$';
const sense = '^L[1-9][0-9]*-S[1-9][0-9]*$';

// A definition term names the datatype. The following description names the value type, not its localized label.
export function datatypes(html: string): Map<string, string> {
  const types = new Map<string, string>();
  for (const [, name, body] of html.matchAll(/<dt id="([\w-]+)">([\s\S]*?)(?=<dt |<\/dl>)/g)) {
    const value = body.match(/<code>([\w-]+)<\/code>/)?.[1];
    if (!value || types.has(name)) throw new Error(`wikidata: ambiguous datatype ${name}`);
    types.set(name, value);
  }
  return types;
}

function dataValue(types: Map<string, string>): Schema {
  const id = (kind: string, prefix: string) =>
    object({ 'entity-type': constant(kind), id: pattern(prefix), 'numeric-id': integer }, ['entity-type', 'id']);
  const decimal = pattern('^[+-][0-9]+(\\.[0-9]+)?$');
  const bound = { anyOf: [decimal, { type: 'null' }] };
  const coordinate = { anyOf: [number, pattern('^[+-]?[0-9]+(\\.[0-9]+)?$')] };
  const values: Record<string, Schema> = {
    string,
    monolingualtext: object({ language: string, text: string }),
    'wikibase-entityid': {
      anyOf: [
        id('item', item),
        id('property', property),
        id('lexeme', lexeme),
        id('form', form),
        id('sense', sense),
        id('entity-schema', '^E[1-9][0-9]*$'),
      ],
    },
    globecoordinate: object(
      {
        latitude: coordinate,
        longitude: coordinate,
        precision: coordinate,
        globe: string,
        altitude: { type: ['number', 'null'] },
      },
      ['latitude', 'longitude', 'precision', 'globe'],
    ),
    quantity: {
      ...object({ amount: decimal, unit: string, upperBound: bound, lowerBound: bound }, ['amount', 'unit']),
      dependencies: { upperBound: ['lowerBound'], lowerBound: ['upperBound'] },
    },
    time: object(
      {
        time: pattern('^[+-][0-9]{4,}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'),
        timezone: integer,
        before: integer,
        after: integer,
        precision: { type: 'integer', minimum: 0, maximum: 14 },
        calendarmodel: string,
      },
      ['time', 'timezone', 'precision', 'calendarmodel'],
    ),
  };
  const kinds = [...new Set(types.values())];
  return {
    anyOf: kinds.map(type => {
      if (!Object.hasOwn(values, type)) throw new Error(`wikidata: unknown value type ${type}`);
      return object({ type: constant(type), value: values[type] });
    }),
  };
}

function statements(types: Map<string, string>) {
  const kinds = [...new Set(types.values())];
  const snak = object(
    {
      snaktype: { type: 'string', enum: ['value', 'somevalue', 'novalue'] },
      property: pattern(property),
      hash: string,
      datatype: { type: 'string', enum: [...types.keys()] },
      datavalue: ref('dataValue'),
    },
    ['snaktype', 'property'],
  );
  const snaks = map(array(ref('snak')), property);
  const order = array(pattern(property));
  const reference = object({ hash: string, snaks, 'snaks-order': order }, ['snaks']);
  return {
    snak: {
      ...snak,
      ...when({ properties: { snaktype: constant('value') } }, { required: ['datavalue'] }),
      else: { not: { required: ['datavalue'] } },
      allOf: kinds.map(type =>
        when(
          {
            required: ['datatype', 'datavalue'],
            properties: { datatype: { enum: [...types].filter(([, value]) => value === type).map(([name]) => name) } },
          },
          // The publisher opens enums to future values. Exclude only the known incompatible value types.
          {
            properties: { datavalue: { properties: { type: { not: { enum: kinds.filter(kind => kind !== type) } } } } },
          },
        ),
      ),
    },
    statement: object(
      {
        id: string,
        type: constant('statement'),
        rank: { type: 'string', enum: ['normal', 'preferred', 'deprecated'] },
        mainsnak: ref('snak'),
        qualifiers: snaks,
        'qualifiers-order': order,
        references: array(reference),
      },
      ['id', 'type', 'rank', 'mainsnak'],
    ),
    claims: map(array(ref('statement')), property),
  };
}

// Read the field names in the canonical examples. An upstream change in shape needs a review before publishing.
function examples(source: string): Schema[] {
  return [...source.matchAll(/^```json\n([\s\S]*?)^```/gm)].map(([, json]) => JSON.parse(json));
}

export function convert(wikibase: string, lexical: string, html: string) {
  const types = datatypes(html);
  if (types.size < 18) throw new Error(`wikidata: only ${types.size} datatypes`);
  const coreExamples = examples(wikibase);
  const lexicalExamples = examples(lexical);
  const term = object({ language: string, value: string });
  const terms = map(ref('term'));
  const claims = ref('claims');
  const fingerprint = { labels: terms, descriptions: terms, aliases: map(array(ref('term'))) };
  const metadata = {
    title: string,
    pageid: integer,
    ns: integer,
    lastrevid: integer,
    modified: { type: 'string', format: 'date-time' },
  };
  const sitelink = object({ site: string, title: string, badges: array(pattern(item)), url: string }, [
    'site',
    'title',
    'badges',
  ]);
  const definitions = {
    term,
    dataValue: dataValue(types),
    ...statements(types),
    form: object({ id: pattern(form), claims, representations: terms, grammaticalFeatures: array(pattern(item)) }),
    sense: object({ id: pattern(sense), claims, glosses: terms }),
  };
  const variants = {
    item: { id: pattern(item), ...fingerprint, sitelinks: map(sitelink) },
    property: { id: pattern(property), ...fingerprint, datatype: { type: 'string', enum: [...types.keys()] } },
    lexeme: {
      id: pattern(lexeme),
      lemmas: terms,
      language: pattern(item),
      lexicalCategory: pattern(item),
      forms: array(ref('form')),
      senses: array(ref('sense')),
    },
  };
  const { id: _lexemeId, ...lexicalFields } = variants.lexeme;
  const entity = {
    ...object(
      {
        id: { ...string, description: 'The canonical entity identifier.' },
        type: { type: 'string', enum: Object.keys(variants) },
        claims: { ...claims, description: 'Statements grouped by property identifier.' },
        ...metadata,
        ...fingerprint,
        sitelinks: variants.item.sitelinks,
        datatype: variants.property.datatype,
        ...lexicalFields,
      },
      // A client may select individual components through wbgetentities.
      ['type', 'id'],
    ),
    // Keep the relationship between the kind and its ID even when the publisher opens the type enum.
    allOf: Object.entries(variants).map(([type, { id }]) =>
      when({ properties: { type: constant(type) } }, { properties: { id } }),
    ),
  };
  for (const type of ['item', 'property']) {
    const example = coreExamples.find(e => e.type === type);
    if (!example || Object.keys(example).some(key => !Object.hasOwn(entity.properties, key)))
      throw new Error(`wikidata: missing or changed ${type} example`);
  }
  for (const field of ['lemmas', 'lexicalCategory', 'forms', 'senses'])
    if (!lexicalExamples.some(e => field in e)) throw new Error(`wikidata: missing ${field} example`);
  return {
    schemas: {
      entity: document({ title: 'Wikidata entity', ...entity, definitions }),
      entities: document({
        title: 'Wikidata entity response',
        ...object({ entities: map(entity) }),
        definitions,
      }),
    },
    named: ['entity', 'entities'],
    details: { datatypes: Object.fromEntries(types) },
  };
}

async function sources() {
  const [wikibase, lexical, html] = await Promise.all([
    download(core),
    download(lexemes),
    bytes(listing, { headers }).then(body => body.toString()),
  ]);
  const digest = createHash('sha256')
    .update(JSON.stringify([wikibase, lexical, [...datatypes(html)]]))
    .digest('hex')
    .slice(0, 12);
  return { wikibase, lexical, html, digest };
}

const generator = defineGenerator({
  app: 'wikidata',
  // The datatype listing is live. Reuse a release while its contents and both specifications are unchanged.
  async versions() {
    const { digest } = await sources();
    const previous = git(['tag', '--list', 'wikidata/*', '--sort=-refname']).split('\n')[0];
    const version = previous.endsWith(`-${digest}`)
      ? previous.slice('wikidata/'.length)
      : `${new Date().toISOString().slice(0, 19).replaceAll(':', '')}-${digest}`;
    return [{ version, prerelease: false }];
  },
  sources: {},
  source: () => listing,
  async convert(_, { release }) {
    const { wikibase, lexical, html, digest } = await sources();
    if (!release.version.endsWith(`-${digest}`)) throw new Error('wikidata: upstream changed since this snapshot');
    return convert(wikibase, lexical, html);
  },
  expect: {
    entity: { has: ['claims', 'labels', 'sitelinks', 'datatype', 'lemmas', 'forms', 'senses'] },
    entities: { has: ['entities'] },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
