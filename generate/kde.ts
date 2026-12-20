// KDE publishes no schema for its rc files. The KConfigXT (.kcfg) files that generate the settings classes declare
// most groups and keys; the rest are read by hand in C++, and listed below with the file that reads them. Applications
// write more than that, so unknown ones are allowed. A group `[A][B]` is the object `A.B`.
import path from 'node:path';
import { undocumented } from '../lib/docs.ts';
import { DIALECT, type Schema } from '../lib/emit.ts';
import { type Context, cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, integer } from '../lib/shape.ts';
import { github } from '../lib/upstream.ts';
import { ordered, tags, type Versioning } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';

// The smallest number of keys a complete parse of each file yields; kwalletrc has a kcfg only in newer releases.
const FILES: Record<string, number> = {
  kwinrc: 150,
  kdeglobals: 25,
  kscreenlockerrc: 4,
  kwalletrc: 8,
  dolphinrc: 60,
  'plasma-localerc': 8,
};
// Plasma gives the version. Gear and Frameworks number their own: each takes its newest release of that time.
const PLASMA = 'kwin';
const REPOSITORIES = [
  'kwin',
  'plasma-workspace',
  'plasma-desktop',
  'kscreenlocker',
  'dolphin',
  'kwallet',
  'kwalletmanager',
  'kio',
  'kxmlgui',
  'kded',
];

const TYPES: Record<string, Schema> = {
  bool: { type: 'boolean' },
  int: integer(),
  uint: integer({ unsigned: true }),
  int64: integer(),
  uint64: integer({ unsigned: true }),
  longlong: integer(),
  ulonglong: integer({ unsigned: true }),
  double: { type: 'number' },
  // A list of one value is written like the value, so a list takes that too.
  stringlist: { type: ['array', 'string'], items: { type: 'string' } },
  pathlist: { type: ['array', 'string'], items: { type: 'string' } },
  urllist: { type: ['array', 'string'], items: { type: 'string' } },
  intlist: { type: ['array', 'integer'], items: { type: 'integer' } },
  ...Object.fromEntries(
    ['string', 'password', 'path', 'url', 'color', 'font', 'datetime', 'time', 'size', 'rect', 'point'].map(type => [
      type,
      { type: 'string' },
    ]),
  ),
};
// A whole or decimal number, such as `-1` or `0.5`.
const NUMBER = /^-?\d+(\.\d+)?$/;
const number = (text: string | undefined) =>
  text !== undefined && NUMBER.test(text.trim()) ? Number(text) : undefined;
const numeric = (schema: Schema) => schema.type === 'integer' || schema.type === 'number';

// The text of the first <name> of an entry that has any, on one line. The labels of the choices of an enum are not
// the entry's own.
const firstText = (entry: Element, name: string) =>
  entry
    .find(name, 'choices')
    .map(found => found.line)
    .find(Boolean);

// The label and the longer explanation of an entry.
function describeEntry(entry: Element): string {
  const label = firstText(entry, 'label');
  const help = firstText(entry, 'whatsthis');
  const tooltip = firstText(entry, 'tooltip');
  return [...new Set([label, help, tooltip].filter(Boolean))].join('\n');
}

type Choice = Record<string, string>;

function typeSchema(type: string, choices: Choice[]): Schema {
  const schema = structuredClone(TYPES[type] || {});
  if (type !== 'enum') return schema;
  // Without choices the enum is declared in C++, and the file may hold its name or its number.
  if (choices.length)
    Object.assign(schema, { type: 'string', enum: choices.map(choice => choice.value ?? choice.name) });
  else schema.type = ['string', 'integer'];
  return schema;
}

// A default of an enum is the name of a choice, possibly qualified (`EnumStyle::Dark`), or its index.
function chosen(value: string, choices: Choice[]): string | undefined {
  const last = value.split('::').pop();
  const named = choices.find(choice => choice.name === last || choice.value === last);
  const index = number(value);
  const choice = named || (index !== undefined ? choices[index] : undefined);
  return choice ? (choice.value ?? choice.name) : undefined;
}

// The text of a default as a value of the schema's type, or undefined when it is not one.
function typedDefault(value: string, schema: Schema): unknown {
  if (schema.type === 'boolean') return /^(true|false)$/.test(value) ? value === 'true' : undefined;
  if (numeric(schema)) return number(value);
  if (schema.type === 'string') return value;
  if (schema.items) {
    const items = value ? value.split(',') : [];
    const values: (string | number | undefined)[] = schema.items.type === 'integer' ? items.map(number) : items;
    return values.includes(undefined) ? undefined : values;
  }
}

