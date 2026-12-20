// Upstream documentation as the plain text a description holds.
import type { Schema } from './emit.ts';
import { isObject, LISTS, MAPS, SINGLE } from './minimize.ts';
import type { Node } from './source.ts';

export interface UnwrapOptions {
  // Items of a list (`*`, `-`, `•`, `1.`) and indented lines keep their own lines.
  lists?: boolean;
  // Runs of blank lines become one.
  collapse?: boolean;
}

// Lines of one paragraph joined, paragraphs kept apart.
export function unwrap(text: string | readonly string[], { lists = false, collapse = true }: UnwrapOptions = {}) {
  const joined = (typeof text === 'string' ? text : text.join('\n')).replace(
    lists ? /([^\n])\n(?![\n\s*•-]|\d+[.:])/g : /([^\n])\n(?!\n)/g,
    '$1 ',
  );
  return (collapse ? joined.replace(/\n{3,}/g, '\n\n') : joined).trim();
}

// The first `max` paragraphs of a text, each trimmed, with one blank line between them.
export const paragraphs = (text: string, { max = Number.POSITIVE_INFINITY } = {}): string =>
  text
    .split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .filter(Boolean)
    .slice(0, max)
    .join('\n\n');

const stripped = (text: string, marker: string) => text.slice(marker.length).replace(/^ /, '');

// The comment lines right above a node of a syntax tree, without the marker and the space after it. Only a comment on
// the line above counts, and not one that ends a line of code: that belongs to the code.
export function commentAbove(node: Node, marker?: string): string[];
// The comment lines right above `lines[index]`, with any indentation before the marker. `lines` are those of a file.
export function commentAbove(lines: readonly string[], index: number, marker?: string): string[];
export function commentAbove(target: Node | readonly string[], at?: string | number, marker?: string): string[] {
  const out: string[] = [];
  if (!('previousSibling' in target)) {
    const found = marker ?? '//';
    for (let line = (at as number) - 1; line >= 0 && target[line].trimStart().startsWith(found); line--)
      out.unshift(stripped(target[line].trimStart(), found));
    return out;
  }
  const found = (at as string | undefined) ?? '//';
  let below = target;
  for (
    let comment = below.previousSibling;
    comment?.type.endsWith('comment') &&
    comment.text.startsWith(found) &&
    comment.endPosition.row === below.startPosition.row - 1 &&
    comment.previousSibling?.endPosition.row !== comment.startPosition.row;
    comment = comment.previousSibling
  ) {
    out.unshift(stripped(comment.text, found));
    below = comment;
  }
  return out;
}

// Mark keys still lacking upstream text after the generator has looked for it. Keep referenced documentation
// and validation branches intact, and do not mutate schema fragments shared by different generators.
export function undocumented(schema: Schema): Schema {
  const result = structuredClone(schema);
  // A local reference may be inlined by minimize(), so give its target a marker when it has no text of its own.
  const mark = (value: Schema) => {
    if (value.description || value.markdownDescription || value.allOf) return;
    let target: Schema | undefined = value;
    const seen = new Set<Schema>();
    while (target?.$ref?.startsWith('#/') && !target.description && !target.markdownDescription && !seen.has(target)) {
      seen.add(target);
      target = target.$ref
        .slice(2)
        .split('/')
        .reduce(
          (node: Schema | undefined, part: string) => node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')],
          result,
        );
    }
    if (isObject(target) && !target.$ref && !target.allOf && !target.description && !target.markdownDescription)
      target.description = 'UNDOCUMENTED.';
  };
  const visit = (node: unknown): void => {
    if (!isObject(node)) return;
    for (const key of ['properties', 'patternProperties']) {
      for (const value of Object.values(node[key] || {})) {
        if (isObject(value)) mark(value);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (MAPS.has(key) || key === 'definitions' || key === '$defs') Object.values(value as object).forEach(visit);
      else if (LISTS.has(key) || (key === 'items' && Array.isArray(value))) (value as unknown[]).forEach(visit);
      else if (SINGLE.has(key)) visit(value);
    }
  };
  visit(result);
  return result;
}
