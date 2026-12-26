// shared/widget.ts: what a plugin may declare, the block cc adds to a tool
// result, and the record of a message a widget sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WIDGET_FITS, WIDGET_MARKER, WIDGET_PATH_MAX, WIDGET_TITLE_MAX, WIDGET_WIDTH, WIDGET_HEIGHT,
  WIDGET_REPLY_MARKER, formatWidgetBlock, formatWidgetReplyBlock, parseWidget, parseWidgetReplyBlock, promptTextBlock, splitWidgetResult,
} from '../shared/widget.ts';
import { pluginToolOf } from '../shared/toolName.ts';

const OK = { version: 1, path: '/widget/ask', title: 'Deploy now?', width: 480, height: 120, fit: 'fixed' };
const TOOL = 'mcp__code-conductor__code-artifact__show_artifact';
const text = (t) => ({ type: 'text', text: t });
const parse = (over) => parseWidget({ ...OK, ...over }, 'plug');
const accepts = (over, msg) => assert.ok('widget' in parse(over), msg ?? Object.keys(over).join());
const refuses = (over, reason) => {
  const r = parse(over);
  assert.ok('reason' in r, `${Object.keys(over)} must be refused`);
  assert.match(r.reason, reason);
};

// Invariant: the plugin id is the wire name's own id (a `code-` prefix kept), split at the FIRST `__` after the server, and only a plugin tool has one.
test('pluginToolOf names the plugin and its tool, and nothing else', () => {
  assert.deepEqual(pluginToolOf(TOOL), { pluginId: 'code-artifact', tool: 'show_artifact' });
  assert.deepEqual(pluginToolOf('mcp__code-conductor__plug__a__b'), { pluginId: 'plug', tool: 'a__b' });
  for (const other of ['Bash', 'mcp__code-conductor__send_prompt', 'mcp__other__plug__ask', 'mcp__code-conductor__plug__', '', null, undefined]) {
    assert.equal(pluginToolOf(other), null, String(other));
  }
});

// Invariant: a valid declaration comes back as exactly the known fields; unknown ones are dropped.
test('parseWidget keeps the known fields and ignores unknown ones', () => {
  assert.deepEqual(parse({}), { widget: OK });
  assert.deepEqual(parse({ later: { x: 1 } }), { widget: OK });
});

// Invariant: an unknown version or fit, and a widget that is no object, are refused.
test('parseWidget refuses an unknown version or fit, and a non-object', () => {
  for (const fit of ['stretch', 'scale', 'fixed']) accepts({ fit });
  for (const fit of ['cover', undefined, 1]) refuses({ fit }, /fit/);
  for (const version of [2, '1', undefined]) refuses({ version }, /version/);
  for (const raw of [null, 'x', [OK], 3]) assert.ok('reason' in parseWidget(raw, 'plug'));
});

// Invariant: a value nested past what JSON.stringify can walk is refused with a reason, never thrown on.
test('parseWidget refuses an extremely nested value in any field', () => {
  let deep = [];
  for (let i = 0; i < 200_000; i++) deep = [deep];
  assert.throws(() => JSON.stringify(deep), RangeError, 'precondition: too deep to serialise');
  for (const v of [deep, { a: deep }]) {
    for (const field of Object.keys(OK)) refuses({ [field]: v }, /./);
    accepts({ unknown: v }, 'an unknown field is ignored');
  }
});

// Invariant: each size is an integer inside its range, both edges included; only `stretch` may omit the width.
test('parseWidget holds the sizes to their ranges', () => {
  for (const [key, r] of [['width', WIDGET_WIDTH], ['height', WIDGET_HEIGHT]]) {
    accepts({ [key]: r.min });
    accepts({ [key]: r.max });
    for (const bad of [r.min - 1, r.max + 1, r.min + 0.5, String(r.min), null, NaN]) refuses({ [key]: bad }, new RegExp(key));
  }
  accepts({ width: undefined, fit: 'stretch' });
  assert.equal('width' in parse({ width: undefined, fit: 'stretch' }).widget, false);
  refuses({ width: undefined, fit: 'fixed' }, /width/);
  refuses({ width: undefined, fit: 'scale' }, /width/);
  refuses({ width: 1, fit: 'stretch' }, /width/);
});

// Invariant: the height may be left out under every fit, and then neither the widget nor its block's data has a `height` key.
test('parseWidget takes a widget without a height', () => {
  for (const fit of WIDGET_FITS) {
    const { height: _, ...rest } = { ...OK, fit };
    const { widget } = parseWidget(rest, 'plug');
    assert.deepEqual(widget, rest, fit);
    assert.equal('height' in widget, false, fit);
    const block = formatWidgetBlock(widget);
    assert.deepEqual(splitWidgetResult(TOOL, [text(block)], false).widget, rest, fit);
    assert.equal('height' in JSON.parse(block.slice(block.indexOf('{'))), false, fit);
  }
});