function defaultValue(entry: Element, type: string, choices: Choice[], schema: Schema): unknown {
  // A <default param="…"> belongs to one instance of a parameterised entry.
  const found = entry.find('default', 'choices').find(found => found.attributes.param === undefined);
  if (!found) return;
  const value = found.text.trim();
  if (type === 'enum' && choices.length) return chosen(value, choices);
  // A default written in C++ has no value here.
  const code = found.attributes.code === 'true' || found.attributes.type === 'code';
  if (!code) return typedDefault(value, schema);
}

// The schema of one <entry>.
function property(entry: Element): Schema {
  const type = (entry.attributes.type || 'String').toLowerCase();
  const choices = entry.find('choices').flatMap(list => list.find('choice').map(choice => choice.attributes));
  const schema = typeSchema(type, choices);
  const description = describeEntry(entry);
  if (description) schema.description = description;
  for (const [name, keyword] of [
    ['min', 'minimum'],
    ['max', 'maximum'],
  ]) {
    const bound = number(entry.find(name, 'choices')[0]?.text);
    if (bound !== undefined && numeric(schema)) schema[keyword] = bound;
  }
  const value = defaultValue(entry, type, choices, schema);
  if (value !== undefined) schema.default = value;
  return schema;
}

// Two files may declare the same key. What they disagree on is widened or left out.
function merge(a: Schema | undefined, b: Schema): Schema {
  if (!a) return b;
  const description = a.description || b.description;
  if (JSON.stringify(a.type) !== JSON.stringify(b.type) || !a.enum !== !b.enum)
    return description ? { description } : {};
  const out = { ...b, ...a, ...(description && { description }) };
  if (a.enum) out.enum = [...new Set([...a.enum, ...b.enum])];
  for (const [keyword, pick] of [
    ['minimum', Math.min],
    ['maximum', Math.max],
  ] as const) {
    if (a[keyword] !== undefined && b[keyword] !== undefined) out[keyword] = pick(a[keyword], b[keyword]);
    else delete out[keyword];
  }
  return out;
}

const bool: Schema = { type: 'boolean' };
const string: Schema = { type: 'string' };
const list: Schema = { type: ['array', 'string'], items: string };

// The file dialog stores its settings in whichever application's file opened it.
const DIALOG = 'kio/src/filewidgets/kdiroperator.cpp';
const DEFAULTS = 'kio/src/filewidgets/defaults-kfile.h';
const dialog: [string, Schema, string][] = [
  ['Show Inline Previews', bool, DIALOG],
  ['Show hidden files', bool, DIALOG],
  ['Sort by', { enum: ['Name', 'Size', 'Date', 'Type'] }, DIALOG],
  ['Sort directories first', bool, DIALOG],
  ['View Style', { enum: ['Simple', 'Detail', 'Tree', 'DetailTree'] }, DIALOG],
  ['Show Speedbar', bool, DEFAULTS],
  ['Places Icons Auto-resize', bool, DEFAULTS],
  ['Places Icons Static Size', integer(), DEFAULTS],
];
const switcher = 'plasma-workspace/libklookandfeel/klookandfeelmanifest.cpp';
const FAVORITES = 'plasma-workspace/applets/kicker/kastatsfavoritesmodel.cpp';
const ACTIVITIES = 'plasma-desktop/imports/activitymanager/switcherbackend.cpp';

