// A generator may read configuration APIs whose declared value types differ from those persisted by a program.
// Compare a native type oracle with the schema's declared properties, and correct only well-defined conversions
// backed by evidence. Native storage types can distinguish an integer from a real even when JSON cannot.
import type { Schema } from './emit.ts';

export type NativeType = 'boolean' | 'integer' | 'number' | 'string' | 'array' | 'object' | 'null' | 'data' | 'date';
export interface NativeObservation {
  path: string[];
  stored: NativeType;
  // The observed sample was 0 or 1, corroborating a declared boolean's binary semantics.
  binary?: true;
  // Independent evidence that the program writes the stored type back, permitting a canonical representation.
  writebackSource?: string;
}
export interface TypeMismatch extends NativeObservation {
  declared: string[];
}
export interface NativeEvidence {
  source: string;
  schemaId?: string;
  checked?: number;
  observed?: number;
  mismatches: TypeMismatch[];
}

// Follow only local references, limiting recursion through recursive schemas. Object property paths are enough for
// preference domains and JSON configuration documents; dynamic keys and array entries have no declared name.
function resolved(root: Schema, node: Schema): Schema | undefined {
  const seen = new Set<Schema>();
  while (node?.$ref) {
    if (seen.has(node) || !node.$ref.startsWith('#/')) return;
    seen.add(node);
    node = node.$ref
      .slice(2)
      .split('/')
      .reduce((value: Schema, part: string) => value?.[part.replaceAll('~1', '/').replaceAll('~0', '~')], root);
  }
  return node;
}

export interface DeclaredProperty {
  path: string[];
  types: string[];
}

// Intersect explicit type constraints under allOf. JSON Schema number includes integer, but adding an integer
// constraint narrows the effective declaration. An empty intersection is an unusable audit target.
function intersect(left: string[], right: string[]): string[] {
  const allowed = (types: string[]) => new Set(types.includes('number') ? [...types, 'integer'] : types);
  const a = allowed(left),
    b = allowed(right);
  const types = [...a].filter(type => b.has(type));
  return types.includes('number') ? types.filter(type => type !== 'integer') : types;
}

const typesOf = (node: Schema | undefined): string[] =>
  [node?.type].flat().filter((type): type is string => typeof type === 'string');

// A union provides a useful type bound only if every alternative declares its type explicitly. A branch without
// such a declaration may admit other types; leave those unions out of the audit.
function explicitTypes(root: Schema, node: Schema): string[] {
  const direct = typesOf(node);
  let types = direct;
  for (const branches of [node.anyOf, node.oneOf]) {
    if (!Array.isArray(branches) || !branches.length) continue;
    const alternatives: string[][] = branches.map(branch => typesOf(resolved(root, branch)));
    if (alternatives.some(alternative => !alternative.length)) continue;
    const union = [...new Set(alternatives.flat())];
    types = types.length ? intersect(types, union) : union;
  }
  return types;
}

// Collect unconditional explicit types from named properties and local references, including allOf conjunctions.
// Alternative-only and condition-dependent types require more context than a type observation supplies.
export function declaredProperties(schema: Schema): DeclaredProperty[] {
  const found = new Map<string, DeclaredProperty>();
  function visit(node: Schema, path: string[], ancestors: Set<Schema>) {
    const value = resolved(schema, node);
    if (!value || ancestors.has(value)) return;
    const seen = new Set([...ancestors, value]);
    const types = explicitTypes(schema, value);
    if (path.length && types.length) {
      const id = JSON.stringify(path);
      const previous = found.get(id);
      if (previous) previous.types = intersect(previous.types, types);
      else found.set(id, { path, types });
    }
    for (const [name, child] of Object.entries<Schema>(value.properties || {})) visit(child, [...path, name], seen);
    for (const child of value.allOf || []) visit(child, path, seen);
  }
  visit(schema, [], new Set());
  return [...found.values()].filter(entry => entry.types.length);
}

// Use exact storage types for native oracles. JSON documents have no distinct integer/real storage type, so a
// number schema also accepts an integral JSON number.
export function nativeMismatches(schema: Schema, observations: NativeObservation[], exact = true): TypeMismatch[] {
  const declared = new Map(declaredProperties(schema).map(entry => [JSON.stringify(entry.path), entry.types]));
  return observations.flatMap(observation => {
    const types = declared.get(JSON.stringify(observation.path));
    if (
      !types ||
      types.includes(observation.stored) ||
      (!exact && observation.stored === 'integer' && types.includes('number'))
    )
      return [];
    return [{ ...observation, declared: types }];
  });
}

