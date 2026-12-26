// OpenChamber publishes no schema of the files it keeps, but its TypeScript types every setting. This reads those types
// with the compiler, and runs none of its code. Only TypeScript 5 has a compiler API, so that is a package of its own here.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript-api';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { githubReleases } from '../lib/versions.ts';

const repository = 'openchamber/openchamber';
const REGISTRY = 'packages/ui/src/lib/settings/registry.ts';
const ROUTING = 'packages/web/server/lib/routing/store.ts';
const POLICY = 'packages/web/server/lib/enterprise-mode.ts';
const PROJECTS = 'packages/web/server/lib/projects/contracts.ts';
// The packages whose types the settings are written in.
const TYPES = ['zod', 'zustand'];

/** The JSON Schema of the values a type allows. What it cannot say stays open. */
export function schemaOf(type: ts.Type, checker: ts.TypeChecker, seen: ts.Type[] = []): Schema {
  if (type.isUnion()) {
    const members = type.types.filter(member => !(member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
    const parts: Schema[] = [];
    const literals = members.flatMap(member =>
      member.isStringLiteral() || member.isNumberLiteral() ? [member.value as string | number] : [],
    );
    if (literals.length) parts.push({ enum: literals });
    // TypeScript splits `boolean` into its two values.
    const booleans = members.filter(member => member.flags & ts.TypeFlags.BooleanLiteral);
    if (booleans.length === 2) parts.push({ type: 'boolean' });
    else parts.push(...booleans.map(member => schemaOf(member, checker, seen)));
    for (const member of members)
      if (!member.isLiteral() && !(member.flags & ts.TypeFlags.BooleanLiteral))
        parts.push(schemaOf(member, checker, seen));
    return parts.length === 1 ? parts[0] : { anyOf: parts };
  }
  if (type.isStringLiteral() || type.isNumberLiteral()) return { enum: [type.value] };
  if (type.flags & ts.TypeFlags.BooleanLiteral) return { enum: [checker.typeToString(type) === 'true'] };
  if (type.flags & ts.TypeFlags.StringLike) return { type: 'string' };
  if (type.flags & ts.TypeFlags.NumberLike) return { type: 'number' };
  if (type.flags & ts.TypeFlags.BooleanLike) return { type: 'boolean' };
  if (type.flags & ts.TypeFlags.Null) return { type: 'null' };
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || seen.includes(type)) return {};
  const inside = [...seen, type];
  if (checker.isTupleType(type) || checker.isArrayType(type)) {
    const items = checker.getTypeArguments(type as ts.TypeReference).map(item => schemaOf(item, checker, inside));
    return { type: 'array', items: checker.isArrayType(type) || items.length === 1 ? items[0] : { anyOf: items } };
  }
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const property of checker.getPropertiesOfType(type)) {
    properties[property.name] = schemaOf(checker.getTypeOfSymbol(property), checker, inside);
    if (!(property.flags & ts.SymbolFlags.Optional)) required.push(property.name);
  }
  const index = checker.getIndexTypeOfType(type, ts.IndexKind.String);
  return {
    type: 'object',
    ...(Object.keys(properties).length && { properties }),
    ...(required.length && { required }),
    ...(index && { additionalProperties: schemaOf(index, checker, inside) }),
  };
}

// The range a setting's parser names, such as `parseIntegerInRange(1, 365)`, which its type does not hold.
const RANGE = /^parseIntegerInRange\((\d+), (\d+)\)$/;

export interface Setting {
  scope: string;
  schema: Schema;
}

/** The settings of the registry that a file may hold: not those OpenChamber works out itself. */
export function settings(program: ts.Program, file: string): Record<string, Setting> {
  const checker = program.getTypeChecker();
  const registry = declaration(program, file, 'SETTINGS_REGISTRY');
  const found: Record<string, Setting> = {};
  for (const property of checker.getTypeAtLocation(registry).getProperties()) {
    const spec = checker.getTypeOfSymbol(property);
    const written = property.valueDeclaration;
    const literal =
      written && ts.isPropertyAssignment(written) && ts.isCallExpression(written.initializer)
        ? written.initializer.arguments[0]
        : undefined;
    const fields = new Map(
      literal && ts.isObjectLiteralExpression(literal)
        ? literal.properties.flatMap(field =>
            ts.isPropertyAssignment(field) ? [[field.name.getText(), field.initializer.getText()] as const] : [],
          )
        : [],
    );
    if (fields.get('computed') === 'true' || fields.get('derived') === 'true') continue;
    const parse = spec.getProperty('parse');
    const [signature] = parse ? checker.getTypeOfSymbol(parse).getCallSignatures() : [];
    if (!signature) throw new Error(`OpenChamber: ${property.name} has no parser`);
    const range = fields.get('parse')?.match(RANGE);
    found[property.name] = {
      // A field from a helper, such as those of a session's cost, belongs to the user's preferences.
      scope: fields.get('scope')?.slice(1, -1) ?? 'profile',
      schema: range
        ? { type: 'integer', minimum: Number(range[1]), maximum: Number(range[2]) }
        : schemaOf(signature.getReturnType(), checker),
    };
  }
  return found;
}