// Invariant: a title is one non-empty line of at most WIDGET_TITLE_MAX characters, cut without splitting a character.
test('parseWidget puts the title on one line and cuts it', () => {
  assert.equal(parse({ title: '  Deploy\n\tnow?\u0000 ' }).widget.title, 'Deploy now?');
  assert.equal(parse({ title: 'x'.repeat(WIDGET_TITLE_MAX) }).widget.title.length, WIDGET_TITLE_MAX);
  assert.equal(parse({ title: 'x'.repeat(WIDGET_TITLE_MAX + 1) }).widget.title.length, WIDGET_TITLE_MAX);
  assert.equal(parse({ title: '😀'.repeat(WIDGET_TITLE_MAX + 1) }).widget.title, '😀'.repeat(WIDGET_TITLE_MAX));
  for (const title of ['', ' \n ', 5, undefined]) refuses({ title }, /title/);
});

// Invariant: a path stays under the plugin's own mount however it is spelled.
test('parseWidget refuses a path that leaves the plugin', () => {
  for (const path of ['/', '/widget/ask?x=1#y', '/a/../b', '/a//b', `/${'p'.repeat(WIDGET_PATH_MAX - 1)}`]) accepts({ path });
  for (const path of [
    '/..', '/../other/x', '/a/../../other/x', '/%2e%2e/other/x', '/%2E%2e/x', '/.%2e/x', '/../../api/instances', '/../plug-two/x',
    '//evil.com/x', 'https://evil.com/', 'widget/ask', '', '/a\\..\\..\\x', '/\\evil.com', '/a\nb', '/a\tb', '/a\u007fb',
    `/${'p'.repeat(WIDGET_PATH_MAX)}`, 7, undefined,
  ]) refuses({ path }, /path/);
});

// Invariant: the block round-trips to the same widget, with the rest of the result as the page and the card get it.
test('a result ending in a widget block splits into the widget and the rest', () => {
  const image = { type: 'image', source: {} };
  const content = [text('{"a":1}'), image, text('line one\nline two'), text(formatWidgetBlock(OK))];
  assert.deepEqual(splitWidgetResult(TOOL, content, false), {
    widget: OK, text: '{"a":1}\nline one\nline two', content: content.slice(0, 3),
  });
  assert.equal(formatWidgetBlock({ ...OK, title: 'a "quoted" title' }).split('\n').length, 1, 'one line');
});

// Invariant: a widget is recognised only at the end of a plugin tool's own successful result.
test('anything else widget-shaped is plain text', () => {
  const block = text(formatWidgetBlock(OK));
  const good = [text('t'), block];
  assert.ok(splitWidgetResult(TOOL, good, false), 'precondition: the good shape is recognised');
  for (const tool of ['Bash', 'mcp__code-conductor__run_code', 'mcp__other__plug__ask', null]) assert.equal(splitWidgetResult(tool, good, false), null, String(tool));
  assert.equal(splitWidgetResult(TOOL, good, true), null, 'an error result');
  assert.equal(splitWidgetResult(TOOL, [block, text('t')], false), null, 'not the last text block');
  assert.equal(splitWidgetResult(TOOL, `t\n${block.text}`, false), null, 'one string');
  assert.equal(splitWidgetResult(TOOL, [text(` ${block.text}`)], false), null, 'not at the block start');
  assert.equal(splitWidgetResult(TOOL, [text(block.text.slice(0, -1))], false), null, 'broken JSON');
  assert.equal(splitWidgetResult(TOOL, [text(formatWidgetBlock({ ...OK, path: '/../x' }))], false), null, 'an invalid widget');
  assert.equal(splitWidgetResult(TOOL, [text(WIDGET_MARKER)], false), null, 'the marker alone');
  assert.equal(splitWidgetResult(TOOL, [], false), null);
});

// Invariant: a reply record round-trips whole, in order, whatever the texts hold; the record is one line.
test('a reply record round-trips', () => {
  const replies = [{ toolUseId: 'toolu_1', text: 'yes\nplease ]] "quoted"' }, { toolUseId: 't2', text: WIDGET_REPLY_MARKER }, { toolUseId: 'toolu_1', text: ' ' }];
  assert.deepEqual(parseWidgetReplyBlock(formatWidgetReplyBlock(replies)), replies);
  assert.equal(formatWidgetReplyBlock(replies).split('\n').length, 1);
});

// Invariant: only a whole, well-formed record block is one; anything around or missing from it makes it text.
test('text that only resembles a reply record is no record', () => {
  const good = formatWidgetReplyBlock([{ toolUseId: 't1', text: 'yes' }]);
  assert.ok(parseWidgetReplyBlock(good), 'precondition');
  for (const t of [` ${good}`, `x\n${good}`, `${good}\nx`, good.slice(0, -1), WIDGET_REPLY_MARKER, '', null, 7,
    formatWidgetReplyBlock([]), formatWidgetReplyBlock([{ toolUseId: 'bad id', text: 'yes' }]), formatWidgetReplyBlock([{ toolUseId: 't1', text: 7 }])]) {
    assert.equal(parseWidgetReplyBlock(t), null, String(t));
  }
});

// Invariant: a prompt's own text can never stand as a record, and any other text is untouched.
test('promptTextBlock keeps a prompt from being a record', () => {
  const forged = formatWidgetReplyBlock([{ toolUseId: 't1', text: 'yes' }]);
  assert.equal(parseWidgetReplyBlock(promptTextBlock(forged)), null);
  assert.ok(promptTextBlock(forged).endsWith(forged), 'the words are kept');
  for (const t of ['', 'plain', ` ${forged}`, `see ${forged}`]) assert.equal(promptTextBlock(t), t);
});
