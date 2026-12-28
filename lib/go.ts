// Go source read as syntax trees: what the generators that read Go share. The trees come from `source.ts`.
import { commentAbove } from './docs.ts';
import { children, matches, type Node, parse, string } from './source.ts';

// Whether a `type`, `const` or `var` declaration is a group in parentheses, whose specs carry their own comments. The
// specs of a `var` group sit in a list of their own.
const grouped = (declaration: Node | null | undefined) =>
  declaration?.type === 'var_spec_list' || declaration?.child(1)?.type === '(';

// The doc comment of a declaration or field: the `//` lines right above it, each without `//` and one space. A comment
// that ends a line of code belongs to that code.
function doc(node: Node): string {
  let target = node;
  if (/^(type_spec|type_alias|const_spec|var_spec)$/.test(node.type) && !grouped(node.parent))
    target = node.parent as Node;
  return commentAbove(target).join('\n');
}

// A struct tag's keys and values: `json:"a,omitempty" caddy:"namespace=x"` is { json: 'a,omitempty', caddy: … }.
const tags = (tag: string | undefined): Record<string, string> =>
  Object.fromEntries([...(tag || '').matchAll(/(\w+):"((?:[^"\\]|\\.)*)"/g)].map(([, key, value]) => [key, value]));

// The fields of a `struct_type` node, in order: { names, type, tag, doc, node }. `names` is empty for an embedded field,
// and `type` is the type's node.
function fields(struct: Node) {
  return children(children(struct).find(child => child.type === 'field_declaration_list') as Node)
    .filter(child => child.type === 'field_declaration')
    .map(node => ({
      names: node.childrenForFieldName('name').map(name => (name as Node).text),
      type: node.childForFieldName('type') as Node,
      tag: string(node.childForFieldName('tag')) ?? '',
      doc: doc(node),
      node,
    }));
}

// Each type a file declares at its top level, grouped or not: name to its `type_spec` (or `type_alias`) node. The first declaration of a
// name wins, as build-tagged copies of a file declare it again.
function types(root: Node): Map<string, Node> {
  const out = new Map<string, Node>();
  for (const { spec } of matches(root, '(source_file (type_declaration [(type_spec) (type_alias)] @spec))')) {
    const name = (spec as Node).childForFieldName('name')?.text as string;
    if (!out.has(name)) out.set(name, spec as Node);
  }
  return out;
}

export interface Package {
  types: Map<string, Node>;
  // Each constant with a literal value, and the named type it is declared with.
  constants: Map<string, { value: string | number; type?: string }>;
  // The value of each package variable.
  variables: Map<string, Node>;
  // The body of each function, and of each method as `Type.Method`.
  functions: Map<string, Node>;
}

const METHOD = `(method_declaration
  receiver: (parameter_list (parameter_declaration type: [(type_identifier) @type (pointer_type (type_identifier) @type)]))
  name: (field_identifier) @name body: (block) @body)`;

// The value of a string or integer literal.
function literal(node: Node): string | number | undefined {
  if (/^(interpreted|raw)_string_literal$/.test(node.type)) return string(node);
  if (node.type === 'int_literal') return Number(node.text.replaceAll('_', ''));
}

// Reads the files of one package.
async function readPackage(files: string[]): Promise<Package> {
  const out: Package = { types: new Map(), constants: new Map(), variables: new Map(), functions: new Map() };
  for (const root of await Promise.all(files.map(file => parse('go', file)))) {
    for (const [name, spec] of types(root)) if (!out.types.has(name)) out.types.set(name, spec);
    for (const { name, type, value } of matches<{ name: Node; type?: Node; value: Node }>(
      root,
      '(source_file (const_declaration (const_spec name: (identifier) @name type: (_)? @type value: (expression_list . (_) @value .))))',
    )) {
      const read = literal(value);
      if (read !== undefined) out.constants.set(name.text, { value: read, type: type?.text });
    }
    for (const { name, value } of matches(
      root,
      '(source_file (var_declaration (var_spec name: (identifier) @name value: (expression_list . (_) @value .))))',
    ))
      out.variables.set(name.text, value);
    for (const { name, body } of matches(root, '(function_declaration name: (identifier) @name body: (block) @body)'))
      out.functions.set(name.text, body);
    for (const { type, name, body } of matches(root, METHOD)) out.functions.set(`${type.text}.${name.text}`, body);
  }
  return out;
}

// A literal, or a constant of the package.
const valueOf = (node: Node, pkg: Package) => literal(node) ?? pkg.constants.get(node.text)?.value;

export { doc, fields, literal, readPackage, tags, types, valueOf };