function declaration(program: ts.Program, file: string, name: string): ts.VariableDeclaration {
  for (const statement of program.getSourceFile(file)?.statements ?? [])
    if (ts.isVariableStatement(statement))
      for (const variable of statement.declarationList.declarations)
        if (variable.name.getText() === name) return variable;
  throw new Error(`OpenChamber: no ${name} in ${file}`);
}

/** What a Zod schema in a constant takes. */
export function zodInput(program: ts.Program, file: string, name: string): Schema {
  const checker = program.getTypeChecker();
  const input = checker.getTypeAtLocation(declaration(program, file, name).name).getProperty('_input');
  if (!input) throw new Error(`OpenChamber: ${name} is no Zod schema`);
  return schemaOf(checker.getTypeOfSymbol(input), checker);
}

function exported(program: ts.Program, file: string, name: string): Schema {
  const checker = program.getTypeChecker();
  for (const statement of program.getSourceFile(file)?.statements ?? [])
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name)
      return schemaOf(checker.getTypeAtLocation(statement), checker);
  throw new Error(`OpenChamber: no ${name} in ${file}`);
}

/** The version of a package that a release was built with. Its package.json may name only a range. */
export function locked(lock: string, name: string): { version: string; integrity: string } {
  // "zod": ["zod@4.6.7", "", {}, "sha512-…"],
  const found = lock.match(new RegExp(`^ *"${name}": \\["${name}@([^"]+)".*"(sha512-[^"]+)"\\],?$`, 'm'));
  if (!found) throw new Error(`OpenChamber: no ${name} in bun.lock`);
  return { version: found[1], integrity: found[2] };
}

const generator = defineGenerator({
  app: 'openchamber',
  repository,
  versions: githubReleases(repository),
  license: 'LICENSE',
  sources: { lock: 'bun.lock' },
  async convert(files, { work, checkout, bytes }) {
    checkout(['packages/ui/src', 'packages/web/server', 'packages/web/package.json', 'packages/sdk']);
    const at = (file: string) => path.join(work, file);
    for (const name of TYPES) {
      const { version, integrity } = locked(files.lock, name);
      const archive = await bytes(`https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`);
      if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== integrity)
        throw new Error(`${name}: checksum mismatch`);
      fs.mkdirSync(at(`node_modules/${name}`), { recursive: true });
      execFileSync('tar', ['-xzf', '-', '-C', at(`node_modules/${name}`), '--strip-components=1'], { input: archive });
    }
    const program = ts.createProgram([REGISTRY, ROUTING, POLICY, PROJECTS].map(at), {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { '@/*': [at('packages/ui/src/*')], '@openchamber/sdk': [at('packages/sdk/src/index.ts')] },
    });
    const all = Object.entries(settings(program, at(REGISTRY)));
    const scoped = (scope: string) => all.filter(([, setting]) => setting.scope === scope);
    const entry = (value: Schema) => ({
      type: 'object',
      properties: { value, updatedAt: { type: 'number' }, surfaces: { type: 'object' } },
    });
    return {
      schemas: {
        settings: {
          type: 'object',
          properties: Object.fromEntries(scoped('instance').map(([name, { schema }]) => [name, schema])),
        },
        preferences: {
          type: 'object',
          properties: {
            version: { enum: [1] },
            fields: {
              type: 'object',
              properties: Object.fromEntries(scoped('profile').map(([name, { schema }]) => [name, entry(schema)])),
            },
          },
          required: ['version', 'fields'],
        },
        routing: zodInput(program, at(ROUTING), 'fileSchema'),
        policy: zodInput(program, at(POLICY), 'policyFileSchema'),
        setup: exported(program, at(PROJECTS), 'StoredProjectSetupPatch'),
      },
    };
  },
  expect: {
    settings: { keys: 75, has: ['projects', 'permissionDefaultMode', 'autoDeleteAfterDays'], enums: 7 },
    preferences: { has: ['version', ['fields', 'defaultModel', 'value']], total: 250 },
    routing: { keys: 6, has: ['enabled', 'fallback', 'categories'] },
    policy: { keys: 9, has: ['enterpriseMode'] },
    setup: { keys: 10, has: ['setup-worktree', 'projectActions'] },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
