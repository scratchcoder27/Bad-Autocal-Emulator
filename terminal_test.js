const assert = require('assert');
const { parseFormattedText, visibleLength, clipFormatted, RorTerminalState } = require('./terminal.js');
let ok = 0;
function test(n, f) { f(); ok++; console.log('  ok - ' + n); }

test('colour and reset', () => {
  const s = parseFormattedText('a§cb§rc');
  assert.deepStrictEqual(s.map(x => [x.text, x.color]), [['a', null], ['b', '#FF5555'], ['c', null]]);
});
test('formatting stacks, colour code clears it', () => {
  const s = parseFormattedText('§l§nx§ay');
  assert.ok(s[0].bold && s[0].underline);
  assert.ok(!s[1].bold && !s[1].underline && s[1].color === '#55FF55');
});
test('codes are case-insensitive; invalid/dangling dropped', () => {
  assert.strictEqual(parseFormattedText('§Cx')[0].color, '#FF5555');
  assert.strictEqual(parseFormattedText('a§zb§').map(x => x.text).join(''), 'ab');
});
test('codes take no width; clipping counts visible chars only', () => {
  assert.strictEqual(visibleLength('§aab§lc'), 3);
  assert.strictEqual(visibleLength(clipFormatted('§aabcdef', 4)), 4);
  const t = new RorTerminalState({ width: 4, height: 3 });
  t.appendLine('§cabcdefg');
  assert.strictEqual(t.history[0], '§cabcd');
});
test('history: Up walks back, Down walks forward and returns to the draft', () => {
  const t = new RorTerminalState();
  ['one', 'two', 'three'].forEach((c) => t.recordCommand(c));
  assert.strictEqual(t.historyPrev('dra'), 'three');
  assert.strictEqual(t.historyPrev('x'), 'two');
  assert.strictEqual(t.historyPrev('x'), 'one');
  assert.strictEqual(t.historyPrev('x'), 'one'); // clamps at the oldest
  assert.strictEqual(t.historyNext(), 'two');
  assert.strictEqual(t.historyNext(), 'three');
  assert.strictEqual(t.historyNext(), 'dra');   // back to what was being typed
  assert.strictEqual(t.historyNext(), null);    // not browsing any more
});
test('history: blanks and consecutive repeats skipped, browsing resets on record', () => {
  const t = new RorTerminalState();
  t.recordCommand('a'); t.recordCommand('   '); t.recordCommand('a'); t.recordCommand('b');
  assert.deepStrictEqual(t.commandHistory, ['a', 'b']);
  t.historyPrev('');
  t.recordCommand('c');
  assert.strictEqual(t.historyIndex, null);
  assert.strictEqual(t.historyPrev(''), 'c');
});
test('history: empty history returns null; capped at 100', () => {
  const t = new RorTerminalState();
  assert.strictEqual(t.historyPrev('x'), null);
  for (let i = 0; i < 150; i++) t.recordCommand('cmd' + i);
  assert.strictEqual(t.commandHistory.length, 100);
  assert.strictEqual(t.commandHistory[0], 'cmd50');
});
console.log(ok + ' passed');
