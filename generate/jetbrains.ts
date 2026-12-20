// Schemas of a JetBrains IDE, read from its jars without running it: registry keys and advanced settings (which the
// IDE keeps as XML, so these describe them as a JSON object) and the JSON Schemas the IDE ships for its own files.
// IDE_HOME reads an installed IDE instead of downloading the Linux build. Needs `tar` when it downloads.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { undocumented } from '../lib/docs.ts';
import { DIALECT, type Schema } from '../lib/emit.ts';
import { type Context, defineGenerator } from '../lib/generator.ts';
import { document, sorted } from '../lib/shape.ts';
import { download } from '../lib/upstream.ts';
import type { Release } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';

const FEED = 'https://data.services.jetbrains.com/products/releases';
// Schema files inside the jars, by the name they are published under.
const BUNDLED: Record<string, RegExp> = {
  qodana: /qodana-yaml-schema\.json$/,
  'http-client-env': /http-client\.env-schema\.json$/,
  'http-client-private-env': /http-client\.private\.env-schema\.json$/,
};
// The published table of platform properties: [key, default, description] per row.
const REFERENCE = 'https://www.jetbrains.com/help/pycharm/file-idea-properties.html';
const HTTP_HELP = 'https://www.jetbrains.com/help/idea';

interface FeedEntry {
  build: string;
  // `release`, `rc` or `eap`.
  type: string;
  date: string;
  downloads: { linux: { link: string; checksumLink: string } };
}

// The builds of a product, newest first.
async function feed(code: string): Promise<FeedEntry[]> {
  const list = JSON.parse(await download(`${FEED}?code=${code}&type=eap,rc,release&latest=false`));
  return Object.values<FeedEntry[]>(list)[0];
}

