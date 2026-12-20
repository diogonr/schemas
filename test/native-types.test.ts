import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Schema } from '../lib/emit.ts';
import { declaredProperties, jsonObservations, nativeMismatches, reconcileNativeTypes } from '../lib/native-types.ts';

const schema = (): Schema => ({
  properties: {
    domain: {
      properties: {
        flag: { type: 'boolean', description: 'Original meaning.', default: true },
        verified: { type: 'boolean', default: false },
        size: { type: 'integer', minimum: 16, maximum: 128 },
        real: { type: 'number' },
        untouched: { type: 'string' },
        unknown: { type: 'boolean' },
      },
    },
  },
});

test('native type reconciliation uses path and evidence rather than application-specific key names', () => {
  const value = schema();
  const mismatches = nativeMismatches(value, [
    { path: ['domain', 'flag'], stored: 'integer', binary: true },
    { path: ['domain', 'verified'], stored: 'integer', binary: true, writebackSource: 'verified fixture' },
    { path: ['domain', 'size'], stored: 'number' },
    { path: ['domain', 'real'], stored: 'integer' },
    { path: ['domain', 'unknown'], stored: 'integer' },
    { path: ['absent'], stored: 'integer' },
  ]);
  const result = reconcileNativeTypes(value, { source: 'test oracle', mismatches });
  const properties = value.properties.domain.properties;
  assert.equal(result.corrected, 3);
  assert.equal(result.widened, 2);
  assert.deepEqual(
    result.unresolved.map(entry => entry.path),
    [
      ['domain', 'real'],
      ['domain', 'unknown'],
    ],
  );
  assert.deepEqual(properties.flag, {
    type: ['boolean', 'integer'],
    description:
      'Original meaning.\n\nThe declared boolean is also accepted as a binary integer (0 means false and 1 means true), matching an observed stored sample. Observed by test oracle.',
    default: true,
    enum: [false, 0, true, 1],
  });
  assert.equal(properties.verified.type, 'integer');
  assert.equal(properties.verified.default, 0);
  assert.deepEqual(properties.verified.enum, [0, 1]);
  assert.equal(properties.size.type, 'number');
  assert.equal(properties.size.minimum, 16);
  assert.equal(properties.size.maximum, 128);
  assert.equal(properties.real.type, 'number');
  assert.deepEqual(properties.untouched, { type: 'string' });
  assert.equal(properties.unknown.type, 'boolean');
  assert.equal(reconcileNativeTypes(value, { source: 'test oracle', mismatches }).corrected, 0);
});

test('JSON document type audits report only known schema paths and types, following local references', () => {
  const value = {
    allOf: [{ properties: { setting: { $ref: '#/definitions/setting' }, count: { type: 'number' } } }],
    definitions: { setting: { type: 'boolean' } },
  };
  assert.deepEqual(declaredProperties(value), [
    { path: ['setting'], types: ['boolean'] },
    { path: ['count'], types: ['number'] },
  ]);
  const observed = jsonObservations({ setting: 'private value', count: 2, unknown: 'another private value' });
  assert.deepEqual(nativeMismatches(value, observed, false), [
    { path: ['setting'], stored: 'string', declared: ['boolean'] },
  ]);
});

test('native audits intersect allOf types and keep indirect corrections unresolved', () => {
  const value = {
    properties: {
      setting: { type: 'integer' },
      ambiguous: { type: 'string' },
      reference: { $ref: '#/definitions/flag' },
    },
    allOf: [{ properties: { setting: { type: 'number' }, ambiguous: { type: 'integer' } } }],
    definitions: { flag: { type: 'boolean' } },
  };
  assert.deepEqual(declaredProperties(value), [
    { path: ['setting'], types: ['integer'] },
    { path: ['reference'], types: ['boolean'] },
  ]);
  const mismatches = nativeMismatches(value, [
    { path: ['setting'], stored: 'number' },
    { path: ['reference'], stored: 'integer', binary: true },
  ]);
  assert.equal(mismatches.length, 2);
  assert.deepEqual(
    reconcileNativeTypes(value, { source: 'test oracle', mismatches }).unresolved.map(entry => entry.path),
    [['setting'], ['reference']],
  );
});

test('native reconciliation leaves property, dependency and object-level constraints untouched', () => {
  const flag = { type: 'boolean' };
  for (const constraint of [
    { patternProperties: { '^flag$': { type: 'boolean' } } },
    { dependencies: { flag: { properties: { flag: { type: 'boolean' } } } } },
    { const: { flag: true } },
  ]) {
    const value = { properties: { flag: { ...flag } }, ...constraint };
    const mismatches = nativeMismatches(value, [{ path: ['flag'], stored: 'integer', binary: true }]);
    const result = reconcileNativeTypes(value, { source: 'test oracle', mismatches });
    assert.equal(result.corrected, 0);
    assert.equal(result.unresolved.length, 1);
    assert.deepEqual(value.properties.flag, flag);
  }
});

test('native audits recognize explicit type unions emitted by strict schema normalization', () => {
  const value = {
    properties: {
      flag: {
        anyOf: [{ enum: [false, 0, true, 1] }, { type: 'number' }],
        allOf: [{ anyOf: [{ type: 'boolean' }, { type: 'integer' }] }],
      },
      unspecified: { anyOf: [{ type: 'boolean' }, { enum: ['a'] }] },
    },
  };
  assert.deepEqual(declaredProperties(value), [{ path: ['flag'], types: ['boolean', 'integer'] }]);
  assert.deepEqual(
    nativeMismatches(value, [
      { path: ['flag'], stored: 'integer' },
      { path: ['unspecified'], stored: 'string' },
    ]),
    [],
  );
});
