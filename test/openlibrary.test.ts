import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { records } from '../generate/openlibrary.ts';

const property = (name: string, type = 'string', unique = true) => ({
  name,
  expected_type: { key: `/type/${type}` },
  unique,
});
const definition = (kind: string, properties: ReturnType<typeof property>[]) =>
  JSON.stringify({ key: `/type/${kind}`, revision: 1, properties });
const files = {
  series: definition('series', [
    property('description', 'text'),
    property('works', 'work', false),
    property('links', 'link', false),
  ]),
  redirect: definition('redirect', [property('location')]),
  link: definition('link', [property('url')]),
};
const { schemas } = records(files, '1.1.1');

test('Open Library series records carry a name, typed text and lists of references', () => {
  const valid = new Ajv().compile(schemas.series);
  const series = {
    key: '/series/OL371560L',
    type: { key: '/type/series' },
    name: 'A series',
    description: { type: '/type/text', value: 'Notes' },
    works: [{ key: '/works/OL1W' }],
    links: [{ url: 'https://example.org/' }],
  };
  assert.ok(valid(series));
  assert.ok(!valid({ ...series, works: '/works/OL1W' }));
  assert.ok(!valid({ ...series, links: [{ url: 2 }] }));
  assert.ok(!valid({ ...series, description: { type: '/type/text' } }));
});

test('Open Library redirects require a location and accept both paths and absolute URLs', () => {
  const valid = new Ajv().compile(schemas.redirect);
  const redirect = { key: '/works/OL15313862W', type: { key: '/type/redirect' } };
  assert.ok(valid({ ...redirect, location: '/works/OL85201W' }));
  assert.ok(valid({ ...redirect, location: 'https://openlibrary.org/explore' }));
  assert.equal(valid(redirect), false);
  assert.ok(!valid({ ...redirect, type: { key: '/type/series' }, location: '/works/OL1W' }));
});

test('Open Library rejects mismatched revisions and unknown field types', () => {
  assert.throws(() => records(files, '1.2.1'), /revisions/);
  const series = definition('series', [property('unknown', 'future')]);
  assert.throws(() => records({ ...files, series }, '1.1.1'), /Unsupported/);
});