// Registry parsing also determines types and defaults. Keep its existing interpretation while improving the
// independent message-bundle parser for UI descriptions.
const registryProperties = (text: string): Map<string, string> =>
  new Map(
    text
      .replace(/\\\r?\n\s*/g, '')
      .split(/\r?\n/)
      .filter(line => line && !/^\s*[#!]/.test(line) && line.includes('='))
      .map(line => [
        line.slice(0, line.indexOf('=')).trim(),
        line
          .slice(line.indexOf('=') + 1)
          .trim()
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
      ]),
  );

// Java properties permit escaped delimiters and whitespace separators as well as `=`; the bundles use all of them.
export function resourceProperties(text: string): Map<string, string> {
  const decode = (value: string) =>
    value.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, hex, char) =>
      hex
        ? String.fromCharCode(Number.parseInt(hex, 16))
        : (({ n: '\n', r: '\r', t: '\t', f: '\f' } as Record<string, string>)[char] ?? char),
    );
  const found = new Map<string, string>();
  const logical: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const prior = logical.at(-1);
    if (prior && !/^\s*[#!]/.test(prior) && /(?:^|[^\\])(?:\\\\)*\\$/.test(prior))
      logical[logical.length - 1] = prior.slice(0, -1) + line.trimStart();
    else logical.push(line);
  }
  for (const line of logical) {
    if (/^\s*[#!]/.test(line)) continue;
    const entry = line.match(/^\s*((?:\\.|[^\\\s=:])+)(?:\s*[=:]\s*|\s+)?(.*)$/);
    if (entry) found.set(decode(entry[1]), decode(entry[2]));
  }
  return found;
}

// The attributes of every `<tag …>` in a plugin descriptor, and in the descriptors it carries as CDATA inside
// `<content><module name="…">`.
const elements = (root: Element, tag: string): Record<string, string>[] =>
  root.find([tag, 'module']).flatMap(element => {
    if (element.name === tag) return [element.attributes];
    return element.text.trim().startsWith('<') ? elements(parse(element.text), tag) : [];
  });

// An embedded module descriptor has its own resource bundle declaration. Do not assign the containing plugin's
// bundle to settings in that descriptor; the conventional key can still be resolved if it is unambiguous.
export function advancedSettings(root: Element): Record<string, string>[] {
  const bundle = root.children.find(child => typeof child !== 'string' && child.name === 'resource-bundle');
  const resourceBundle = typeof bundle !== 'string' ? bundle?.line : undefined;
  return root.find(['advancedSetting', 'module']).flatMap(element => {
    if (element.name === 'advancedSetting') {
      const setting = element.attributes;
      if (!setting.id) return [];
      return [resourceBundle && !setting.bundle ? { ...setting, bundle: resourceBundle } : setting];
    }
    return element.text.trim().startsWith('<') ? advancedSettings(parse(element.text)) : [];
  });
}

// A registry or setting value is text; its default tells what kind. `[a|b*|c]` is a choice, `*` marking the default.
function typed(value: string | undefined): Schema {
  if (value === undefined) return {};
  if (/^(true|false)$/.test(value)) return { type: 'boolean', default: value === 'true' };
  if (/^-?\d{1,15}$/.test(value)) return { type: 'integer', default: Number(value) };
  const choice = value.match(/^\[(.*\|.*)\]$/);
  if (choice) {
    const options = choice[1].split('|');
    const marked = options.find(option => option.endsWith('*'));
    return {
      type: 'string',
      enum: options.map(option => option.replace(/\*$/, '')),
      ...(marked && { default: marked.slice(0, -1) }),
    };
  }
  return { type: 'string', default: value };
}

// What the jars of an IDE hold.
interface Scan {
  // `misc/registry.properties`.
  registry: Map<string, string>;
  // `<registryKey>` and `<advancedSetting>` elements of the plugin descriptors.
  keys: Record<string, string>[];
  settings: Record<string, string>[];
  // The labels of the advanced settings.
  messages: Map<string, string>;
  bundles?: Map<string, Map<string, string>>;
  // The JSON Schemas the IDE ships, by published name.
  bundled: Record<string, Schema>;
  // Classes that carry `@State`, which store the options.
  stateClasses: Set<string>;
}

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

// AdvancedSettingBean resolves titleKey and descriptionKey in its declared resource bundle. If none is named,
// use only an unambiguous conventional advanced-setting message collected from the jars.
function settingDescription(
  setting: Record<string, string>,
  messages: Map<string, string>,
  bundles?: Map<string, Map<string, string>>,
) {
  const bundle = setting.bundle ? bundles?.get(setting.bundle) : undefined;
  const get = (key: string) => (setting.bundle && bundles ? bundle?.get(key) : messages.get(key));
  const title = get(setting.titleKey || `advanced.setting.${setting.id}`);
  const description = get(setting.descriptionKey || `advanced.setting.${setting.id}.description`) || title;
  return { title, description };
}

export function convert({
  registry,
  keys,
  settings,
  messages,
  bundles,
}: Pick<Scan, 'registry' | 'keys' | 'settings' | 'messages' | 'bundles'>): Record<
  'registry' | 'advanced-settings',
  Schema
> {
  const object = (title: string, entries: [string, Schema][]) =>
    document({ title, properties: Object.fromEntries(entries.sort(byKey)) });
  const fromFile = [...registry]
    .filter(([key]) => !/\.(description|restartRequired)$/.test(key))
    .map(([key, value]): [string, Schema] => [
      key,
      {
        ...typed(value),
        ...(registry.has(`${key}.description`) && { description: registry.get(`${key}.description`) }),
      },
    ]);
  const fromPlugins = keys.map(({ key, defaultValue, description }): [string, Schema] => [
    key,
    { ...typed(defaultValue), ...(description && { description }) },
  ]);
  const advanced = settings.map((setting): [string, Schema] => {
    const { id, default: value, enumClass } = setting;
    // An enum's constants are in a class file: only its default name is known here.
    const schema = enumClass ? { type: 'string', default: value } : typed(value);
    const { title, description } = settingDescription(setting, messages, bundles);
    return [id, { ...schema, ...(title && { title }), ...(description && { description }) }];
  });
  return {
    registry: object('Registry keys', [...fromFile, ...fromPlugins]),
    'advanced-settings': object('Advanced settings', advanced),
  };
}

// The page's `<head>` is not well-formed (a `</meta>` closing a tag HTML leaves open), and nothing is read from it.
export const reference = (html: string): string[][] =>
  parse(html.slice(Math.max(0, html.indexOf('<body'))), { html: true })
    .find('tr')
    .map(row => row.find('td').map(cell => cell.text.trim()))
    .filter(([key, , description]) => description !== undefined && /^[a-z][\w.]+$/i.test(key));

// idea.properties, from the file the IDE ships (commented-out keys included) and the reference page. Any Java system
// property may also be set there, so unknown keys are allowed. Values that are commented out are examples, not defaults.
export function platform(file: string, rows: string[][]): Schema {
  const found = new Map<string, Schema>(
    rows.map(([key, value, description]) => [key, { ...typed(value || undefined), description }]),
  );
  let comment: string[] = [];
  for (const line of file.split(/\r?\n/)) {
    const entry = line.match(/^(#?)\s?([a-z][\w.]*\.[\w.]+)=(.*)$/i);
    if (entry) {
      const [, commented, key, value] = entry;
      const schema = found.get(key) || (commented ? { type: typed(value.trim()).type } : typed(value.trim()));
      found.set(key, { ...schema, ...(comment.length && { description: comment.join(' ') }) });
      comment = [];
    } else if (/^#\s*-{5,}/.test(line) || !line.trim()) {
      if (!line.trim()) comment = [];
    } else if (line.startsWith('#')) comment.push(line.slice(1).trim());
  }
  return document({ title: 'idea.properties', properties: sorted(Object.fromEntries(found)) });
}

// The jars of an IDE, which hold registry keys, advanced settings, their labels and the schemas it ships.
export async function scan(home: string): Promise<Scan> {
  const found: Scan = {
    registry: new Map(),
    keys: [],
    settings: [],
    messages: new Map(),
    bundles: new Map(),
    bundled: {},
    stateClasses: new Set(),
  };
  const ambiguous = new Set<string>();
  const addMessage = (target: Map<string, string>, scope: string, key: string, value: string) => {
    const identity = `${scope}\0${key}`;
    if (ambiguous.has(identity)) return;
    if (target.has(key) && target.get(key) !== value) {
      target.delete(key);
      ambiguous.add(identity);
    } else target.set(key, value);
  };
  const jars = ['lib', 'plugins', 'modules']
    .filter(directory => fs.existsSync(path.join(home, directory)))
    .flatMap(directory =>
      fs
        .readdirSync(path.join(home, directory), { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.jar') && !/localization-/.test(file))
        .map(file => path.join(home, directory, file)),
    )
    .sort();
  for (const jar of jars) {
    const zip = await JSZip.loadAsync(fs.readFileSync(jar));
    for (const name of Object.keys(zip.files)) {
      const text = () => zip.files[name].async('string');
      if (/^(META-INF\/)?[^/]+\.xml$/.test(name)) {
        const xml = parse(await text());
        found.keys.push(...elements(xml, 'registryKey').filter(e => e.key));
        found.settings.push(...advancedSettings(xml));
      } else if (name.endsWith('.class') && !name.startsWith('META-INF/')) {
        // A class that carries @State names the annotation in its constants, so no class needs parsing.
        if ((await zip.files[name].async('nodebuffer')).includes('Lcom/intellij/openapi/components/State;'))
          found.stateClasses.add(name.slice(0, -6).replaceAll('/', '.'));
      } else if (name === 'misc/registry.properties') {
        for (const [key, value] of registryProperties(await text())) found.registry.set(key, value);
      } else if (/^messages\/.*\.properties$/.test(name)) {
        const bundleName = name.slice(0, -'.properties'.length).replaceAll('/', '.');
        const bundle = found.bundles?.get(bundleName) || new Map<string, string>();
        found.bundles?.set(bundleName, bundle);
        for (const [key, value] of resourceProperties(await text())) {
          addMessage(bundle, bundleName, key, value);
          if (key.startsWith('advanced.setting.')) addMessage(found.messages, '', key, value);
        }
      } else {
        for (const [published, pattern] of Object.entries(BUNDLED))
          if (pattern.test(name)) found.bundled[published] = JSON.parse(await text());
      }
    }
  }
  return found;
}

// A component of an option file, as options.groovy dumps it.
interface Component {
  component: string;
  // The storage files that hold it.
  files: string[];
  deprecated?: boolean;
  // The actual service class and its accessor names, before @OptionTag renames them.
  service?: string;
  accessors?: Record<string, string>;
  options: Record<string, Schema>;
}

// {storage file: {component: {option: …}}}: the JSON view of the XML files under `options/` and `.idea/`.
export function options(components: Component[], scan?: Pick<Scan, 'settings' | 'messages' | 'bundles'>): Schema {
  const texts = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const setting of scan?.settings || []) {
    if (!setting.service || !setting.property) continue;
    const description = settingDescription(setting, scan?.messages as Map<string, string>, scan?.bundles).description;
    const key = `${setting.service}\0${setting.property}`;
    if (!description || ambiguous.has(key)) continue;
    if (texts.has(key) && texts.get(key) !== description) {
      texts.delete(key);
      ambiguous.add(key);
    } else texts.set(key, description);
  }
  const files: Record<string, Record<string, Schema>> = {};
  for (const { component, files: storages, deprecated, service, accessors, options } of components) {
    for (const file of storages) {
      const views = (files[file] ||= {});
      const view = (views[component] ||= { type: 'object', properties: {}, ...(deprecated && { deprecated }) });
      for (const [name, { default: value, ...schema }] of Object.entries(options)) {
        const description = service && accessors?.[name] && texts.get(`${service}\0${accessors[name]}`);
        view.properties[name] = {
          ...schema,
          ...(description && !schema.description && { description }),
          ...(value !== undefined && { default: value }),
        };
      }
    }
  }
  return document({
    title: 'JetBrains option files',
    properties: sorted(
      Object.fromEntries(
        Object.entries(files).map(([file, views]) => [file, { type: 'object', properties: sorted(views) }]),
      ),
    ),
  });
}

// What product-info.json says of the IDE.
interface ProductInfo {
  productCode: string;
  buildNumber: string;
  version: string;
  envVarBaseName: string;
  launch: { os: string; launcherPath: string }[];
}

// Runs options.groovy in the IDE (which needs a display, such as xvfb-run's), with every directory it may write to
// inside `work`.
function dump(home: string, info: ProductInfo, work: string, classes: Set<string>): Component[] {
  const at = (...names: string[]) => path.join(work, ...names);
  const settings = ['config', 'system', 'plugins', 'log'].map(name => `idea.${name}.path=${at('profile', name)}`);
  fs.writeFileSync(at('idea.properties'), `${settings.join('\n')}\n`);
  const system = ({ linux: 'Linux', darwin: 'macOS' } as Record<string, string>)[process.platform];
  const launch = info.launch.find(entry => entry.os === system);
  if (!launch) throw new Error(`${home} has no ${system} launcher`);
  const launcher = [path.join(home, launch.launcherPath), path.join(home, 'Resources', launch.launcherPath)].find(
    fs.existsSync,
  ) as string;
  const output = at('components.json');
  fs.writeFileSync(at('classes.txt'), [...classes].sort().join('\n'));
  // The first start of a new profile can sit idle without running the script; the next one runs it.
  let result: ReturnType<typeof spawnSync> | undefined;
  for (let attempt = 0; attempt < 3 && !fs.existsSync(output); attempt++) {
    result = spawnSync(launcher, ['ideScript', path.join(import.meta.dirname, 'jetbrains/options.groovy')], {
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        [`${info.envVarBaseName}_PROPERTIES`]: at('idea.properties'),
        SCHEMA_OUTPUT: output,
        SCHEMA_CLASSES: at('classes.txt'),
      },
    });
  }
  // Without its own log there, the IDE did not use the throwaway profile.
  if (!fs.existsSync(at('profile', 'log', 'idea.log')) || !fs.existsSync(output))
    throw new Error(
      `options.groovy failed (${result?.status ?? result?.signal}): ${String(result?.stderr).slice(-2000)}`,
    );
  return JSON.parse(fs.readFileSync(output, 'utf8'));
}

// The Linux build of a release, checked against its published digest, unpacked into `work`.
async function install(code: string, version: string, context: Context): Promise<string> {
  const release = (await feed(code)).find(entry => entry.build === version);
  if (!release) throw new Error(`No ${code} build ${version}`);
  const archive = path.join(context.work, 'ide.tar.gz');
  await context.save(release.downloads.linux.link, archive);
  const expected = (await context.download(release.downloads.linux.checksumLink)).split(/\s/)[0];
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error(`Checksum mismatch for ${code} ${version}`);
  const home = path.join(context.work, 'ide');
  fs.mkdirSync(home);
  execFileSync('tar', ['-xzf', archive, '-C', home, '--strip-components=1']);
  fs.rmSync(archive);
  return home;
}

// product-info.json sits beside the IDE's files, or under `Resources` in a macOS bundle.
function productInfo(home: string, code: string): ProductInfo {
  const file = [path.join(home, 'product-info.json'), path.join(home, 'Resources/product-info.json')].find(
    fs.existsSync,
  );
  const info: ProductInfo = JSON.parse(fs.readFileSync(file as string, 'utf8'));
  if (info.productCode !== code.replace('IIU', 'IU')) throw new Error(`${home} is ${info.productCode}, not ${code}`);
  return info;
}

// The OAuth reference uses definition-list entries whose terms are the literal JSON property names.
// Restrict their use to the Auth configuration tree, including alternatives of its nested schemas.
export function authDescriptions(schema: Schema, html: string): void {
  const section = html.match(
    /<h[23]\b[^>]*id="authentication-configuration-parameters"[^>]*>[\s\S]*?<\/h[23]>\s*(<dl\b[\s\S]*?<\/dl>)/,
  )?.[1];
  if (!section) return;
  const terms = parse(section, { html: true }).find(['dt', 'dd']);
  const described = new Map<string, string>();
  for (let i = 0; i + 1 < terms.length; i++) {
    if (terms[i].name !== 'dt' || terms[i + 1].name !== 'dd') continue;
    const body = terms[i + 1];
    const text =
      body
        .find('p')
        .map(paragraph => paragraph.line)
        .filter(Boolean)
        .join('\n') || body.line;
    if (text) described.set(terms[i].line, text);
  }
  const intro = html.match(/<h1\b[^>]*>OAuth 2\.0 authorization<\/h1>\s*(<p\b[^>]*>[\s\S]*?<\/p>)/)?.[1];
  const idToken = html.match(/<h[23]\b[^>]*id="use-id-token"[^>]*>[\s\S]*?<\/h[23]>\s*(<p\b[^>]*>[\s\S]*?<\/p>)/)?.[1];
  if (idToken) described.set('Use ID Token', parse(idToken, { html: true }).line);
  for (const [parent, key] of [
    ['Type', 'Token'],
    ['Type', 'ID Token'],
    ['PKCE', 'Code Challenge Method'],
    ['PKCE', 'Code Verifier'],
  ]) {
    const text = described
      .get(parent)
      ?.split('\n')
      .find(line => line.includes(`"${key}"`));
    if (text) described.set(key, text);
  }
  const visit = (node: Schema) => {
    for (const [key, value] of Object.entries<Schema>(node.properties || {})) {
      const description = described.get(key);
      if (description && !value.description && !value.markdownDescription) value.description = description;
      visit(value);
    }
    for (const value of Object.values<Schema>(node.patternProperties || {})) visit(value);
    for (const value of [...(node.anyOf || []), ...(node.oneOf || []), ...(node.allOf || [])]) visit(value);
    if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) visit(node.items);
  };
  for (const environment of Object.values<Schema>(schema.patternProperties || {})) {
    const security = environment.properties?.Security;
    const auth = security?.properties?.Auth;
    if (auth) {
      if (intro) {
        const description = parse(intro, { html: true }).line;
        if (!auth.description) auth.description = description;
        if (!security.description && Object.keys(security.properties).length === 1) security.description = description;
      }
      visit(auth);
    }
  }
}

// The private environment uses the reference's clientCertificate and clientCertificateKey objects. Their path
// and format are described in the row for that exact attribute, not in the OAuth settings.
export function certificateDescriptions(schema: Schema, html: string): void {
  const rows = [...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)].map(match =>
    parse(match[0], { html: true }).find('td'),
  );
  for (const environment of Object.values<Schema>(schema.patternProperties || {})) {
    const ssl = environment.properties?.SSLConfiguration?.properties;
    if (!ssl) continue;
    for (const key of ['clientCertificate', 'clientCertificateKey']) {
      const row = rows.find(cells => cells[0]?.line === key && cells.length === 3);
      if (!row) continue;
      const prose = row[2].find('p').map(paragraph => paragraph.line);
      const path = prose.find(text => text.includes('path') && text.includes('format'));
      const format = prose.find(text => text.includes('supported formats'));
      for (const branch of ssl[key]?.anyOf || []) {
        if (path && branch.properties?.path && !branch.properties.path.description)
          branch.properties.path.description = path;
        if (format && branch.properties?.format && !branch.properties.format.description)
          branch.properties.format.description = format;
      }
    }
  }
}

// Shipped schemas are draft-04 or spell draft-07 several ways. Nothing in them differs between the two.
function draft07(schemas: Record<string, Schema>): void {
  for (const schema of Object.values(schemas)) if (/draft-0[47]\/schema/.test(schema.$schema)) schema.$schema = DIALECT;
}

// The generator of one JetBrains IDE: `code` is the product code the release feed knows it by.
export function jetbrains(app: string, code: string) {
  return defineGenerator<Release, 'reference'>({
    app,
    // Releases and early-access builds, newest first.
    async versions() {
      return (await feed(code)).map(entry => ({
        version: entry.build,
        prerelease: entry.type !== 'release',
        published: Date.parse(entry.date),
      }));
    },
    sources: { reference: REFERENCE },
    async convert({ reference: page }, context) {
      const home = process.env.IDE_HOME || (await install(code, context.release.version, context));
      const info = productInfo(home, code);
      const found = await scan(home);
      const schemas = convert(found);
      draft07(found.bundled);
      const helpVersion = info.version.match(/^\d+\.\d+/)?.[0];
      const help = async (file: string) => {
        if (!helpVersion) return '';
        try {
          return await context.download(`${HTTP_HELP}/${helpVersion}/${file}`);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('404 ')) return '';
          throw error;
        }
      };
      if (found.bundled['http-client-env'])
        authDescriptions(found.bundled['http-client-env'], await help('oauth-2-0-authorization.html'));
      if (found.bundled['http-client-private-env'])
        certificateDescriptions(
          found.bundled['http-client-private-env'],
          await help('http-client-in-product-code-editor.html'),
        );
      return {
        schemas: {
          ...schemas,
          'advanced-settings': undocumented(schemas['advanced-settings']),
          'idea-properties': platform(fs.readFileSync(path.join(home, 'bin/idea.properties'), 'utf8'), reference(page)),
          options: undocumented(options(dump(home, info, context.work, found.stateClasses), found)),
          ...Object.fromEntries(
            Object.entries(found.bundled).map(([name, schema]) => [
              name,
              name.startsWith('http-client') ? undocumented(schema) : schema,
            ]),
          ),
        },
        // An installed IDE is whatever build it is.
        details: { version: info.buildNumber, release: info.version, product: code },
      };
    },
    expect: {
      registry: { keys: 500 },
      'advanced-settings': { keys: 30 },
      'idea-properties': { keys: 20 },
      options: { keys: 100 },
    },
    source: () => `${FEED}?code=${code}`,
  });
}