// [rc file, group path, key, schema, the file that reads it]. A path part starting with `^` matches group names.
const DECLARED: [string, string[], string, Schema, string][] = [
  ...['kdeglobals', 'dolphinrc'].flatMap((rc): [string, string[], string, Schema, string][] =>
    dialog.map(([key, schema, file]) => [rc, ['KFileDialog Settings'], key, schema, file]),
  ),
  [
    'kdeglobals',
    ['General'],
    'BrowserApplication',
    deprecated({ ...string, description: 'Read by KDE Frameworks 5; Frameworks 6 uses the MIME associations.' }),
    'kio@v5.116.0/src/gui/openurljob.cpp',
  ],
  ['dolphinrc', ['MainWindow'], 'MenuBar', { enum: ['Enabled', 'Disabled'] }, 'kxmlgui/src/kmainwindow.cpp'],
  ['kwinrc', ['DesktopSwitcher'], 'LayoutName', string, switcher],
  ['kwinrc', ['WindowSwitcher'], 'LayoutName', string, switcher],
  ['kded5rc', ['^Module-'], 'autoload', bool, 'kded/src/kded.cpp'],
  ['kglobalshortcutsrc', ['plasmashell'], 'next activity', string, ACTIVITIES],
  ['kglobalshortcutsrc', ['plasmashell'], 'previous activity', string, ACTIVITIES],
  ['kicker-extra-favoritesrc', ['General'], 'IgnoreDefaults', bool, FAVORITES],
  ['kicker-extra-favoritesrc', ['General'], 'Prepend', list, FAVORITES],
  ['kicker-extra-favoritesrc', ['General'], 'Append', list, FAVORITES],
];
// The settings of the image wallpaper, which the lock screen keeps under its own group.
const WALLPAPER = 'plasma-workspace/wallpapers/image/imagepackage/contents/config/main.xml';
// KWin declares the keys of an input device in one table, with their C++ types.
const DEVICE = 'kwin/src/backends/libinput/device.cpp';
const DEVICE_UI = ['plasma-desktop/kcms/mouse/ui/main.qml', 'plasma-desktop/kcms/touchpad/ui/main.qml'];
const REGION_MODEL = 'plasma-workspace/kcms/region_language/optionsmodel.cpp';
const WALLET_UI = 'kwalletmanager/src/konfigurator/walletconfigwidget.ui';
const WALLET_CONFIG = 'kwalletmanager/src/konfigurator/konfigurator.cpp';
const TERMINAL_UI = 'plasma-workspace/kcms/componentchooser/components/componentchooserterminal.cpp';
const SOUND_UI = 'plasma-workspace/kcms/soundtheme/ui/main.qml';
const SOUND_META = 'plasma-workspace/kcms/soundtheme/kcm_soundtheme.json';
const CPP: Record<string, Schema> = {
  bool,
  quint32: integer({ unsigned: true }),
  qreal: { type: 'number' },
  QString: { type: ['number', 'string'] },
};

// The object a group path names, made on the way there.
function group(node: Schema, parts: string[]): Schema {
  for (const part of parts) {
    const map = part.startsWith('^') ? 'patternProperties' : 'properties';
    node[map] ||= {};
    node[map][part] ||= { type: 'object', properties: {} };
    node = node[map][part];
  }
  return node;
}

