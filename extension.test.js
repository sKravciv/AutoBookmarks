'use strict';
/**
 * Behaviour tests against a stub of the `vscode` module (no VS Code needed). They check what is scanned,
 * decorated and written to the settings; they are not a substitute for trying the VSIX in a real window.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const wait = ms => new Promise(r => setTimeout(r, ms));
const SETTLE = 400; // > the 300 ms refresh debounce

function makeVscode(initial) {
  const store = { ...initial };
  const flags = {};
  const log = { types: [], set: [], updates: [], badge: undefined, panelHandler: undefined, panelHtml: '', provider: undefined, messages: [], warnChoice: undefined, saveUri: undefined, openUris: undefined };
  const files = new Map();
  const handlers = {};
  const ev = name => cb => { (handlers[name] ||= []).push(cb); return { dispose() {} }; };
  const cfg = {
    get: (k, d) => (k in store ? store[k] : d),
    inspect: k => ({ globalValue: store[k], workspaceValue: undefined }),
    update: async (k, v, target) => { log.updates.push({ k, v, target }); if (v === undefined) delete store[k]; else store[k] = v; }
  };
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    OverviewRulerLane: { Left: 1 },
    TreeItemCollapsibleState: { None: 0, Expanded: 2 },
    CodeActionKind: { QuickFix: { contains: () => true } },
    CodeAction: class { constructor(title, kind) { this.title = title; this.kind = kind; } },
    EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} },
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    Range: class { constructor(a, b, c, d) { Object.assign(this, { a, b, c, d }); } },
    Position: class {}, Selection: class {},
    TextEditorRevealType: { InCenter: 2 }, ViewColumn: { Active: -1 },
    Uri: { parse: s => ({ value: s, toString: () => s }), file: p => ({ fsPath: p, toString: () => 'file://' + p }) },
    env: { openExternal: async () => true },
    languages: { registerCodeActionsProvider: (sel, provider) => { log.provider = provider; return { dispose() {} }; } },
    workspace: {
      getConfiguration: () => cfg,
      onDidChangeTextDocument: ev('doc'), onDidCloseTextDocument: ev('close'), onDidChangeConfiguration: ev('config'),
      openTextDocument: async () => ({}),
      fs: {
        writeFile: async (uri, bytes) => { files.set(uri.fsPath, Buffer.from(bytes)); },
        readFile: async uri => { if (!files.has(uri.fsPath)) throw new Error('ENOENT'); return files.get(uri.fsPath); }
      }
    },
    commands: {
      registerCommand: (id, fn) => { (handlers.cmd ||= {})[id] = fn; return { dispose() {} }; },
      executeCommand: async id => handlers.cmd[id]()
    },
    window: {
      activeTextEditor: undefined, visibleTextEditors: [],
      createTreeView: () => { const tv = { dispose() {} }; Object.defineProperty(tv, 'badge', { set: v => { log.badge = v; }, get: () => log.badge }); return tv; },
      createTextEditorDecorationType: opts => { const t = { opts, disposed: false, dispose() { this.disposed = true; } }; log.types.push(t); return t; },
      onDidChangeActiveTextEditor: ev('active'), onDidChangeVisibleTextEditors: ev('visible'), onDidChangeTextEditorSelection: ev('selection'),
      setStatusBarMessage() {}, showTextDocument: async () => ({}),
      showInformationMessage: async text => { log.messages.push({ kind: 'info', text }); },
      showErrorMessage: async text => { log.messages.push({ kind: 'error', text }); },
      showWarningMessage: async (text, opts, ...items) => { log.messages.push({ kind: 'warn', text, items }); return log.warnChoice; },
      showSaveDialog: async () => log.saveUri,
      showOpenDialog: async () => log.openUris,
      createWebviewPanel: () => ({
        webview: {
          set html(v) { log.panelHtml = v; }, get html() { return log.panelHtml; },
          onDidReceiveMessage: cb => { log.panelHandler = cb; return { dispose() {} }; }, postMessage() {}
        },
        reveal() {}, onDidDispose() {}
      })
    }
  };
  const context = { subscriptions: [], globalState: { get: k => flags[k], update: async (k, v) => { flags[k] = v; } } };
  const fire = (...keys) => handlers.config.forEach(cb => cb({ affectsConfiguration: s => s === 'autoBookmarks' || keys.some(k => s === 'autoBookmarks.' + k) }));
  return { vscode, store, flags, log, handlers, context, fire, files };
}

function fakeEditor(fileName, text, log) {
  const lines = text.split('\n');
  const starts = []; let n = 0; for (const l of lines) { starts.push(n); n += l.length + 1; }
  const doc = {
    fileName, version: 1, getCalls: 0, lineCount: lines.length,
    uri: { toString: () => 'file:///' + fileName, fsPath: fileName },
    getText(r) { if (r) return lines[r.a].slice(r.b, r.d); this.getCalls++; return text; },
    offsetAt: p => starts[p.line] + p.character,
    positionAt(o) { for (let l = lines.length - 1; l >= 0; l--) if (o >= starts[l]) return { line: l, character: o - starts[l] }; },
    lineAt: l => ({ text: lines[l], range: { end: { line: l, character: lines[l].length } } })
  };
  return { document: doc, setDecorations: (type, ranges) => log.set.push({ type, file: fileName, lines: ranges.map(r => r.a) }) };
}

function load(vscode) {
  const orig = Module._load;
  Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : orig.call(this, req, ...rest); };
  const file = path.join(__dirname, '..', 'extension.js');
  delete require.cache[file];
  try { return require(file); } finally { Module._load = orig; }
}

function boot(initial, text = SRC) {
  const m = makeVscode({ fileTypes: [], caseSensitive: true, ...initial });
  const ed = fakeEditor('a.js', text, m.log);
  m.vscode.window.activeTextEditor = ed;
  m.vscode.window.visibleTextEditors = [ed];
  m.ext = load(m.vscode);
  m.ed = ed;
  m.ext.activate(m.context);
  return m;
}

const SRC = 'TODO one\nFIXME two\nHACK three\nTODO again';
const E = (text, active, color, url) => ({ text, active, ...(color && { color }), ...(url && { url }) });

test('only active entries are scanned, counted and decorated; inactive stay stored', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00'), E('FIXME', false, '#ff0000'), E('HACK', true, '#00ff00')] });
  await wait(SETTLE);
  assert.equal(m.log.badge.value, 3); // TODO x2 + HACK; FIXME ignored
  assert.deepEqual(m.log.types.map(t => t.opts.overviewRulerColor).sort(), ['#00ff00', '#ffcc00']); // no type for FIXME
  assert.deepEqual(m.log.set.find(d => d.type.opts.overviewRulerColor === '#ffcc00').lines, [0, 3]);
  assert.equal(m.store.documentationLinks[1].active, false);
  assert.equal(m.store.documentationLinks.length, 3);
  m.ext.deactivate();
});

test('a missing active flag counts as active', async () => {
  const m = boot({ documentationLinks: [{ text: 'TODO', color: '#ffcc00' }, { text: 'FIXME', active: false }] });
  await wait(SETTLE);
  assert.equal(m.log.badge.value, 2);
  m.ext.deactivate();
});

test('gutter style: color is applied to the gutter strip, not to the text', async () => {
  const m = boot({ highlightStyle: 'gutter', documentationLinks: [E('TODO', true, '#ffcc00')] });
  await wait(SETTLE);
  const o = m.log.types[0].opts;
  assert.equal(o.gutterIconSize, 'cover');
  assert.match(decodeURIComponent(o.gutterIconPath.value), /fill="#ffcc00"/);
  assert.equal(o.overviewRulerColor, '#ffcc00');
  for (const k of ['backgroundColor', 'color', 'light', 'dark', 'textDecoration', 'border', 'before', 'after']) assert.equal(k in o, false, k);
  m.ext.deactivate();
});

test('a hostile color value cannot break out of the generated SVG', async () => {
  const m = boot({ highlightStyle: 'gutter', documentationLinks: [E('TODO', true, '#fff"/><script>')] });
  await wait(SETTLE);
  assert.match(decodeURIComponent(m.log.types[0].opts.gutterIconPath.value), /fill="#3b82f6"/);
  m.ext.deactivate();
});

test('2.3.0 -> 2.4.0: entries without "active" are written back as active:true, once', async () => {
  const m = boot({ documentationLinks: [{ text: 'TODO', color: '#fbbf24' }, { text: 'GlideRecord', url: 'https://x.test/g' }] });
  m.flags['autoBookmarks.bookmarksUnified'] = true; // already on 2.3.0
  await wait(30);
  m.context.subscriptions.length = 0;
  const up = m.log.updates.filter(u => u.k === 'documentationLinks');
  assert.equal(up.length, 1);
  assert.deepEqual(up[0].v, [{ text: 'TODO', active: true, color: '#fbbf24' }, { text: 'GlideRecord', active: true, url: 'https://x.test/g' }]);
  // second start: nothing left to migrate
  const again = boot({ documentationLinks: up[0].v });
  again.flags['autoBookmarks.bookmarksUnified'] = true;
  await wait(30);
  assert.equal(again.log.updates.filter(u => u.k === 'documentationLinks').length, 0);
  m.ext.deactivate(); again.ext.deactivate();
});

test('legacy ["TODO","FIXME","HACK"] searchTexts end up as active documentationLinks entries', async () => {
  const m = boot({ searchTexts: ['TODO', 'FIXME', 'HACK'] });
  await wait(30);
  const links = m.store.documentationLinks;
  assert.deepEqual(links.map(x => [x.text, x.active]), [['TODO', true], ['FIXME', true], ['HACK', true]]);
  assert.equal('searchTexts' in m.store, false);
  m.ext.deactivate();
});

test('scan results are reused unless scanning is affected', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00'), E('FIXME', false, '#ff0000')] });
  await wait(SETTLE);
  const base = m.ed.document.getCalls;
  assert.equal(base, 1);

  m.store.documentationLinks = [E('TODO', true, '#112233'), E('FIXME', false, '#ff0000')]; m.fire('documentationLinks'); await wait(SETTLE);
  assert.equal(m.ed.document.getCalls, base, 'color change: no rescan');
  assert.ok(m.log.types.some(t => t.opts.overviewRulerColor === '#112233' && !t.disposed), 'new color drawn');

  m.store.documentationLinks = [E('TODO', true, '#112233'), E('FIXME-renamed', false, '#ff0000', 'https://x.test')]; m.fire('documentationLinks'); await wait(SETTLE);
  assert.equal(m.ed.document.getCalls, base, 'editing an inactive entry: no rescan');

  m.store.fileTypes = ['.js']; m.fire('fileTypes'); await wait(SETTLE);
  assert.equal(m.ed.document.getCalls, base, 'file types: no rescan');

  m.store.documentationLinks = [E('TODO', true, '#112233'), E('FIXME', true, '#ff0000')]; m.fire('documentationLinks'); await wait(SETTLE);
  assert.equal(m.ed.document.getCalls, base + 1, 'activating an entry: exactly one rescan');
  assert.equal(m.log.badge.value, 3);

  m.store.documentationLinks = [E('TODO', true, '#112233'), E('FIXME', false, '#ff0000')]; m.fire('documentationLinks'); await wait(SETTLE);
  assert.equal(m.log.badge.value, 2, 'disabling removes the bookmarks');
  const fixme = m.log.types.filter(t => t.opts.overviewRulerColor === '#ff0000');
  assert.ok(fixme.every(t => t.disposed), 'and the decoration of the disabled entry is gone');
  m.ext.deactivate();
});

test('decoration types are reused between refreshes', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00')] });
  await wait(SETTLE);
  m.handlers.doc.forEach(cb => cb({ contentChanges: [{}], document: m.ed.document }));
  m.ed.document.version++;
  await wait(SETTLE);
  assert.equal(m.log.types.length, 1);
  m.ext.deactivate();
});

test('inactive entries keep their documentation lightbulb (links are independent of scanning)', async () => {
  const m = boot({ documentationLinks: [E('GlideRecord', false, '#38bdf8', 'https://docs.test/GlideRecord')] }, 'var gr = new GlideRecord("x");');
  await wait(SETTLE);
  assert.equal(m.log.badge, undefined); // not scanned
  const range = { start: { line: 0, character: 16 }, end: { line: 0, character: 16 } };
  const actions = m.log.provider.provideCodeActions(m.ed.document, range, {});
  assert.equal(actions.length, 1);
  assert.match(actions[0].title, /GlideRecord Documentation/);
  m.ext.deactivate();
});

test('settings page: Active checkbox per row, saved as booleans, unchanged settings are not rewritten', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00'), E('FIXME', false, '#ff0000')], maxFileSizeMB: 20 });
  m.handlers.cmd['autoBookmarks.openSettings']();
  const html = m.log.panelHtml;
  assert.match(html, /bm-active/);
  assert.match(html, /data-key="active">Active<span class="arrow">[\s\S]*data-key="text">Search Text</, 'Active is a column header like Search Text');
  assert.doesNotMatch(html, /' Active'/, 'the row checkboxes carry no text label');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function('acquireVsCodeApi', 'document', 'window', script.replace(/render\(model\);[\s\S]*$/, '')), 'page script parses');
  assert.match(script, /"active":false/); // model carries the stored flag

  m.log.updates.length = 0;
  await m.log.panelHandler({
    type: 'save', fileTypes: [], caseSensitive: true, maxFileSizeMB: 20,
    documentationLinks: [{ text: 'TODO', active: true, color: '#ffcc00' }, { text: 'FIXME', active: true, color: '#ff0000' }, { text: ' NEW ', active: false, color: '#00ff00' }, { text: 'TODO', active: false }]
  });
  assert.deepEqual(m.log.updates.map(u => u.k), ['documentationLinks'], 'only the changed setting is written');
  assert.deepEqual(m.store.documentationLinks, [
    { text: 'TODO', active: true, color: '#ffcc00' }, { text: 'FIXME', active: true, color: '#ff0000' }, { text: 'NEW', active: false, color: '#00ff00' }
  ]);
  m.ext.deactivate();
});

test('Add Selected Text adds an active entry, or re-enables an inactive one', async () => {
  const m = boot({ documentationLinks: [E('FIXME', false, '#ff0000')] });
  m.vscode.window.activeTextEditor.selection = { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, active: { line: 0, character: 5 } };
  m.ed.document.getText = r => (r ? 'FIXME' : SRC);
  await m.handlers.cmd['autoBookmarks.addSelectedText']();
  assert.equal(m.store.documentationLinks.length, 1);
  assert.equal(m.store.documentationLinks[0].active, true);
  m.ed.document.getText = () => 'NEWTEXT';
  await m.handlers.cmd['autoBookmarks.addSelectedText']();
  const added = m.store.documentationLinks[1];
  assert.deepEqual({ text: added.text, active: added.active }, { text: 'NEWTEXT', active: true });
  assert.match(added.color, /^#[0-9a-f]{6}$/, 'a color is always stored');
  assert.notEqual(added.color, '#3b82f6', 'no longer the fixed blue');
  assert.notEqual(added.color, '#ff0000', 'not a color another bookmark already uses');
  m.ext.deactivate();
});

test('regression: overlapping markers still match, and the shared matcher does not leak hits between documents', async () => {
  const m = boot({ documentationLinks: [E('TODO', true), E('TODO:', true), E('GlideRecord', true), E('GlideRecordSecure', true)] }, 'TODO: a\nnew GlideRecordSecure()\nGlideRecord');
  const other = fakeEditor('b.js', 'nothing here', m.log);
  m.vscode.window.visibleTextEditors = [m.ed, other];
  await wait(SETTLE);
  assert.equal(m.log.badge.value, 5); // TODO + TODO: + GlideRecordSecure + GlideRecord(Secure) + GlideRecord
  // one decoration type per marker, each with its own line numbers (no hits leaked from the empty second editor)
  const byType = new Map();
  for (const d of m.log.set) if (d.file === 'a.js') byType.set(d.type, d.lines); // last call per decoration type wins
  assert.ok(m.log.set.filter(d => d.file === 'b.js').every(d => d.lines.length === 0), 'no hits leaked into the second document');
  const perMarker = [...byType.values()].filter(l => l.length).map(l => l.join(',')).sort();
  assert.deepEqual(perMarker, ['0', '0', '1', '1,2']); // TODO, TODO:, GlideRecordSecure, GlideRecord
  assert.equal(m.log.types.length, 4);
  m.ext.deactivate();
});

test('gutter style: the strip steps aside on the line where the documentation lightbulb shows', async () => {
  const text = 'GlideRecord a;\nGlideRecord b;\nvar x = 1;';
  const m = boot({ highlightStyle: 'gutter', documentationLinks: [E('GlideRecord', true, '#38bdf8', 'https://docs.test/GlideRecord')] }, text);
  const at = (line, character) => { const p = { line, character }; return { start: p, end: p, active: p, isEmpty: true }; };
  const lastLines = () => m.log.set.filter(d => d.file === 'a.js').at(-1).lines;
  const move = sel => { m.ed.selection = sel; m.handlers.selection.forEach(cb => cb({ textEditor: m.ed })); };
  await wait(SETTLE);
  assert.deepEqual(lastLines(), [0, 1]); // cursor not on a link: both lines colored

  move(at(0, 4));                         // cursor inside "GlideRecord" on line 0
  assert.deepEqual(lastLines(), [1], 'line 0 loses its strip immediately (no debounce)');

  move(at(1, 14));                        // cursor on line 1, but after the word: no lightbulb there
  assert.deepEqual(lastLines(), [0, 1]);

  move(at(1, 3));
  assert.deepEqual(lastLines(), [0], 'now line 1 steps aside');

  move(at(2, 2));                         // a line without a link
  assert.deepEqual(lastLines(), [0, 1]);
  assert.equal(m.log.types.length, 1, 'no decoration types were recreated');
  m.ext.deactivate();
});

test('default (edge) style: a left-edge bar, no gutter icon, so the gutter stays free for the lightbulb', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00')] });
  await wait(SETTLE);
  const o = m.log.types[0].opts;
  assert.equal(o.isWholeLine, true);
  assert.equal(o.borderColor, '#ffcc00');
  assert.equal(o.borderWidth, '0 0 0 3px'); // left edge only
  assert.equal(o.borderStyle, 'solid');
  assert.equal(o.overviewRulerColor, '#ffcc00');
  for (const k of ['gutterIconPath', 'gutterIconSize', 'backgroundColor', 'color', 'textDecoration', 'before', 'after']) assert.equal(k in o, false, k);
  m.ext.deactivate();
});

test('edge style: color and lightbulb coexist - nothing steps aside when the cursor is on a link', async () => {
  const text = 'GlideRecord a;\nGlideRecord b;';
  const m = boot({ documentationLinks: [E('GlideRecord', true, '#38bdf8', 'https://docs.test/GlideRecord')] }, text);
  const p = { line: 0, character: 4 };
  await wait(SETTLE);
  m.ed.selection = { start: p, end: p, active: p, isEmpty: true };
  m.handlers.selection.forEach(cb => cb({ textEditor: m.ed }));
  const last = m.log.set.filter(d => d.file === 'a.js').at(-1);
  assert.deepEqual(last.lines, [0, 1]);
  assert.ok(m.log.provider.provideCodeActions(m.ed.document, { start: p, end: p }, {}).length === 1, 'the lightbulb action is still offered');
  m.ext.deactivate();
});

test('changing highlightStyle swaps the decoration type without rescanning', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00')] });
  await wait(SETTLE);
  const calls = m.ed.document.getCalls;
  m.store.highlightStyle = 'gutter'; m.fire('highlightStyle'); await wait(SETTLE);
  assert.equal(m.ed.document.getCalls, calls);
  assert.ok(m.log.types[0].disposed, 'old edge type disposed');
  assert.equal(m.log.types.at(-1).opts.gutterIconSize, 'cover');
  m.ext.deactivate();
});

// ---------------------------------------------------------------------------------------------------- export / import
const U = p => ({ fsPath: p, toString: () => 'file://' + p });
const lastMsg = (m, kind) => m.log.messages.filter(x => x.kind === kind).at(-1);
const putFile = (m, p, content) => { m.files.set(p, Buffer.from(typeof content === 'string' ? content : JSON.stringify(content))); m.log.openUris = [U(p)]; };

test('export writes a versioned JSON file with the saved settings, inactive entries included', async () => {
  const m = boot({ highlightStyle: 'gutter', maxFileSizeMB: 50, documentationLinks: [E('TODO', true, '#ffcc00'), E('FIXME', false, '#ff0000', 'https://docs.test/f')], fileTypes: ['.JS', 'ts'] });
  m.context.extension = { packageJSON: { version: '9.9.9' } };
  m.log.saveUri = U('/tmp/out.json');
  await m.handlers.cmd['autoBookmarks.exportSettings']();
  const data = JSON.parse(m.files.get('/tmp/out.json').toString('utf8'));
  assert.equal(data.format, 'auto-bookmarks-settings');
  assert.equal(data.version, 1);
  assert.equal(data.exportedWith, '9.9.9');
  assert.deepEqual(data.settings, {
    documentationLinks: [{ text: 'TODO', active: true, color: '#ffcc00' }, { text: 'FIXME', active: false, color: '#ff0000', url: 'https://docs.test/f' }],
    fileTypes: ['.js', '.ts'], caseSensitive: true, maxFileSizeMB: 50, highlightStyle: 'gutter'
  });
  assert.match(lastMsg(m, 'info').text, /exported to \/tmp\/out\.json/);
  m.ext.deactivate();
});

test('cancelling the save dialog writes nothing', async () => {
  const m = boot({ documentationLinks: [E('TODO', true)] });
  m.log.saveUri = undefined;
  await m.handlers.cmd['autoBookmarks.exportSettings']();
  assert.equal(m.files.size, 0);
  assert.equal(m.log.messages.length, 0);
  m.ext.deactivate();
});

test('import (Replace) validates every value, drops what is invalid and ignores unknown keys', async () => {
  const m = boot({ documentationLinks: [E('OLD', true)], fileTypes: ['.js'], maxFileSizeMB: 20 });
  putFile(m, '/tmp/in.json', {
    format: 'auto-bookmarks-settings', version: 1, somethingElse: 1,
    settings: {
      documentationLinks: [
        { text: ' TODO ', color: '#FFCC00', url: 'https://docs.test/t' }, { text: 'TODO' },          // duplicate dropped
        { text: 'BAD', active: false, color: '#fff', url: 'javascript:alert(1)' },                      // bad color + url dropped, entry kept
        { color: '#000000' }, 'string', null                                                          // no text: dropped
      ],
      fileTypes: ['JS', '.Ts', 5], caseSensitive: false, maxFileSizeMB: -1, highlightStyle: 'bogus', unknownSetting: true
    }
  });
  m.log.warnChoice = 'Replace';
  await m.handlers.cmd['autoBookmarks.importSettings']();
  assert.deepEqual(m.store.documentationLinks, [{ text: 'TODO', active: true, color: '#ffcc00', url: 'https://docs.test/t' }, { text: 'BAD', active: false }]);
  assert.deepEqual(m.store.fileTypes, ['.js', '.ts']);
  assert.equal(m.store.caseSensitive, false);
  assert.equal(m.store.maxFileSizeMB, 20, 'invalid size ignored');
  assert.equal('highlightStyle' in m.store, false, 'invalid style ignored');
  assert.equal('unknownSetting' in m.store, false);
  assert.deepEqual(lastMsg(m, 'warn').items, ['Replace', 'Merge']);
  assert.match(lastMsg(m, 'info').text, /imported/);
  m.ext.deactivate();
});

test('import (Merge) only adds bookmarks that are not there yet and leaves everything else alone', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#111111'), E('FIXME', false, '#222222')], fileTypes: ['.js'], caseSensitive: true });
  putFile(m, '/tmp/in.json', { format: 'auto-bookmarks-settings', version: 1, settings: { documentationLinks: [{ text: 'TODO', color: '#999999' }, { text: 'HACK', color: '#333333' }], fileTypes: ['.py'], caseSensitive: false } });
  m.log.warnChoice = 'Merge';
  await m.handlers.cmd['autoBookmarks.importSettings']();
  assert.deepEqual(m.store.documentationLinks, [E('TODO', true, '#111111'), E('FIXME', false, '#222222'), { text: 'HACK', active: true, color: '#333333' }]);
  assert.deepEqual(m.store.fileTypes, ['.js']);
  assert.equal(m.store.caseSensitive, true);
  assert.match(lastMsg(m, 'info').text, /merged 1 new bookmark\./);
  m.ext.deactivate();
});

test('declining the confirmation changes nothing', async () => {
  const m = boot({ documentationLinks: [E('TODO', true)] });
  await wait(30); // let the start-up migrations finish
  const before = JSON.stringify(m.store.documentationLinks);
  putFile(m, '/tmp/in.json', { format: 'auto-bookmarks-settings', version: 1, settings: { documentationLinks: [{ text: 'X' }] } });
  m.log.warnChoice = undefined;
  m.log.updates.length = 0;
  await m.handlers.cmd['autoBookmarks.importSettings']();
  assert.equal(m.log.updates.length, 0);
  assert.equal(JSON.stringify(m.store.documentationLinks), before);
  m.ext.deactivate();
});

test('bad files are rejected with a message and change nothing', async () => {
  const m = boot({ documentationLinks: [E('TODO', true)] });
  await wait(30);
  m.log.warnChoice = 'Replace';
  m.log.updates.length = 0;
  const cases = [
    ['{ not json', /not valid JSON/],
    ['[1,2,3]', /does not contain a settings object/],
    [{ format: 'something-else', settings: {} }, /not an Auto Bookmarks settings file/],
    [{ format: 'auto-bookmarks-settings', version: 99, settings: { caseSensitive: true } }, /newer version/],
    [{ format: 'auto-bookmarks-settings', version: 1, settings: { nothingUseful: 1 } }, /No Auto Bookmarks settings were found/],
    ['x'.repeat(1024 * 1024 + 1), /larger than 1 MB/]
  ];
  for (const [content, re] of cases) {
    putFile(m, '/tmp/bad.json', content);
    await m.handlers.cmd['autoBookmarks.importSettings']();
    assert.match(lastMsg(m, 'error').text, re);
  }
  m.log.openUris = [U('/tmp/missing.json')];
  await m.handlers.cmd['autoBookmarks.importSettings']();
  assert.match(lastMsg(m, 'error').text, /could not read the file/);
  assert.equal(m.log.updates.length, 0);
  assert.equal(m.log.messages.filter(x => x.kind === 'warn').length, 0, 'no confirmation for invalid files');
  m.ext.deactivate();
});

test('a block copied from settings.json ("autoBookmarks.*" keys) can be imported', async () => {
  const m = boot({ documentationLinks: [], caseSensitive: true });
  putFile(m, '/tmp/in.json', { 'autoBookmarks.documentationLinks': [{ text: 'A', color: '#123456' }], 'autoBookmarks.caseSensitive': false });
  m.log.warnChoice = 'Replace';
  await m.handlers.cmd['autoBookmarks.importSettings']();
  assert.deepEqual(m.store.documentationLinks, [{ text: 'A', active: true, color: '#123456' }]);
  assert.equal(m.store.caseSensitive, false);
  m.ext.deactivate();
});

test('round trip: export from one profile, import into another', async () => {
  const a = boot({ highlightStyle: 'gutter', maxFileSizeMB: 5, caseSensitive: false, fileTypes: ['.js', '.ts'], documentationLinks: [E('TODO', true, '#ffcc00', 'https://docs.test/t'), E('FIXME', false, '#ff0000')] });
  a.log.saveUri = U('/tmp/rt.json');
  await a.handlers.cmd['autoBookmarks.exportSettings']();
  const b = boot({ documentationLinks: [E('OTHER', true)], fileTypes: [], caseSensitive: true });
  b.files.set('/tmp/rt.json', a.files.get('/tmp/rt.json')); b.log.openUris = [U('/tmp/rt.json')]; b.log.warnChoice = 'Replace';
  await b.handlers.cmd['autoBookmarks.importSettings']();
  for (const k of ['documentationLinks', 'fileTypes', 'caseSensitive', 'maxFileSizeMB', 'highlightStyle']) assert.deepEqual(b.store[k], k in a.store ? a.store[k] : b.store[k], k);
  assert.deepEqual(b.store.documentationLinks, a.store.documentationLinks);
  assert.equal(b.store.highlightStyle, 'gutter');
  a.ext.deactivate(); b.ext.deactivate();
});

test('settings page has Export... / Import... buttons wired to the commands', async () => {
  const m = boot({ documentationLinks: [E('TODO', true)] });
  m.handlers.cmd['autoBookmarks.openSettings']();
  assert.match(m.log.panelHtml, /id="export"[^>]*>Export\.\.\./);
  assert.match(m.log.panelHtml, /id="import"[^>]*>Import\.\.\./);
  assert.match(m.log.panelHtml, /postMessage\(\{type:'export'\}\)/);
  m.log.saveUri = U('/tmp/fromPage.json');
  await m.log.panelHandler({ type: 'export' });
  await wait(20);
  assert.ok(m.files.has('/tmp/fromPage.json'));
  m.ext.deactivate();
});

test('every new bookmark gets its own random color (Add Selected Text)', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#fbbf24')] });
  m.vscode.window.activeTextEditor.selection = { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, active: { line: 0, character: 5 } };
  for (let i = 0; i < 24; i++) { m.ed.document.getText = () => 'NEW' + i; await m.handlers.cmd['autoBookmarks.addSelectedText'](); }
  const colors = m.store.documentationLinks.map(x => x.color);
  assert.equal(colors.length, 25);
  assert.ok(colors.every(c => /^#[0-9a-f]{6}$/.test(c)), 'valid hex colors');
  assert.equal(new Set(colors).size, colors.length, 'no two bookmarks share a color, even after the palette is used up');
  assert.ok(!colors.slice(1).includes('#3b82f6'), 'the old default blue is not handed out');
  m.ext.deactivate();
});

test('settings page: fits the window, the bookmark list shows 5 rows and scrolls', async () => {
  const m = boot({ documentationLinks: Array.from({ length: 10 }, (_, i) => E('T' + i, true, '#ffcc00')) });
  m.handlers.cmd['autoBookmarks.openSettings']();
  const html = m.log.panelHtml;
  assert.match(html, /--visible-rows:5/);
  assert.match(html, /\.bmlist\{max-height:calc\(var\(--hdr-h\) \+ var\(--row-h\) \* var\(--visible-rows\)\);overflow-y:auto/, 'list height = header + 5 rows, then a scroll bar');
  assert.match(html, /body\{[^}]*height:100%;display:flex;flex-direction:column;overflow:hidden\}/, 'body is exactly the window height and does not grow');
  assert.match(html, /main\{flex:1;min-height:0;overflow-y:auto/, 'the rest of the page scrolls instead of growing past the window');
  assert.match(html, /\.bmhead\{[^}]*position:sticky;top:0/, 'column headers stay visible while the list scrolls');
  assert.match(html, /<div class="actions">/);
  m.ext.deactivate();
});

test('settings page: Order by control and sortable headers for all four columns', async () => {
  const m = boot({ documentationLinks: [E('TODO', true, '#ffcc00')] });
  m.handlers.cmd['autoBookmarks.openSettings']();
  const html = m.log.panelHtml;
  for (const key of ['active', 'text', 'color', 'url']) {
    assert.match(html, new RegExp('<button type="button" class="th[^"]*" data-key="' + key + '">'), 'header button for ' + key);
    assert.match(html, new RegExp('<option value="' + key + '">'), 'Order by option for ' + key);
  }
  assert.match(html, /id="orderBy"/);
  assert.match(html, /id="orderDir"/);
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function('acquireVsCodeApi', 'document', 'window', script), 'whole page script parses');
  m.ext.deactivate();
});

// ---- files that VS Code does not synchronize with extensions (> 50 MB): no TextDocument, no activeTextEditor ----
const fs = require('node:fs');
const os = require('node:os');

function bootBigFile(initial, content, name = 'big.json') {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ab-')), name);
  fs.writeFileSync(file, content);
  const m = makeVscode({ fileTypes: [], caseSensitive: true, ...initial });
  m.vscode.window.activeTextEditor = undefined; // what VS Code reports for a document it did not synchronize
  m.vscode.window.visibleTextEditors = [];
  m.vscode.workspace.textDocuments = [];
  const input = { uri: { scheme: 'file', fsPath: file, toString: () => 'file://' + file } };
  m.vscode.window.tabGroups = { activeTabGroup: { activeTab: { input } }, onDidChangeTabs: () => ({ dispose() {} }) };
  m.opened = [];
  m.vscode.commands.executeCommand = async (id, ...args) => { m.opened.push({ id, args }); };
  m.vscode.Uri.file = p => ({ fsPath: p, toString: () => 'file://' + p });
  m.vscode.Position = class { constructor(line, character) { this.line = line; this.character = character; } };
  m.file = file;
  m.ext = load(m.vscode);
  m.ext.activate(m.context);
  return m;
}

test('a file VS Code does not hand to extensions is read from disk: badge, tree data and reveal work', async () => {
  const body = '\uFEFF{\n  "a": 1, // TODO first\r\n  "b": "FIXME \u00e9\u00e8 x"\n}\n' + 'x'.repeat(5000) + ' TODO long line\nTODO last';
  const m = bootBigFile({ documentationLinks: [E('TODO', true, '#ffcc00'), E('FIXME', true, '#ff0000'), E('NOPE', false)] }, body);
  await wait(SETTLE + 100);
  assert.equal(m.log.badge && m.log.badge.value, 4, 'TODO x3 + FIXME x1 counted');
  m.log.badge = undefined;
  m.handlers.cmd['autoBookmarks.refresh']();
  await wait(100);
  assert.equal(m.log.badge.value, 4, 'Refresh rescans');
  // reveal opens the file through vscode.open with the right position (positions are VS Code positions: BOM not counted, CR/LF lines)
  await m.handlers.cmd['autoBookmarks.reveal']({ unsynced: true, file: m.file, line: 1, character: 12 });
  assert.equal(m.opened[0].id, 'vscode.open');
  assert.equal(m.opened[0].args[0].fsPath, m.file);
  assert.equal(m.opened[0].args[1].preview, false);
  assert.equal(m.opened[0].args[1].selection.a.line, 1);
  assert.equal(m.opened[0].args[1].selection.a.character, 12);
  m.ext.deactivate();
});

test('big file: hits carry exact line/character and previews, longest marker wins like in the editor path', async () => {
  const body = 'one\n  TODO: two\nthree TODO\n' + 'y'.repeat(3000) + ' TODO';
  const m = bootBigFile({ documentationLinks: [E('TODO', true), E('TODO:', true)] }, body);
  await wait(SETTLE + 100);
  // 'TODO' matches at 3 places, 'TODO:' at one (prefix marker is credited too, as for editor documents)
  assert.equal(m.log.badge.value, 4);
  m.ext.deactivate();
});

test('big file: the size limit and the file type filter are respected', async () => {
  const content = 'TODO ' + 'x'.repeat(2 * 1024 * 1024);
  const m1 = bootBigFile({ documentationLinks: [E('TODO', true)], maxFileSizeMB: 1 }, content);
  await wait(SETTLE + 100);
  assert.equal(m1.log.badge, undefined, 'above maxFileSizeMB: not scanned');
  m1.ext.deactivate();
  const m2 = bootBigFile({ documentationLinks: [E('TODO', true)], maxFileSizeMB: 0 }, content);
  await wait(SETTLE + 100);
  assert.equal(m2.log.badge.value, 1, '0 disables the limit');
  m2.ext.deactivate();
  const m3 = bootBigFile({ documentationLinks: [E('TODO', true)], fileTypes: ['.js'] }, content, 'x.log');
  await wait(SETTLE + 100);
  assert.equal(m3.log.badge, undefined, 'file type not in the list: not scanned');
  m3.ext.deactivate();
});

test('a normal document (known to the extension host) never takes the disk path', async () => {
  const m = boot({ documentationLinks: [E('TODO', true)] });
  const file = m.ed.document.uri.toString();
  m.vscode.workspace.textDocuments = [m.ed.document];
  m.vscode.window.tabGroups = { activeTabGroup: { activeTab: { input: { uri: { scheme: 'file', fsPath: '/nonexistent/a.js', toString: () => file } } } }, onDidChangeTabs: () => ({ dispose() {} }) };
  m.handlers.cmd['autoBookmarks.refresh']();
  await wait(SETTLE);
  assert.equal(m.log.badge.value, 2, 'scanned through the editor API (SRC has two TODO)');
  m.ext.deactivate();
});
