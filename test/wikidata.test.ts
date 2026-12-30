import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import generator, { datatypes } from '../generate/wikidata.ts';
import { generate } from '../lib/generator.ts';
import { schemastore } from '../lib/verify.ts';

// A small snapshot with the same structure as the canonical Markdown examples and Special:ListDatatypes.
const example = (value: object) => ['```json', JSON.stringify(value), '```', ''].join('\n');
const core =
  example({ id: 'Q42', type: 'item', claims: {} }) +
  example({ id: 'P31', type: 'property', datatype: 'wikibase-item' });
const lexical =
  example({ lemmas: {} }) + example({ lexicalCategory: 'Q1' }) + example({ forms: [] }) + example({ senses: [] });
const types = {
  commonsMedia: 'string',
  'geo-shape': 'string',
  'tabular-data': 'string',
  url: 'string',
  'external-id': 'string',
  'wikibase-item': 'wikibase-entityid',
  'wikibase-property': 'wikibase-entityid',
  'globe-coordinate': 'globecoordinate',
  monolingualtext: 'monolingualtext',
  quantity: 'quantity',
  string: 'string',
  time: 'time',
  math: 'string',
  'musical-notation': 'string',
  'entity-schema': 'wikibase-entityid',
  'wikibase-lexeme': 'wikibase-entityid',
  'wikibase-form': 'wikibase-entityid',
  'wikibase-sense': 'wikibase-entityid',
};
const list = (entries: Record<string, string>) =>
  '<dl>' +
  Object.entries(entries)
    .map(([name, value]) => `<dt id="${name}">Label</dt><dd><code>${value}</code></dd>`)
    .join('') +
  '</dl>';

test('wikidata: reads the site’s datatype mapping and rejects an incomplete or ambiguous listing', () => {
  assert.deepEqual(Object.fromEntries(datatypes(list(types))), types);
  assert.throws(() => datatypes(list(types).replace('<code>string</code>', '')), /ambiguous datatype/);
  assert.throws(() => datatypes(list(types) + list(types)), /ambiguous datatype/);
});

test('wikidata: publishes both variants with native entity IDs, claim values and lexical subentities', async t => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wikidata-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string) =>
      new Response(url.includes('ListDatatypes') ? list(types) : url.includes('WikibaseLexeme') ? lexical : core),
  );
  const [release] = await generator.versions(0);
  await generate(generator, release, out);
  const metadata = JSON.parse(fs.readFileSync(path.join(out, 'metadata.json'), 'utf8'));
  assert.equal(metadata.sources.length, 3);
  assert.deepEqual(metadata.details.datatypes, types);
  const property = { id: 'P31', type: 'property', datatype: 'wikibase-item' };
  const lexeme = {
    id: 'L1',
    type: 'lexeme',
    language: 'Q1',
    lexicalCategory: 'Q2',
    forms: [
      { id: 'L1-F1', representations: { en: { language: 'en', value: 'word' } }, grammaticalFeatures: [], claims: {} },
    ],
    senses: [{ id: 'L1-S1', glosses: {}, claims: {} }],
  };
  const mainsnak = {
    property: 'P31',
    snaktype: 'value',
    datatype: 'wikibase-item',
    datavalue: { type: 'wikibase-entityid', value: { 'entity-type': 'item', id: 'Q5', 'numeric-id': 5 } },
  };
  const statement = {
    id: 'Q42$example',
    type: 'statement',
    rank: 'normal',
    mainsnak,
    qualifiers: { P580: [{ property: 'P580', snaktype: 'somevalue' }] },
    references: [
      {
        snaks: {
          P1476: [
            {
              snaktype: 'value',
              property: 'P1476',
              datatype: 'monolingualtext',
              datavalue: { type: 'monolingualtext', value: { text: 'Book', language: 'en' } },
            },
          ],
        },
      },
    ],
  };
  const item = (snak: object) => ({ id: 'Q42', type: 'item', claims: { P31: [{ ...statement, mainsnak: snak }] } });
  for (const suffix of ['.schema.json', '.lean.schema.json']) {
    const validator = (name: string) =>
      schemastore().compile(JSON.parse(fs.readFileSync(path.join(out, name + suffix), 'utf8')));
    const entity = validator('entity');
    const response = validator('entities');
    assert.ok(response({ entities: { Q42: item(mainsnak), P31: property, L1: lexeme } }));
    assert.ok(entity(item({ property: 'P31', snaktype: 'novalue' })));
    assert.ok(!entity({ ...property, id: 'Q31' }));
    assert.ok(!entity(item({ ...mainsnak, datavalue: undefined })));
    assert.ok(!entity(item({ ...mainsnak, snaktype: 'somevalue' })));
    assert.ok(!entity(item({ ...mainsnak, datatype: 'time' })));
    assert.ok(!entity({ ...lexeme, forms: [{ ...lexeme.forms[0], id: 'L1-S1' }] }));
  }
});
