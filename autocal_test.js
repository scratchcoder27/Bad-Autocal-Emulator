/* autocal.test.js
 * Automated conformance tests for the AUTOCAL / MS-ES1.1 interpreter,
 * checked against the scenarios and worked examples in documentation_v1_1.md.
 * Run with: node autocal.test.js
 */
const assert = require('assert');
const { RoR } = require('./ror.js');
const { AutocalInterpreter, evaluateExpression, AutocalError, AutocalSettings } = require('./autocal.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok - ' + name);
  } catch (err) {
    failed++;
    console.log('  FAIL - ' + name);
    console.log('    ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err));
  }
}

// Each test gets a *fresh* RoR-like channel store so tests can't see each
// other's channels, but still exercises the real engine's write/commit
// semantics (additive sends, source keys, channel-tick tracking).
function freshRoR() {
  const channels = {};
  const channelLastTick = {};
  const pendingWrites = {};
  let tickCount = 0;
  return {
    write(channel, value, sourceKey) {
      if (!pendingWrites[channel]) pendingWrites[channel] = {};
      const key = sourceKey != null ? String(sourceKey) : ('__anon_' + Math.random());
      pendingWrites[channel][key] = value;
    },
    readCommitted(channel) { return channels[channel]; },
    getTick() { return tickCount; },
    getChannelTick(channel) { return channelLastTick[channel]; },
    commitTick() {
      tickCount++;
      for (const ch in pendingWrites) {
        const vals = Object.values(pendingWrites[ch]);
        if (!vals.length) continue;
        const allNumeric = vals.every((v) => v !== '' && v != null && !isNaN(Number(v)));
        channels[ch] = (allNumeric && vals.length > 1) ? vals.reduce((s, v) => s + Number(v), 0) : vals[vals.length - 1];
        channelLastTick[ch] = tickCount;
        delete pendingWrites[ch];
      }
    },
  };
}

function makeInterp(code, opts) {
  return new AutocalInterpreter(freshRoR(), Object.assign({ code }, opts || {}));
}

console.log('\n== Expression evaluator ==');

test('basic arithmetic: 4 + 5 = 9', () => {
  assert.strictEqual(evaluateExpression('4 + 5'), 9);
});

test('operator precedence: (1+2)*3 = 9', () => {
  assert.strictEqual(evaluateExpression('(1+2)*3'), 9);
});

test('division: 10 / 4 = 2.5', () => {
  assert.strictEqual(evaluateExpression('10 / 4'), 2.5);
});

test('exponent: 2 ^ 10 = 1024', () => {
  assert.strictEqual(evaluateExpression('2 ^ 10'), 1024);
});

test('unary minus: -3 + 5 = 2', () => {
  assert.strictEqual(evaluateExpression('-3 + 5'), 2);
});

test('modulo: 10 % 3 = 1', () => {
  assert.strictEqual(evaluateExpression('10 % 3'), 1);
});

test('division by zero throws', () => {
  assert.throws(() => evaluateExpression('1 / 0'), AutocalError);
});

test('malformed expression throws', () => {
  assert.throws(() => evaluateExpression('1 + '), AutocalError);
});

test('exponential notation: 3e4 = 30000', () => {
  assert.strictEqual(evaluateExpression('3e4'), 30000);
});

test('exponential notation with sign and decimal: 1.5e-2 = 0.015', () => {
  assert.ok(Math.abs(evaluateExpression('1.5e-2') - 0.015) < 1e-12);
});

test('exponential notation in an expression: 3e4 + 1 = 30001', () => {
  assert.strictEqual(evaluateExpression('3e4 + 1'), 30001);
});

test('uppercase exponent and explicit +: 2E+3 = 2000', () => {
  assert.strictEqual(evaluateExpression('2E+3'), 2000);
});

console.log('\n== "eval" doc examples ==');

test('eval 4 + 5 -> buffer "9"', () => {
  const interp = makeInterp('eval 4 + 5', { });
  interp.powerOn();
  interp.tick();
  assert.strictEqual(interp.buffer, '9');
});

