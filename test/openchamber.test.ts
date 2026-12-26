import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript-api';
import { locked, settings, zodInput } from '../generate/openchamber.ts';

// A program of one file, which needs no library.
function program(text: string): ts.Program {
  const file = ts.createSourceFile('/a.ts', text, ts.ScriptTarget.ESNext, true);
  const host = ts.createCompilerHost({});
  host.getSourceFile = name => (name === '/a.ts' ? file : undefined);
  return ts.createProgram(['/a.ts'], { strict: true, noLib: true, noEmit: true }, host);
}

const REGISTRY = `
declare global { interface Array<T> { [index: number]: T } }
declare const field: <T>(spec: { scope: string; parse: (value: unknown) => T | undefined; computed?: true }) => typeof spec;
declare const parseBoolean: (value: unknown) => boolean | undefined;
declare const parseMode: (value: unknown) => 'ask' | 'auto' | undefined;
declare const parseText: (value: unknown) => string | null | undefined;
declare const parseTree: (value: unknown) => Tree | undefined;
declare const parseIntegerInRange: (low: number, high: number) => (value: unknown) => number | undefined;
declare const cost: () => { parse: typeof parseBoolean };
interface Tree { name: string; open?: boolean; children: Tree[]; sizes: { [name: string]: number } }
export const SETTINGS_REGISTRY = {
  mode: field({ scope: 'instance', parse: parseMode }),
  days: field({ scope: 'instance', parse: parseIntegerInRange(1, 365) }),
  model: field({ scope: 'profile', parse: parseText }),
  tree: field({ scope: 'instance', parse: parseTree }),
  alerts: cost(),
  found: field({ scope: 'instance', parse: parseBoolean, computed: true }),
};`;

test('openchamber: reads what a file may hold from the types of the settings', () => {
  assert.deepEqual(settings(program(REGISTRY), '/a.ts'), {
    mode: { scope: 'instance', schema: { enum: ['ask', 'auto'] } },
    days: { scope: 'instance', schema: { type: 'integer', minimum: 1, maximum: 365 } },
    model: { scope: 'profile', schema: { anyOf: [{ type: 'null' }, { type: 'string' }] } },
    // A type that holds itself stays open where it starts again.
    tree: {
      scope: 'instance',
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          open: { type: 'boolean' },
          children: { type: 'array', items: {} },
          sizes: { type: 'object', additionalProperties: { type: 'number' } },
        },
        required: ['name', 'children', 'sizes'],
      },
    },
    alerts: { scope: 'profile', schema: { type: 'boolean' } },
  });
});

test('openchamber: fails on a constant that is missing or no Zod schema', () => {
  const source = program('export const fileSchema = { version: 1 };');
  assert.throws(() => zodInput(source, '/a.ts', 'fileSchema'), /fileSchema is no Zod schema/);
  assert.throws(() => zodInput(source, '/a.ts', 'policy'), /no policy/);
});

test('a package comes from the lock at its exact version, not from one nested in another package', () => {
  const lock = `{
  "workspaces": { "": { "dependencies": {
        "zod": "^4.6.7",
  } } },
  "packages": {
    "other/zod": ["zod@3.25.0", "", {}, "sha512-old=="],
    "zod": ["zod@4.6.7", "", { "peerDependencies": { "react": ">=18" } }, "sha512-new=="],
  }
}`;
  assert.deepEqual(locked(lock, 'zod'), { version: '4.6.7', integrity: 'sha512-new==' });
  assert.throws(() => locked(lock, 'zustand'), /no zustand in bun\.lock/);
});