// Derive type-only observations from a JSON document. Never return the document's values.
export function jsonObservations(value: unknown): NativeObservation[] {
  const observed: NativeObservation[] = [];
  function visit(node: unknown, path: string[]) {
    const stored =
      node === null
        ? 'null'
        : Array.isArray(node)
          ? 'array'
          : typeof node === 'number'
            ? Number.isInteger(node)
              ? 'integer'
              : 'number'
            : typeof node;
    if (path.length) observed.push({ path, stored: stored as NativeType });
    if (stored === 'object') for (const [key, child] of Object.entries(node as object)) visit(child, [...path, key]);
  }
  visit(value, []);
  return observed;
}

// Composite schemas may impose additional restrictions at an ancestor. Do not edit an individual property through
// such a schema, since doing so may change its meaning or leave the observed type disallowed.
function simple(node: Schema | undefined): node is Schema {
  return (
    !!node &&
    ![
      '$ref',
      'allOf',
      'anyOf',
      'oneOf',
      'if',
      'then',
      'else',
      'not',
      'patternProperties',
      'dependencies',
      'dependentSchemas',
      'unevaluatedProperties',
    ].some(key => node[key] !== undefined)
  );
}

const simpleParent = (node: Schema | undefined): node is Schema =>
  simple(node) && node.const === undefined && node.enum === undefined;

// An observed real widens an integer declaration. A binary integer preserves the semantics of a declared boolean.
// Other disagreements need explicit investigation: a single observation is not permission to narrow unrelated types.
export function reconcileNativeTypes(
  schema: Schema,
  evidence: NativeEvidence,
): { corrected: number; widened: number; unresolved: TypeMismatch[] } {
  let corrected = 0,
    widened = 0;
  const unresolved: TypeMismatch[] = [];
  for (const mismatch of evidence.mismatches) {
    const { path, declared, stored, binary, writebackSource } = mismatch;
    const parent = path
      .slice(0, -1)
      .reduce<Schema | undefined>((node, name) => (simpleParent(node) ? node.properties?.[name] : undefined), schema);
    const key = path.at(-1);
    const property = key !== undefined && simpleParent(parent) && parent.properties?.[key];
    if (property && [property.type].flat().includes(stored)) continue;
    if (!property) {
      unresolved.push(mismatch);
      continue;
    }
    // Reconcile only the explicit scalar declaration that the oracle actually disagreed with.
    if (declared.length !== 1 || property.type !== declared[0] || !simple(property)) {
      unresolved.push(mismatch);
      continue;
    }
    const replacement: Schema = { ...property, type: stored };
    let description: string;
    if (property.type === 'integer' && stored === 'number') {
      description = 'A real number was observed in native storage.';
      widened++;
    } else if (property.type === 'boolean' && stored === 'integer' && binary) {
      // A declared boolean and a binary integer sample establish equivalent encodings. Preserve the boolean
      // declaration unless the program's own writeback behavior establishes a canonical integer representation.
      const flags = Object.hasOwn(property, 'const') ? [property.const] : property.enum || [false, true];
      if (!flags.length || flags.some((value: unknown) => typeof value !== 'boolean')) {
        unresolved.push(mismatch);
        continue;
      }
      const numeric = (value: unknown) => (typeof value === 'boolean' ? Number(value) : value);
      if (writebackSource) {
        replacement.enum = flags.map(numeric);
        if (Object.hasOwn(property, 'default')) replacement.default = numeric(property.default);
        if (Object.hasOwn(property, 'const')) replacement.const = numeric(property.const);
        if (Array.isArray(property.examples)) replacement.examples = property.examples.map(numeric);
        description = `Native writeback uses integer values: 0 means false and 1 means true. Evidence: ${writebackSource}.`;
      } else {
        replacement.type = ['boolean', 'integer'];
        replacement.enum = flags.flatMap((flag: boolean) => [flag, Number(flag)]);
        delete replacement.const;
        for (const keyword of ['enumDescriptions', 'markdownEnumDescriptions', 'enumItemLabels'])
          if (Array.isArray(property[keyword]) && property[keyword].length === flags.length)
            replacement[keyword] = property[keyword].flatMap((text: string) => [text, text]);
        description =
          'The declared boolean is also accepted as a binary integer (0 means false and 1 means true), matching an observed stored sample.';
        widened++;
      }
    } else {
      unresolved.push(mismatch);
      continue;
    }
    replacement.description = [property.description, `${description} Observed by ${evidence.source}.`]
      .filter(Boolean)
      .join('\n\n');
    parent.properties[key as string] = replacement;
    corrected++;
  }
  return { corrected, widened, unresolved };
}