test('eval $val$ / 2 with val=8 -> buffer "4"', () => {
  const interp = makeInterp('buffer 8\nsave val\neval $val$ / 2', {});
  interp.clockSpeed = 10; // run the whole thing in one go for the test
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, '4');
});

test('load + bare eval uses buffer as the expression (calc "5+2" -> "7")', () => {
  const interp = makeInterp('buffer 5+2\nsave calc\nload calc\neval', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, '7');
});

test('a variable holding exponential notation ("3e4") works in eval', () => {
  const interp = makeInterp('buffer 3e4\nsave val\neval $val$ + 1', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, '30001');
});

test('a variable holding exponential notation works in gtb/ltb comparisons too', () => {
  const interp = makeInterp('buffer 3e4\ngtb 1e5', {}); // is 100000 > 30000? yes
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'true');
});

console.log('\n== "Methods" example: lerp(a, b, i) via jmp/return convention ==');

test('lerp(4, 7, 0.6) = 5.8', () => {
  // The function body must be skipped over on first pass - real MS-ES1
  // code needs a leading jmp past any `dest`-labelled function, since dest
  // itself doesn't prevent fall-through execution.
  const code = [
    'jmp main',
    'dest lerp',
    'eval $a$ + ($b$ - $a$) * $i$',
    'save result',
    'jmp $return$',
    'dest main',
    'buffer 4',
    'save a',
    'buffer 7',
    'save b',
    'buffer 0.6',
    'save i',
    'buffer returnhere',
    'save return',
    'jmp lerp',
    'dest returnhere',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.clockSpeed = 20;
  for (let i = 0; i < 5; i++) interp.tick();
  assert.ok(Math.abs(Number(interp.vars.result) - 5.8) < 1e-9, 'result was ' + interp.vars.result);
});

console.log('\n== "Conditional Branches" doc example (gtb/jmpnot if-else) ==');

function conditionalBranchCode() {
  return [
    'buffer 4',
    'gtb $val$',
    'jmpnot else',
    'eval $val$ / 2',
    'save val',
    'jmp end',
    'dest else',
    'eval $val$ * 2',
    'save val',
    'dest end',
  ].join('\n');
}

test('val=10 (>4) takes the "divide by 2" branch -> 5', () => {
  const interp = makeInterp('buffer 10\nsave val\n' + conditionalBranchCode(), {});
  interp.powerOn();
  interp.clockSpeed = 20;
  interp.tick();
  assert.strictEqual(interp.vars.val, '5');
});

test('val=3 (<=4) takes the "multiply by 2" branch -> 6', () => {
  const interp = makeInterp('buffer 3\nsave val\n' + conditionalBranchCode(), {});
  interp.powerOn();
  interp.clockSpeed = 20;
  interp.tick();
  assert.strictEqual(interp.vars.val, '6');
});

console.log('\n== String / substring commands ==');

test('split: "cats;and;dogs" split 3 -> "dogs"', () => {
  const interp = makeInterp('buffer cats;and;dogs\nsplit 3', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'dogs');
});

test('splitcount: "cats;and;dogs;and;birds" -> 5', () => {
  const interp = makeInterp('buffer cats;and;dogs;and;birds\nsplitcount', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, '5');
});

test('length: "cats and dogs" -> 13', () => {
  const interp = makeInterp('buffer cats and dogs\nlength', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, '13');
});

test('first 4: "cats and dogs" -> "cats"', () => {
  const interp = makeInterp('buffer cats and dogs\nfirst 4', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'cats');
});

test('last 4: "cats and dogs" -> "dogs"', () => {
  const interp = makeInterp('buffer cats and dogs\nlast 4', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'dogs');
});

test('concat: first="Cats", second="dogs" -> "Cats and dogs"', () => {
  const interp = makeInterp('buffer Cats\nsave first\nbuffer dogs\nsave second\nconcat $first$ and $second$', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'Cats and dogs');
});

console.log('\n== round / floor / ceil ==');

test('rounddown 4.2 -> 4, 4.6 -> 4', () => {
  const a = makeInterp('buffer 4.2\nrounddown', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, '4');
  const b = makeInterp('buffer 4.6\nrounddown', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, '4');
});

test('roundup 4.2 -> 5, 4.6 -> 5', () => {
  const a = makeInterp('buffer 4.2\nroundup', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, '5');
  const b = makeInterp('buffer 4.6\nroundup', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, '5');
});

test('round 4.2 -> 4, 4.6 -> 5', () => {
  const a = makeInterp('buffer 4.2\nround', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, '4');
  const b = makeInterp('buffer 4.6\nround', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, '5');
});

console.log('\n== eq / gtb / ltb / geb / leb ==');

test('eq: buffer "Brick" eq Brick -> true, eq Nail -> false', () => {
  const a = makeInterp('buffer Brick\neq Brick', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, 'true');
  const b = makeInterp('buffer Brick\neq Nail', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, 'false');
});

test('gtb 4: buffer 3 -> true, buffer 4 -> false', () => {
  const a = makeInterp('buffer 3\ngtb 4', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, 'true');
  const b = makeInterp('buffer 4\ngtb 4', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, 'false');
});

test('ltb 4: buffer 5 -> true, buffer 4 -> false', () => {
  const a = makeInterp('buffer 5\nltb 4', {});
  a.powerOn(); a.clockSpeed = 10; a.tick();
  assert.strictEqual(a.buffer, 'true');
  const b = makeInterp('buffer 4\nltb 4', {});
  b.powerOn(); b.clockSpeed = 10; b.tick();
  assert.strictEqual(b.buffer, 'false');
});

test('geb 4 is inclusive: buffer 4 -> true', () => {
  const interp = makeInterp('buffer 4\ngeb 4', {});
  interp.powerOn(); interp.clockSpeed = 10; interp.tick();
  assert.strictEqual(interp.buffer, 'true');
});

test('leb 4 is inclusive: buffer 4 -> true', () => {
  const interp = makeInterp('buffer 4\nleb 4', {});
  interp.powerOn(); interp.clockSpeed = 10; interp.tick();
  assert.strictEqual(interp.buffer, 'true');
});

console.log('\n== Variable substitution in first / last / split ==');

function runOnce(code, opts) {
  const i = makeInterp(code, opts || {});
  i.powerOn(); i.clockSpeed = 20; i.tick();
  return i;
}

test('first $n$ uses a variable amount', () => {
  assert.strictEqual(runOnce('buffer 4\nsave n\nbuffer cats and dogs\nfirst $n$').buffer, 'cats');
});

test('last $n$ uses a variable amount', () => {
  assert.strictEqual(runOnce('buffer 4\nsave n\nbuffer cats and dogs\nlast $n$').buffer, 'dogs');
});

test('split $i$ uses a variable index', () => {
  assert.strictEqual(runOnce('buffer 3\nsave i\nbuffer cats;and;dogs\nsplit $i$').buffer, 'dogs');
});

test('whole-number decimals from eval ("4.0"-style) are accepted', () => {
  assert.strictEqual(runOnce('buffer 4.0\nsave n\nbuffer cats and dogs\nfirst $n$').buffer, 'cats');
});

test('non-integer substituted value errors', () => {
  const i = runOnce('buffer 2.5\nsave n\nbuffer cats and dogs\nfirst $n$');
  assert.strictEqual(i.running, false);
  assert.ok(/Expected an integer/.test(i.lastError));
});

console.log('\n== Halted state keeps the relevant line ==');

test('error keeps pointing at the failing line', () => {
  const i = runOnce('nop\nbuffer a\nbogus\nnop');
  assert.strictEqual(i.running, false);
  assert.strictEqual(i.errorLine, 2);
  assert.strictEqual(i.lastLine, 2);
});

test('shutdown keeps the shutdown line as lastLine, no errorLine', () => {
  const i = runOnce('nop\nshutdown\nnop');
  assert.strictEqual(i.errorLine, null);
  assert.strictEqual(i.lastLine, 1);
});

test('powerOn clears the previous error line', () => {
  const i = runOnce('bogus');
  i.powerOn();
  assert.strictEqual(i.errorLine, null);
  assert.strictEqual(i.lastLine, null);
});

console.log('\n== Stack (push/pop/peek) ==');

test('push A, push B, peek -> B (non-destructive), pop -> B, pop -> A', () => {
  const interp = makeInterp('push A\npush B\npeek', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'B');
  assert.deepStrictEqual(interp.stack, ['A', 'B']);

  interp.setCode('pop');
  interp.pc = 0;
  interp.running = true;
  interp.tick();
  assert.strictEqual(interp.buffer, 'B');
  assert.deepStrictEqual(interp.stack, ['A']);

  interp.pc = 0;
  interp.running = true;
  interp.tick();
  assert.strictEqual(interp.buffer, 'A');
  assert.deepStrictEqual(interp.stack, []);
});

test('pop on an empty stack errors (halts without ignoreErrors)', () => {
  const interp = makeInterp('pop', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.ok(/Stack is empty/.test(interp.lastError));
});

console.log('\n== Variable substitution, incl. $buffer$ special case ==');

test('$buffer$ always means the live buffer, even if a variable named "buffer" exists', () => {
  const code = [
    'buffer original',
    'save buffer',   // legal: creates a *variable* literally named "buffer"
    'buffer current', // now the live buffer differs from that saved variable
    'concat value is $buffer$',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.buffer, 'value is current');
  assert.strictEqual(interp.vars.buffer, 'original'); // the saved variable is untouched and unreachable via $buffer$
});

test('undefined variable in substitution throws', () => {
  const interp = makeInterp('eval $missing$ + 1', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.ok(/Undefined variable/.test(interp.lastError));
});

console.log('\n== jmp / jmpif / jmpnot ==');

test('jmpif jumps only when buffer is exactly "true"', () => {
  const code = [
    'buffer true',
    'jmpif skip',
    'buffer not-skipped',
    'save path',
    'jmp end',
    'dest skip',
    'buffer skipped',
    'save path',
    'dest end',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.clockSpeed = 20;
  interp.tick();
  assert.strictEqual(interp.vars.path, 'skipped');
});

test('jmpnot jumps only when buffer is NOT "true"', () => {
  const code = [
    'buffer false',
    'jmpnot elsebranch',
    'buffer then-branch',
    'save path',
    'jmp end',
    'dest elsebranch',
    'buffer else-branch',
    'save path',
    'dest end',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.clockSpeed = 20;
  interp.tick();
  assert.strictEqual(interp.vars.path, 'else-branch');
});

test('jmp to an unknown destination errors', () => {
  const interp = makeInterp('jmp nowhere', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.ok(/Unknown destination/.test(interp.lastError));
});

console.log('\n== dest / comments are free (no clock cycle) ==');

test('comments and dest lines do not consume clock cycles', () => {
  const code = [
    '# a comment',
    'dest here',
    '# another comment',
    'dest here2',
    'nop',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.clockSpeed = 1;
  interp.powerOn();
  interp.clockSpeed = 1;
  interp.tick(); // should skip both comments and both dests for free, then run the single nop as 1 cycle
  assert.strictEqual(interp.lastTickCycles, 1);
  assert.strictEqual(interp.pc, 5); // past the nop
});

console.log('\n== clockspeed: N real instructions processed per tick ==');

test('clockspeed 3 processes exactly 3 real instructions in one tick', () => {
  const code = [
    'clockspeed 3',
    'nop',
    'nop',
    'nop',
    'nop',
    'nop',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.tick(); // cycle 1: the clockspeed statement itself; clockSpeed becomes 3 but that tick's budget was already 1 (default) when the loop started...
  // clockspeed takes effect immediately (including for the remainder of the
  // *same* tick, since the loop re-checks cycles < this.clockSpeed each
  // iteration) so this first tick actually runs 3 instructions: the
  // `clockspeed 3` line itself plus two nops.
  assert.strictEqual(interp.lastTickCycles, 3);
  assert.strictEqual(interp.clockSpeed, 3);

  interp.tick(); // next tick: budget is now 3 from the start
  assert.strictEqual(interp.lastTickCycles, 3); // 3 nops remain (5 total minus the 2 run in tick 1)
});

test('clockspeed is clamped to maxClockSpeed (AUTOCAL_MAX_CLOCK)', () => {
  const interp = makeInterp('clockspeed 50', { maxClockSpeed: 10 });
  interp.powerOn();
  interp.tick();
  assert.strictEqual(interp.clockSpeed, 10);
});

console.log('\n== endtick ==');

test('endtick stops processing early even with budget remaining', () => {
  const code = [
    'clockspeed 10',
    'buffer A',
    'endtick',
    'buffer B',
  ].join('\n');
  const interp = makeInterp(code, {});
  interp.powerOn();
  interp.tick();
  assert.strictEqual(interp.buffer, 'A'); // stopped right after endtick, "buffer B" not reached
  assert.ok(interp.lastTickCycles < 10);
});

console.log('\n== RoR additive sends (matches the RoR doc example: "5" + "7" -> "12") ==');

test('two sends to the same channel in one tick sum, even from the same script', () => {
  const ror = freshRoR();
  const interp = new AutocalInterpreter(ror, {
    code: ['clockspeed 10', 'buffer 5', 'send ch', 'buffer 7', 'send ch'].join('\n'),
  });
  interp.powerOn();
  interp.tick();       // queues both sends for this tick's commit
  ror.commitTick();    // apply the interpreter's queued writes
  assert.strictEqual(ror.readCommitted('ch'), 12);
});

console.log('\n== listen vs poll freshness ==');

test('listen returns the current value regardless of when it was set; poll only if set last tick', () => {
  const ror = freshRoR();
  ror.write('ch', 42);
  ror.commitTick(); // tick 1: ch becomes fresh

  const interp = new AutocalInterpreter(ror, { code: 'listen ch' });
  interp.powerOn();
  interp.tick();
  ror.commitTick(); // tick 2: nothing new written to ch -> it's now stale
  assert.strictEqual(interp.buffer, '42');

  const interp2 = new AutocalInterpreter(ror, { code: 'poll ch' });
  interp2.powerOn();
  interp2.tick(); // runs "during" what will become tick 3, reading state as of tick 2
  assert.strictEqual(interp2.buffer, ''); // ch was last written on tick 1, not tick 2 -> stale for poll
});

console.log('\n== worldtime ==');

test('worldtime reflects the engine tick counter', () => {
  const ror = freshRoR();
  ror.commitTick();
  ror.commitTick();
  ror.commitTick();
  const interp = new AutocalInterpreter(ror, { code: 'worldtime' });
  interp.powerOn();
  interp.tick();
  assert.strictEqual(interp.buffer, String(ror.getTick()));
});

console.log('\n== 256-character buffer limit (MS-ES1.1) ==');

test('writing a value over 256 characters to the buffer errors', () => {
  const longVal = 'x'.repeat(300);
  const interp = makeInterp('buffer ' + longVal, {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.ok(/256 character/.test(interp.lastError));
});

console.log('\n== ignoreErrors ==');

test('without ignoreErrors, a bad instruction halts the unit', () => {
  const interp = makeInterp('notarealcommand', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.strictEqual(interp.halted, true);
  assert.ok(/Unknown command/.test(interp.lastError));
});

test('with ignoreErrors, a bad instruction is skipped and the unit keeps running', () => {
  const code = ['notarealcommand', 'buffer survived', 'nop'].join('\n');
  const interp = makeInterp(code, { ignoreErrors: true });
  interp.powerOn();
  interp.clockSpeed = 1; // one instruction per tick, so we can observe it survive line 1 specifically
  interp.tick(); // attempts "notarealcommand": errors, but is skipped rather than halting
  assert.strictEqual(interp.running, true);
  assert.ok(/Unknown command/.test(interp.lastError)); // error is recorded but non-fatal
  interp.tick(); // now runs "buffer survived"
  assert.strictEqual(interp.running, true);
  assert.strictEqual(interp.buffer, 'survived');
});

console.log('\n== Automatic reboot ("no matter the reason") ==');

test('shutdown command triggers an immediate reboot next tick when autoReboot is on', () => {
  const interp = makeInterp('buffer keepme\nsave x\nshutdown', { autoReboot: true });
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick(); // runs buffer/save/shutdown, then reboots within the same tick() call
  assert.strictEqual(interp.running, true); // rebooted
  assert.strictEqual(interp.pc, 0);
  assert.deepStrictEqual(interp.vars, {}); // variables wiped by the reboot
  assert.strictEqual(interp.buffer, '');
});

test('manual power-off also triggers reboot when autoReboot is on ("no matter the reason")', () => {
  const interp = makeInterp('nop', { autoReboot: true });
  interp.powerOn();
  interp.powerOff(null); // user flips the switch off
  assert.strictEqual(interp.running, false);
  interp.tick(); // reboot is applied on the next tick() call
  assert.strictEqual(interp.running, true);
  assert.strictEqual(interp.pc, 0);
});

test('without autoReboot, shutdown just stays off', () => {
  const interp = makeInterp('shutdown', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  interp.tick(); // calling tick() again while off does nothing
  assert.strictEqual(interp.running, false);
});

console.log('\n== Script ending naturally (no shutdown, no loop) ==');

test('running off the end of the script powers the unit down', () => {
  const interp = makeInterp('nop', {});
  interp.powerOn();
  interp.clockSpeed = 10;
  interp.tick();
  assert.strictEqual(interp.running, false);
  assert.strictEqual(interp.lastError, null); // normal end, not an error
});

console.log('\n== last_error (ignore errors mode) ==');

function lastErr(code) { return runOnce(code, { ignoreErrors: true }).vars.last_error; }

test('unrecognized command -> UNRECOGNIZED_COMMAND', () => assert.strictEqual(lastErr('bogus'), 'UNRECOGNIZED_COMMAND'));
test('jmp to unknown destination -> NO_DESTINATION', () => assert.strictEqual(lastErr('jmp nowhere'), 'NO_DESTINATION'));
test('division by zero -> ARITHMETIC_EXCEPTION', () => assert.strictEqual(lastErr('eval 1 / 0'), 'ARITHMETIC_EXCEPTION'));
test('bare eval with empty buffer -> BUFFER_EMPTY', () => assert.strictEqual(lastErr('eval'), 'BUFFER_EMPTY'));
test('missing parameter -> PARAMETER_MISSING', () => assert.strictEqual(lastErr('send'), 'PARAMETER_MISSING'));
test('non-integer parameter -> PARAMETER_PARSE_ERROR', () => assert.strictEqual(lastErr('buffer abc\nfirst x'), 'PARAMETER_PARSE_ERROR'));
test('out-of-range parameter -> PARAMETER_OOB', () => assert.strictEqual(lastErr('buffer a;b\nsplit 5'), 'PARAMETER_OOB'));
test('pop on empty stack -> UNDEFINED', () => assert.strictEqual(lastErr('pop'), 'UNDEFINED'));
test('undefined variable -> UNDEFINED', () => assert.strictEqual(lastErr('eval $nope$ + 1'), 'UNDEFINED'));

test('last_error is not stored when ignore errors is off', () => {
  assert.strictEqual(runOnce('bogus').vars.last_error, undefined);
});

test('last_error is readable via load and substitution, and updates on later errors', () => {
  const i = runOnce('bogus\nload last_error\nsave first\nconcat err=$last_error$\nsave msg\njmp nowhere\nload last_error', { ignoreErrors: true });
  assert.strictEqual(i.vars.first, 'UNRECOGNIZED_COMMAND');
  assert.strictEqual(i.vars.msg, 'err=UNRECOGNIZED_COMMAND');
  assert.strictEqual(i.buffer, 'NO_DESTINATION');
});

console.log('\n== Global settings ==');

function withSettings(overrides, fn) {
  const saved = Object.assign({}, AutocalSettings);
  Object.assign(AutocalSettings, overrides);
  try { fn(); } finally { Object.assign(AutocalSettings, saved); }
}

test('global maxClockSpeed clamps clockspeed for every unit', () => {
  withSettings({ maxClockSpeed: 5 }, () => {
    const i = makeInterp('clockspeed 50'); i.powerOn(); i.tick();
    assert.strictEqual(i.clockSpeed, 5);
  });
});

test('lowering the global max also caps an already-set clockspeed', () => {
  withSettings({ maxClockSpeed: 2 }, () => {
    const i = makeInterp('nop\nnop\nnop\nnop'); i.powerOn(); i.clockSpeed = 20; i.tick();
    assert.strictEqual(i.lastTickCycles, 2);
  });
});

test('global maxStackSize -> STACK_EXCEEDED', () => {
  withSettings({ maxStackSize: 2 }, () => {
    assert.strictEqual(lastErr('push A\npush B\npush C'), 'STACK_EXCEEDED');
  });
});

test('global maxBufferLength limits buffered values', () => {
  withSettings({ maxBufferLength: 3 }, () => {
    const i = runOnce('buffer abcd');
    assert.strictEqual(i.running, false);
    assert.ok(/3 character/.test(i.lastError));
    assert.strictEqual(lastErr('buffer abcd'), 'PARAMETER_OOB');
  });
});

console.log('\n== stepInstruction / debugger hold ==');

test('stepInstruction runs exactly one real instruction, skipping free lines', () => {
  const i = makeInterp('# c\ndest a\nbuffer one\n# c2\nbuffer two');
  i.powerOn(); i.clockSpeed = 20;
  const r = i.stepInstruction();
  assert.deepStrictEqual(r, { cycles: 1, stop: false });
  assert.strictEqual(i.buffer, 'one');
  assert.strictEqual(i.pc, 3); // stopped just after the executed line
  i.stepInstruction();
  assert.strictEqual(i.buffer, 'two');
});

test('stepInstruction past the end of the script powers down (cycles 0)', () => {
  const i = makeInterp('nop');
  i.powerOn();
  i.stepInstruction();
  const r = i.stepInstruction();
  assert.strictEqual(r.cycles, 0);
  assert.strictEqual(i.running, false);
});

test('endtick reports stop; fatal error reports stop and sets errorLine', () => {
  const a = makeInterp('endtick\nnop'); a.powerOn();
  assert.strictEqual(a.stepInstruction().stop, true);
  const b = makeInterp('nop\nbogus'); b.powerOn();
  b.stepInstruction();
  assert.strictEqual(b.stepInstruction().stop, true);
  assert.strictEqual(b.errorLine, 1);
});

test('ignored error does not stop the step sequence', () => {
  const i = makeInterp('bogus\nbuffer ok', { ignoreErrors: true }); i.powerOn();
  assert.strictEqual(i.stepInstruction().stop, false);
  assert.strictEqual(i.vars.last_error, 'UNRECOGNIZED_COMMAND');
  i.stepInstruction();
  assert.strictEqual(i.buffer, 'ok');
});

test('debugPaused freezes tick() but survives powerOn/reset', () => {
  const i = makeInterp('buffer x');
  i.debugPaused = true;
  i.powerOn();
  i.clockSpeed = 20;
  i.tick();
  assert.strictEqual(i.buffer, '');
  assert.strictEqual(i.pc, 0);
  assert.strictEqual(i.debugPaused, true);
  i.debugPaused = false;
  i.tick();
  assert.strictEqual(i.buffer, 'x');
});

test('a pending auto-reboot still happens while held', () => {
  const i = makeInterp('shutdown', { autoReboot: true });
  i.powerOn();
  i.stepInstruction(); // shutdown -> powered off, reboot pending
  assert.strictEqual(i.running, false);
  i.debugPaused = true;
  i.tick();
  assert.strictEqual(i.running, true);
  assert.strictEqual(i.pc, 0);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);