// A row of KWin's device table, giving the C++ type and the key:
// `ConfigData<bool>>(QByteArrayLiteral("NaturalScroll")`
const DEVICE_ROW = /ConfigData<(\w+)>>\(QByteArrayLiteral\("(\w+)"\)(?:,\s*&Device::set(\w+))?/g;

// The schemas of the keys of an input device, by name.
function deviceKeys(text: string, labels: Map<string, string>): Record<string, Schema> {
  const rows = [...text.matchAll(DEVICE_ROW)];
  const keys: Record<string, Schema> = Object.fromEntries(
    rows
      .filter(([, type]) => CPP[type])
      .map(([, type, key, setter]) => {
        const description = setter && labels.get(setter.replace(/FromString$/, '').toLowerCase());
        return [key, { ...CPP[type], ...(description && { description }) }];
      }),
  );
  if (!keys.NaturalScroll || !keys.PointerAcceleration) throw new Error(`Incomplete device table in ${DEVICE}`);
  keys.PointerAcceleration = { ...keys.PointerAcceleration, minimum: -1, maximum: 1 };
  return keys;
}

// [Libinput][vendor][product][name]; [Libinput][Defaults] holds the fallbacks.
function libinputSchema(keys: Record<string, Schema>): Schema {
  const device = { type: 'object', additionalProperties: { type: 'object', properties: keys } };
  return {
    type: 'object',
    properties: { Defaults: { type: 'object' } },
    additionalProperties: { type: 'object', additionalProperties: device },
  };
}

// Follow the exact QAction whose checked state KDirOperator writes to a config key back to its translated text.
function dialogDescriptions(code: string): Map<string, string> {
  const actions = new Map(
    [
      ...code.matchAll(
        /KToggleAction\s*\*\s*(\w+)\s*=\s*new KToggleAction\(i18n\("([^"]+)"\),\s*this\);\s*d->m_actions\[(\w+)\]\s*=\s*\1;/g,
      ),
    ].map(([, , label, action]) => [action, label]),
  );
  return new Map(
    [
      ...code.matchAll(
        /configGroup\.writeEntry\(QStringLiteral\("([^"]+)"\),\s*action\(KDirOperator::(\w+)\)->isChecked\(\)\);/g,
      ),
    ].flatMap(([, key, action]) => (actions.has(action) ? [[key, actions.get(action) as string]] : [])),
  );
}

// Adds what kcfg files do not declare. `read` returns the text of a file, failing when there is none.
export function declare(
  files: Record<string, Schema>,
  read: (file: string) => string,
  labels = new Map<string, string>(),
): Record<string, Schema> {
  const at = (rc: string, parts: string[]) => {
    files[rc] ||= { $schema: DIALECT, title: rc, type: 'object', properties: {} };
    return group(files[rc], parts);
  };
  const dialogLabels = dialogDescriptions(read(DIALOG));
  for (const [rc, parts, key, schema, file] of DECLARED) {
    if (!read(file).includes(`"${key}"`)) throw new Error(`${file} no longer names "${key}"`);
    const description = file === DIALOG && dialogLabels.get(key);
    at(rc, parts).properties[key] = description && !schema.description ? { ...schema, description } : schema;
  }
  const wallpaper = at('kscreenlockerrc', ['Greeter', 'Wallpaper', 'org.kde.image', 'General']);
  for (const entry of parse(read(WALLPAPER)).find('entry'))
    wallpaper.properties[entry.attributes.name] = property(entry);
  if (!wallpaper.properties.Image) throw new Error(`No Image in ${WALLPAPER}`);

  const keys = deviceKeys(read(DEVICE), labels);
  at('kcminputrc', []).properties.Libinput = libinputSchema(keys);
  return files;
}

// A checkbox's translated label and the exact device property it assigns its checked state to. Follow only
// controls that both read and write the same property; inverted or multiple-choice settings need more context.
export function deviceLabels(pages: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const page of pages) {
    const lines = page.split('\n');
    for (const [index, line] of lines.entries()) {
      const label = line.match(/^\s*text:\s*i18ndc\("[^"]*",\s*"[^"]*",\s*"([^"]+)"\)/)?.[1];
      if (!label) continue;
      const following = lines.slice(index + 1, index + 25);
      const next = following.findIndex(text => /^\s*text:/.test(text));
      const block = following.slice(0, next === -1 ? following.length : next).join('\n');
      const checked = block.match(/^\s*checked:\s*(.+)$/m)?.[1];
      const assigned = block.match(/root\.device\.(\w+)\s*=\s*checked\b/)?.[1];
      if (checked && assigned && checked.includes(`.${assigned}`)) {
        const name = assigned.toLowerCase();
        if (!labels.has(name)) labels.set(name, label);
      }
    }
  }
  // A slider/spinbox's form label belongs to the single device field its value reads and its controls set.
  for (const page of pages) {
    const lines = page.split('\n');
    for (const [index, line] of lines.entries()) {
      const label = line.match(/^(\s*)Kirigami\.FormData\.label:\s*i18ndc\("[^"]*",\s*"[^"]*",\s*"([^"]+)"\)/);
      if (!label) continue;
      const following = lines.slice(index + 1);
      const end = following.findIndex(text => /^\s*}/.test(text) && text.search(/\S/) < label[1].length);
      const block = following.slice(0, end < 0 ? following.length : end).join('\n');
      const assigned = [...new Set([...block.matchAll(/root\.device\.(\w+)\s*=(?!=)/g)].map(([, key]) => key))];
      if (assigned.length === 1 && new RegExp(`^\\s*value:.*root\\.device\\?*\\.${assigned[0]}\\b`, 'm').test(block))
        labels.set(assigned[0].toLowerCase(), label[2]);
    }
  }
  return labels;
}

// The locale KConfig entries name their C++ accessors. OptionsModel pairs each accessor's SettingType with its
// translated UI label, even where regionandlangsettingsbase.kcfg has no label of its own.
export function localeDescriptions(schema: Schema, kcfg: string, model: string) {
  const labels = new Map(
    [...model.matchAll(/i18nc\("@info:title",\s*"([^"]+)"\),\s*SettingType::(\w+)/g)].map(([, label, type]) => [
      type,
      label,
    ]),
  );
  const getters = new Map<string, string>();
  for (const [, type, body] of model.matchAll(/case (\w+):([\s\S]*?)(?=case \w+:|default:|$)/g)) {
    const getter = body.match(/return getNativeName\(m_settings->(\w+)\(\)\);/)?.[1];
    if (getter) getters.set(getter.replace(/WithFallback$/, ''), type);
  }
  for (const group of parse(kcfg).find('group')) {
    const properties = schema.properties[group.attributes.name]?.properties;
    if (!properties) continue;
    for (const entry of group.find('entry')) {
      const name = entry.attributes.name;
      // The Lang row uses langWithFallback(); other rows use the accessor named in the kcfg.
      const type = getters.get(name) ?? (name === 'lang' ? 'Lang' : undefined);
      const label = type && labels.get(type);
      const value = properties[entry.attributes.key || name];
      if (label && value && !value.description) value.description = label;
    }
  }
}

// The terminal chooser saves both the selected application's executable and desktop service ID. The sound theme
// KCM's main setting is explicitly bound in QML and the module metadata describes what it selects.
function globalsDescriptions(schema: Schema, terminal: string, sound: string, metadata: string): void {
  const label = terminal.match(
    /ComponentChooserTerminal::ComponentChooserTerminal[\s\S]*?:\s*ComponentChooser\([\s\S]*?i18n\("([^"]+)"\)/,
  )?.[1];
  for (const name of ['TerminalApplication', 'TerminalService']) {
    const target = schema.properties.General?.properties[name];
    if (label && target && !target.description && terminal.includes(`terminalSettings.set${name}(`))
      target.description = label;
  }
  const theme = schema.properties.Sounds?.properties.Theme;
  if (
    theme &&
    !theme.description &&
    metadata &&
    /SettingStateBinding\s*\{\s*configObject:[^\n]+\s*settingName:\s*"theme"/.test(sound)
  ) {
    const description = JSON.parse(metadata).KPlugin?.Description;
    if (typeof description === 'string') theme.description = description;
  }
}

// The kcfg files of KWin and its effects.
const KWIN_FILE = /^kwin\/src\/(kwin\.kcfg$|plugins\/)/;

// The rc file a kcfg declares, or undefined when it names none.
function rcName(target: Element, file: string): string | undefined {
  if (target.attributes.name) return target.attributes.name;
  // KWin and its effects are handed kwinrc at run time.
  if (target.attributes.arg === 'true' && KWIN_FILE.test(file)) return 'kwinrc';
}

// Qt Designer exposes actual KConfigDialogManager bindings as widgets named kcfg_<entry name>.
// A label with that buddy, the control's own tooltip, or the label in the same form-layout row describes it.
function widgetLabels(
  text: string,
  keyOf = (name: string) => (name.startsWith('kcfg_') ? name.slice(5) : undefined),
): Map<string, string> {
  const root = parse(text);
  const labels = new Map<string, string>();
  const direct = (node: Element, name: string) =>
    node.children.filter(
      (child): child is Element => child instanceof Object && 'name' in child && child.name === name,
    );
  const all = (node: Element, name: string): Element[] =>
    node.children.flatMap(child =>
      typeof child === 'string' ? [] : [...(child.name === name ? [child] : []), ...all(child, name)],
    );
  const property = (widget: Element, name: string) =>
    direct(widget, 'property').find(item => item.attributes.name === name)?.line;
  const record = (name: string | undefined, ...texts: (string | undefined)[]) => {
    const key = name && keyOf(name);
    if (!key) return;
    const description = [
      ...new Set(
        texts.filter(Boolean).map(text =>
          text
            ?.replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
      ),
    ].join(' — ');
    if (description && !labels.has(key)) labels.set(key, description);
  };
  for (const widget of all(root, 'widget')) {
    const name = widget.attributes.name;
    if (widget.attributes.class === 'QLabel') record(property(widget, 'buddy'), property(widget, 'text'));
    record(
      name,
      property(widget, 'whatsThis'),
      property(widget, 'toolTip'),
      /^(QCheckBox|QRadioButton|QGroupBox)$/.test(widget.attributes.class)
        ? property(widget, 'text') || property(widget, 'title')
        : undefined,
    );
  }
  for (const layout of all(root, 'layout').filter(item => item.attributes.class === 'QFormLayout')) {
    const cells = direct(layout, 'item');
    for (const cell of cells.filter(item => item.attributes.column === '0')) {
      const label = direct(cell, 'widget').find(item => item.attributes.class === 'QLabel');
      const right = cells.find(item => item.attributes.column === '1' && item.attributes.row === cell.attributes.row);
      if (!label || !right) continue;
      const controls = all(right, 'widget').filter(item => item.attributes.name && keyOf(item.attributes.name));
      if (controls.length === 1) record(controls[0].attributes.name, property(label, 'text'));
    }
  }
  return labels;
}

// QML's SettingStateBinding explicitly identifies the KConfig item being edited. Only take an overall form label
// or a checkbox's label when its direct checked binding is written back; radio-button text labels a choice instead.
function qmlLabels(text: string): Map<string, string> {
  const lines = text.split('\n');
  const labels = new Map<string, string>();
  const conflicts = new Set<string>();
  const indent = (line: string) => line.search(/\S/);
  const prior = (at: number, lessThan: number) => {
    for (let i = at - 1; i >= 0; i--) if (indent(lines[i]) >= 0 && indent(lines[i]) < lessThan) return i;
    return -1;
  };
  const translated = (line: string) => {
    const message = line.match(/i18n(?:d?c?)\((?:"[^"\\]*",\s*)*("(?:\\.|[^"\\])*")\)\s*$/)?.[1];
    if (!message) return;
    try {
      return JSON.parse(message) as string;
    } catch {
      return;
    }
  };
  for (const [index, line] of lines.entries()) {
    const setting = line.match(/^\s*settingName:\s*"([\w]+)"\s*$/)?.[1];
    if (!setting) continue;
    const binding = prior(index, indent(line));
    if (binding < 0 || !/SettingStateBinding\s*\{/.test(lines[binding])) continue;
    const control = prior(binding, indent(lines[binding]));
    if (control < 0 || !/\{\s*$/.test(lines[control])) continue;
    const properties = lines.slice(control + 1, binding).filter(line => indent(line) === indent(lines[binding]));
    const form = properties.find(line => /^\s*Kirigami\.FormData\.label:/.test(line));
    let label = form && translated(form);
    if (!label && form) {
      const variable = form.match(/:\s*(\w+)\s*$/)?.[1];
      const declaration =
        variable && properties.find(line => new RegExp(`property string ${variable}\\s*:`).test(line));
      if (declaration) label = translated(declaration);
    }
    if (!label && /CheckBox\s*\{/.test(lines[control])) {
      const checked = properties.find(line => /^\s*checked:\s*[\w.]+\s*$/.test(line));
      const write = properties.find(line => /^\s*on(?:Toggled|Clicked):\s*[\w.]+\s*=\s*checked\s*$/.test(line));
      if (checked && write && checked.split(':')[1].trim() === write.split(':')[1].split('=')[0].trim()) {
        const labelLine = properties.find(line => /^\s*text:/.test(line));
        if (labelLine) label = translated(labelLine);
      }
    }
    const key = setting.toLowerCase();
    if (!label || conflicts.has(key)) continue;
    if (labels.has(key) && labels.get(key) !== label) {
      labels.delete(key);
      conflicts.add(key);
    } else labels.set(key, label);
  }
  return labels;
}

// The wallet manager uses handwritten KConfigGroup reads rather than kcfg_ widget names. Match its direct reads
// to the same controls on the preferences form; inverted controls do not describe the stored boolean directly.
export function walletDescriptions(schema: Schema, code: string, ui: string): void {
  const load = code.match(/void KWalletConfig::load\(\)[\s\S]*?(?=\nvoid KWalletConfig::|$)/)?.[0] || code;
  const groups = new Map(
    [...load.matchAll(/KConfigGroup\s+(\w+)\(_cfg,\s*QStringLiteral\("([^"]+)"\)\)/g)].map(([, variable, group]) => [
      variable,
      group,
    ]),
  );
  const bindings = new Map<string, [string, string]>();
  for (const [, widget, variable, key] of load.matchAll(
    /_wcw->(\w+)->(?:setChecked|setValue|findText)\((\w+)\.readEntry\("([^"]+)"/g,
  )) {
    const group = groups.get(variable);
    if (group && schema.properties[group]?.properties[key]) bindings.set(widget, [group, key]);
  }
  for (const [widget, description] of widgetLabels(ui, name => (bindings.has(name) ? name : undefined))) {
    const [group, key] = bindings.get(widget) as [string, string];
    const target = schema.properties[group].properties[key];
    if (!target.description) target.description = description;
  }
}

// Adds the entries of one file to `groups`, a Map of group to Map of key to schema.
function addGroups(groups: Map<string, Map<string, Schema>>, root: Element, labels = new Map<string, string>()): void {
  for (const group of root.find('group')) {
    // A nested group is written `[Parent][Child]`.
    const id = [group.attributes.parentGroupName, group.attributes.name].filter(Boolean).join('][');
    // `$(…)` stands for one group per screen, rule, script…: not knowable here.
    if (!id || id.includes('$(')) continue;
    for (const entry of group.find('entry')) {
      const key = entry.attributes.key || entry.attributes.name;
      if (!key || key.includes('$(')) continue;
      if (!groups.has(id)) groups.set(id, new Map());
      const keys = groups.get(id) as Map<string, Schema>;
      const schema = property(entry);
      const description = labels.get((entry.attributes.name || key).toLowerCase());
      if (!schema.description && description) schema.description = description;
      keys.set(key, merge(keys.get(key), schema));
    }
  }
}

function rcSchema(name: string, groups: Map<string, Map<string, Schema>>): Schema {
  const schema: Schema = { $schema: DIALECT, title: name, type: 'object', properties: {} };
  for (const [id, keys] of groups) {
    const node = group(schema, id.split(']['));
    for (const [key, value] of keys) node.properties[key] = value;
  }
  return schema;
}

interface Source {
  // `repository/path`.
  file: string;
  text: string;
}

// Returns { rcName: schema }.
export function convert(sources: Source[]): Record<string, Schema> {
  const found = new Map<string, Map<string, Map<string, Schema>>>();
  const configs = sources
    .filter(source => source.file.endsWith('.kcfg'))
    .map(({ file, text }) => ({ file, xml: parse(text) }));
  const ui = sources
    .filter(source => /\.(ui|qml)$/.test(source.file))
    .map(({ file, text }) => ({
      directory: file.endsWith('.qml') ? path.posix.dirname(file).replace(/\/ui$/, '') : path.posix.dirname(file),
      labels: file.endsWith('.qml') ? qmlLabels(text) : widgetLabels(text),
    }));
  for (const { file, xml } of configs) {
    const target = xml.first('kcfgfile');
    if (!target || target.attributes.stateConfig === 'true') continue;
    const name = rcName(target, file);
    if (name === undefined || !Object.hasOwn(FILES, name)) continue;
    const directory = path.posix.dirname(file);
    const siblings = configs.filter(config => path.posix.dirname(config.file) === directory);
    const entryCounts = new Map<string, number>();
    for (const sibling of siblings)
      for (const entry of sibling.xml.find('entry')) {
        const entryName = (entry.attributes.name || entry.attributes.key || '').toLowerCase();
        entryCounts.set(entryName, (entryCounts.get(entryName) || 0) + 1);
      }
    const labels = new Map<string, string>();
    for (const page of ui.filter(page => page.directory === directory)) {
      for (const [entry, label] of page.labels)
        if (entryCounts.get(entry.toLowerCase()) === 1) labels.set(entry.toLowerCase(), label);
    }
    if (!found.has(name)) found.set(name, new Map());
    addGroups(found.get(name) as Map<string, Map<string, Schema>>, xml, labels);
  }
  return Object.fromEntries([...found].map(([name, groups]) => [name, rcSchema(name, groups)]));
}

// A version tag such as `v6.4.0`, as [6, 4, 0]. Betas and release candidates are numbered x.y.80 and up (Plasma, Gear).
const versioning: Versioning<number[]> = {
  parse: tag =>
    tag
      .match(/^v(\d+)\.(\d+)\.(\d+)$/)
      ?.slice(1)
      .map(Number),
  prerelease: ([, minor, patch]) => patch >= 80 || minor >= 80,
  compare: (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
};

const kde = (repository: string) => `KDE/${repository}`;

// The names of the tags that are versions, newest first.
async function versionTags(repository: string): Promise<string[]> {
  const names = (await github<{ name: string }[]>(`${kde(repository)}/tags?per_page=100`)).map(tag => tag.name);
  return ordered(names, versioning).map(({ tag }) => tag);
}

const dateOf = async (repository: string, tag: string) =>
  Date.parse(
    (await github<{ commit: { committer: { date: string } } }>(`${kde(repository)}/commits/${tag}`)).commit.committer
      .date,
  );

// The tag of a repository that goes with a Plasma version, released at `until`.
async function releaseOf(repository: string, version: string, until: number): Promise<string> {
  if (repository === PLASMA) return version;
  const all = await versionTags(repository);
  // Plasma repositories share the version.
  if (all.includes(version)) return version;
  for (const tag of all) {
    if (!versioning.prerelease(versioning.parse(tag) as number[]) && (await dateOf(repository, tag)) <= until)
      return tag;
  }
  throw new Error(`No release of ${repository} for Plasma ${version}`);
}

// The kcfg files of a repository at a tag, tests left out.
async function kcfgSources(context: Context, repository: string, tag: string): Promise<Source[]> {
  const kcfg = (file: string) => file.endsWith('.kcfg') && !/(^|\/)(auto)?tests?\//.test(file);
  const files = await context.tree(kcfg, { repository: kde(repository), ref: tag });
  const directories = new Set(
    [...files]
      .filter(([, text]) => {
        const target = parse(text).first('kcfgfile');
        return target && (target.attributes.arg === 'true' || Object.hasOwn(FILES, target.attributes.name));
      })
      .map(([file]) => path.posix.dirname(file)),
  );
  if (directories.size) {
    const ui = await context.tree(
      file =>
        (file.endsWith('.ui') && directories.has(path.posix.dirname(file))) ||
        (file.endsWith('.qml') && directories.has(path.posix.dirname(file).replace(/\/ui$/, ''))),
      {
        repository: kde(repository),
        ref: tag,
      },
    );
    for (const [file, text] of ui) files.set(file, text);
  }
  return [...files].map(([file, text]) => ({ file: `${repository}/${file}`, text }));
}

// `repository/path`, or `repository@tag/path`.
const PINNED_PATH = /^([^/@]+)(?:@([^/]+))?\/(.*)$/;

// The text of each file the hand-declared keys are read from, at its repository's release or at the tag its name
// pins, as in `kio@v5.116.0/src/gui/openurljob.cpp`.
async function declaringTexts(
  releases: Record<string, string>,
  download: (url: string) => Promise<string>,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const file of new Set([
    ...DECLARED.map(entry => entry[4]),
    WALLPAPER,
    DEVICE,
    ...DEVICE_UI,
    REGION_MODEL,
    WALLET_UI,
    WALLET_CONFIG,
    TERMINAL_UI,
    SOUND_UI,
    SOUND_META,
  ])) {
    const [, repository, pinned, rest] = file.match(PINNED_PATH) as RegExpMatchArray;
    const url = `https://raw.githubusercontent.com/${kde(repository)}/${pinned || releases[repository]}/${rest}`;
    try {
      texts.set(file, await download(url));
    } catch (error) {
      if (
        !(
          DEVICE_UI.includes(file) ||
          [REGION_MODEL, WALLET_UI, WALLET_CONFIG, TERMINAL_UI, SOUND_UI, SOUND_META].includes(file)
        ) ||
        !(error instanceof Error) ||
        !error.message.startsWith('404 ')
      )
        throw error;
    }
  }
  return texts;
}

const generator = defineGenerator({
  app: 'kde',
  repository: kde(PLASMA),
  versions: tags(kde(PLASMA), versioning, {
    // Older branches get patch releases after newer ones start, so a single old tag does not end the search.
    stale: 6,
  }),
  sources: {},
  async convert(_, context) {
    const { release, download } = context;
    const until = await dateOf(PLASMA, release.version);
    const releases: Record<string, string> = {};
    const sources: Source[] = [];
    for (const repository of REPOSITORIES) {
      const tag = await releaseOf(repository, release.version, until);
      releases[repository] = tag;
      sources.push(...(await kcfgSources(context, repository, tag)));
    }
    const texts = await declaringTexts(releases, download);
    const schemas = declare(
      convert(sources),
      file => texts.get(file) as string,
      deviceLabels(DEVICE_UI.map(file => texts.get(file) || '')),
    );
    const region = sources.find(source => source.file.endsWith('/regionandlangsettingsbase.kcfg'));
    if (region && schemas['plasma-localerc'] && texts.has(REGION_MODEL))
      localeDescriptions(schemas['plasma-localerc'], region.text, texts.get(REGION_MODEL) as string);
    if (schemas.kwalletrc && texts.has(WALLET_UI) && texts.has(WALLET_CONFIG))
      walletDescriptions(schemas.kwalletrc, texts.get(WALLET_CONFIG) as string, texts.get(WALLET_UI) as string);
    if (schemas.kdeglobals)
      globalsDescriptions(
        schemas.kdeglobals,
        texts.get(TERMINAL_UI) || '',
        texts.get(SOUND_UI) || '',
        texts.get(SOUND_META) || '',
      );
    return {
      schemas: Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, undocumented(schema)])),
      details: { releases },
    };
  },
  // Keys in groups of any depth. kwalletrc has a kcfg only in newer releases.
  expect: Object.fromEntries(
    Object.entries(FILES).map(([name, total]) => [name, { keys: 0, total, optional: name === 'kwalletrc' }]),
  ),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
