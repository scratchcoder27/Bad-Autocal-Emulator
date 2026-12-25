if (typeof window === 'undefined' && typeof require === 'function') {
  const rorExports = require('./ror.js');
  global.RoR = rorExports.RoR;
  global.DeviceTypes = rorExports.DeviceTypes;
  global.registerDeviceType = rorExports.registerDeviceType;
  global.formatVal = rorExports.formatVal;
  global.clamp = rorExports.clamp;
  global.stopDrag = rorExports.stopDrag;
}

/* ---------------- Errors ---------------- */

// `code` is one of the MS-ES error types (see AUTOCAL_ERROR_CODES). When the
// "ignore errors" setting is on, the code of the most recent error is stored
// in the variable `last_error`.
const AUTOCAL_ERROR_CODES = [
  'UNRECOGNIZED_COMMAND', 'UNDEFINED', 'STACK_EXCEEDED', 'PARAMETER_MISSING',
  'PARAMETER_OOB', 'PARAMETER_PARSE_ERROR', 'NO_DESTINATION',
  'ARITHMETIC_EXCEPTION', 'BUFFER_EMPTY',
];

class AutocalError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'UNDEFINED';
  }
}

// Global (all-units) limits, editable from the Settings dialog.
const AutocalSettings = {
  maxClockSpeed: 20,   // AUTOCAL_MAX_CLOCK
  maxStackSize: 256,   // values the stack can hold
  maxBufferLength: 256 // characters per buffered/stacked value
};

/* ---------------- Variable substitution ---------------- */

// Replaces $name$ with the value of variable "name". $buffer$ is special-
// cased to always mean the live buffer - per the docs, this also means a
// variable literally named "buffer" (which `save buffer` can still create)
// is simply unreachable through substitution, even though it exists.
function substituteVariables(text, vars, buffer) {
  return text.replace(/\$([^$]*)\$/g, (match, name) => {
    if (name === 'buffer') return buffer;
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
    throw new AutocalError(`Undefined variable '${name}' in substitution`, 'UNDEFINED');
  });
}

/* ---------------- Arithmetic expression evaluator ----------------
 * Small recursive-descent evaluator for `eval`/`evalr`. Deliberately not a
 * JS eval() - it only understands numbers, + - * / % ^, unary +/-, and
 * parentheses, which covers everything the documentation's examples use
 * (e.g. the lerp method: `$a$ + ($b$ - $a$) * $i$`).
 */
function evaluateExpressionInner(expr) {
  let pos = 0;

  function skipWs() { while (pos < expr.length && /\s/.test(expr[pos])) pos++; }

  function parseNumber() {
    skipWs();
    const start = pos;
    let hasDigits = false;
    while (pos < expr.length && /[0-9]/.test(expr[pos])) { pos++; hasDigits = true; }
    if (expr[pos] === '.') {
      pos++;
      while (pos < expr.length && /[0-9]/.test(expr[pos])) { pos++; hasDigits = true; }
    }
    if (!hasDigits) throw new AutocalError(`Invalid number in expression at position ${start}`);
    // Optional exponent suffix: e/E, optional sign, one or more digits (e.g. 3e4, 3E-2, 1.5e+10).
    // Only consumed if it's followed by actual digits, so a bare trailing "e"
    // (e.g. a variable name accidentally starting with e) isn't swallowed.
    if (expr[pos] === 'e' || expr[pos] === 'E') {
      let look = pos + 1;
      if (expr[look] === '+' || expr[look] === '-') look++;
      if (/[0-9]/.test(expr[look] || '')) {
        pos = look;
        while (pos < expr.length && /[0-9]/.test(expr[pos])) pos++;
      }
    }
    return parseFloat(expr.slice(start, pos));
  }

  function parseAtom() {
    skipWs();
    if (expr[pos] === '(') {
      pos++;
      const v = parseExpr();
      skipWs();
      if (expr[pos] !== ')') throw new AutocalError('Missing closing parenthesis in expression');
      pos++;
      return v;
    }
    if (expr[pos] === '+' || expr[pos] === '-') {
      const sign = expr[pos];
      pos++;
      const v = parseAtom();
      return sign === '-' ? -v : v;
    }
    return parseNumber();
  }

  function parsePow() {
    const base = parseAtom();
    skipWs();
    if (expr[pos] === '^') {
      pos++;
      const exp = parsePow(); // right-associative
      return Math.pow(base, exp);
    }
    return base;
  }

  function parseTerm() {
    let v = parsePow();
    for (;;) {
      skipWs();
      const c = expr[pos];
      if (c === '*' || c === '/' || c === '%') {
        pos++;
        const rhs = parsePow();
        if (c === '*') v *= rhs;
        else if (c === '/') {
          if (rhs === 0) throw new AutocalError('Division by zero');
          v /= rhs;
        } else {
          v %= rhs;
        }
      } else break;
    }
    return v;
  }

  function parseExpr() {
    let v = parseTerm();
    for (;;) {
      skipWs();
      const c = expr[pos];
      if (c === '+' || c === '-') {
        pos++;
        const rhs = parseTerm();
        v = c === '+' ? v + rhs : v - rhs;
      } else break;
    }
    return v;
  }

  if (expr.trim() === '') throw new AutocalError('Empty expression');
  const result = parseExpr();
  skipWs();
  if (pos !== expr.length) throw new AutocalError(`Unexpected token at position ${pos} in expression '${expr}'`);
  if (!isFinite(result)) throw new AutocalError('Expression did not evaluate to a finite number');
  return result;
}

function evaluateExpression(expr) {
  try {
    return evaluateExpressionInner(expr);
  } catch (err) {
    if (err instanceof AutocalError) throw new AutocalError(err.message, 'ARITHMETIC_EXCEPTION');
    throw err;
  }
}

function parseIntStrict(str) {
  if (str === '') throw new AutocalError('Missing integer parameter', 'PARAMETER_MISSING');
  if (!/^-?\d+$/.test(str)) throw new AutocalError(`Expected an integer but got '${str}'`, 'PARAMETER_PARSE_ERROR');
  return parseInt(str, 10);
}


/* ---------------- The interpreter ---------------- */

class AutocalInterpreter {
  constructor(ror, options) {
    this.ror = ror;
    options = options || {};
    // Limits come from the global AutocalSettings unless explicitly overridden
    // (overrides exist mainly for tests).
    this.limitOverrides = {
      maxClockSpeed: options.maxClockSpeed,
      maxStackSize: options.maxStackSize,
      maxBufferLength: options.maxBufferLength,
    };
    this.ignoreErrors = !!options.ignoreErrors;
    this.autoReboot = !!options.autoReboot;
    this.debugPaused = false; // debugger hold: ticks don't advance the script (survives reset)
    this.setCode(options.code || '');
    this.reset();
  }

  _limit(name) {
    const o = this.limitOverrides[name];
    return o !== undefined && o !== null ? o : AutocalSettings[name];
  }
  get maxClockSpeed() { return this._limit('maxClockSpeed'); }
  get maxStackSize() { return this._limit('maxStackSize'); }
  get maxBufferLength() { return this._limit('maxBufferLength'); }

  // Parses the script text and (re)builds the destination table. Safe to
  // call while powered off; callers should avoid calling it mid-run, since
  // it doesn't touch pc/vars/etc but a changed line table could invalidate
  // an in-flight program counter.
  setCode(code) {
    this.code = code || '';
    this.lines = this.code.split('\n').map((l) => l.replace(/\r$/, ''));
    this.destinations = {};
    for (let i = 0; i < this.lines.length; i++) {
      const line = this.lines[i].replace(/^[ \t]+/, '');
      if (this.isCommentOrBlank(line)) continue;
      const { cmd, rest } = this.parseLine(line);
      if (cmd.toLowerCase() === 'dest') {
        this.destinations[rest.trim()] = i; // later duplicates overwrite earlier ones
      }
    }
  }

  // Full reset: powered-off state with everything volatile cleared, matching
  // "if the AUTOCAL unit restarts or shuts down, the buffer/variables/stack
  // are lost."
  reset() {
    this.pc = 0;
    this.vars = {};
    this.buffer = '';
    this.stack = [];
    this.clockSpeed = 1;   // default clock speed per the docs
    this.splitter = ';';   // default splitter per the docs
    this.running = false;
    this.halted = false;
    this.lastError = null;
    this.lastLine = null;   // index of the last line that was executed (kept after halting so the UI can keep showing it)
    this.errorLine = null;  // index of the line that caused a fatal error, if any
    this._pendingReboot = false;
    this.cyclesExecuted = 0;    // real (non-free) instructions run so far this tick
    this.lastTickCycles = 0;    // same, but frozen at the end of the previous tick
  }

  // "Turning the AUTOCAL unit on will start the script at the first line."
  powerOn() {
    this.reset();
    this.running = true;
  }

  // Powers the unit down for any reason - a normal script end, a `shutdown`
  // command, an unignored error, or the user's own power switch. Per the
  // docs this is deliberately reason-agnostic: "If the unit is powered
  // down, no matter the reason, it will automatically try to start again"
  // when auto-reboot is enabled - including a manual power-off.
  powerOff(reason) {
    this.running = false;
    this.halted = true;
    this.lastError = reason || null;
    if (this.autoReboot) this._pendingReboot = true;
  }

  // Forgets which line was last shown (used when the user edits the script
  // while the unit is off, since the old line number may no longer be valid).
  clearLastLine() {
    this.lastLine = null;
    this.errorLine = null;
  }

  isCommentOrBlank(line) {
    return line.trim() === '' || line.startsWith('# ');
  }

  parseLine(line) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) return { cmd: line, rest: '' };
    return { cmd: line.slice(0, spaceIdx), rest: line.slice(spaceIdx + 1) };
  }

  subst(text) {
    return substituteVariables(text, this.vars, this.buffer);
  }

  // Buffer contents as a number (BUFFER_EMPTY / ARITHMETIC_EXCEPTION on failure).
  bufferNumber() {
    if (this.buffer === '') throw new AutocalError('Buffer is empty', 'BUFFER_EMPTY');
    const n = Number(this.buffer);
    if (isNaN(n)) throw new AutocalError(`Buffer is not a number: '${this.buffer}'`, 'ARITHMETIC_EXCEPTION');
    return n;
  }

  // A command parameter (after substitution) as a number.
  argNumber(text) {
    const str = this.subst(text).trim();
    if (str === '') throw new AutocalError('Missing numeric parameter', 'PARAMETER_MISSING');
    const n = Number(str);
    if (isNaN(n)) throw new AutocalError(`Expected a number but got '${str}'`, 'PARAMETER_PARSE_ERROR');
    return n;
  }

  destArg(text) {
    const name = this.subst(text.trim());
    if (name === '') throw new AutocalError('Missing destination', 'PARAMETER_MISSING');
    return name;
  }

  // Substitutes $variables$ in an argument and parses the result as an
  // integer. Whole-number decimals such as "4.0" (which eval can produce)
  // are accepted; anything else is an error.
  parseIntArg(text) {
    const resolved = this.subst(text).trim();
    if (resolved === '') throw new AutocalError('Missing integer parameter', 'PARAMETER_MISSING');
    if (!/^[+-]?\d+(\.0+)?$/.test(resolved)) {
      throw new AutocalError(`Expected an integer but got '${resolved}'`, 'PARAMETER_PARSE_ERROR');
    }
    return parseInt(resolved, 10);
  }

  setBuffer(value) {
    const str = String(value);
    if (str.length > this.maxBufferLength) {
      throw new AutocalError(`Value exceeds the ${this.maxBufferLength} character buffer limit (MS-ES1.1)`, 'PARAMETER_OOB');
    }
    this.buffer = str;
  }

  pushStack(value) {
    const str = String(value);
    if (str.length > this.maxBufferLength) {
      throw new AutocalError(`Value exceeds the ${this.maxBufferLength} character buffer limit (MS-ES1.1)`, 'PARAMETER_OOB');
    }
    if (this.stack.length >= this.maxStackSize) {
      throw new AutocalError(`Stack overflow (max ${this.maxStackSize} values)`, 'STACK_EXCEEDED');
    }
    this.stack.push(str);
  }

  // Runs one instruction. Returns undefined for a plain fall-through, or a
  // small outcome object: { jumpTo } / { endTick: true } / { shutdown: true }.
  executeCommand(cmd, rest) {
    const lc = cmd.toLowerCase();
    switch (lc) {
      case 'nop':
        return undefined;

      case 'clockspeed': {
        const n = parseIntStrict(rest.trim());
        if (n < 1) throw new AutocalError('clockspeed must be at least 1', 'PARAMETER_OOB');
        this.clockSpeed = Math.min(n, this.maxClockSpeed);
        return undefined;
      }

      case 'jmp': {
        const name = this.destArg(rest);
        if (!(name in this.destinations)) throw new AutocalError(`Unknown destination '${name}'`, 'NO_DESTINATION');
        return { jumpTo: this.destinations[name] };
      }

      case 'jmpif': {
        const name = this.destArg(rest);
        if (this.buffer === 'true') {
          if (!(name in this.destinations)) throw new AutocalError(`Unknown destination '${name}'`, 'NO_DESTINATION');
          return { jumpTo: this.destinations[name] };
        }
        return undefined;
      }

      case 'jmpnot': {
        const name = this.destArg(rest);
        if (this.buffer !== 'true') {
          if (!(name in this.destinations)) throw new AutocalError(`Unknown destination '${name}'`, 'NO_DESTINATION');
          return { jumpTo: this.destinations[name] };
        }
        return undefined;
      }

      case 'endtick':
        return { endTick: true };

      case 'shutdown':
        return { shutdown: true, reason: null };

      case 'load': {
        const name = rest.trim();
        if (!name) throw new AutocalError('load requires a variable name', 'PARAMETER_MISSING');
        if (!(name in this.vars)) throw new AutocalError(`Undefined variable '${name}'`, 'UNDEFINED');
        this.setBuffer(this.vars[name]);
        return undefined;
      }

      case 'save': {
        const name = rest.trim();
        if (!name) throw new AutocalError('save requires a variable name', 'PARAMETER_MISSING');
        // Saving to a variable named "buffer" is allowed (it's just an
        // ordinary variable) - it's only $buffer$ *substitution* that always
        // means the live buffer instead, per the docs' special case.
        this.vars[name] = this.buffer;
        return undefined;
      }

      case 'buffer':
        // Raw value, no substitution, whole remainder of the line (spaces included).
        this.setBuffer(rest);
        return undefined;

      case 'push': {
        const value = rest.trim() === '' ? this.buffer : this.subst(rest);
        this.pushStack(value);
        return undefined;
      }

      case 'pop': {
        if (this.stack.length === 0) throw new AutocalError('Stack is empty', 'UNDEFINED');
        this.setBuffer(this.stack.pop());
        return undefined;
      }

      case 'peek': {
        if (this.stack.length === 0) throw new AutocalError('Stack is empty', 'UNDEFINED');
        this.setBuffer(this.stack[this.stack.length - 1]);
        return undefined;
      }

      case 'eval':
      case 'evalr': {
        if (rest.trim() === '' && this.buffer === '') throw new AutocalError('Buffer is empty', 'BUFFER_EMPTY');
        const exprText = rest.trim() === '' ? this.buffer : this.subst(rest);
        const value = evaluateExpression(exprText);
        this.setBuffer(String(lc === 'evalr' ? Math.round(value) : value));
        return undefined;
      }

      case 'rounddown':
      case 'floor':
        this.setBuffer(String(Math.floor(this.bufferNumber())));
        return undefined;

      case 'roundup':
      case 'ceil':
        this.setBuffer(String(Math.ceil(this.bufferNumber())));
        return undefined;

      case 'round':
      case 'nearest':
        this.setBuffer(String(Math.round(this.bufferNumber())));
        return undefined;

      case 'concat':
        this.setBuffer(this.subst(rest));
        return undefined;

      case 'eq':
        this.setBuffer(this.buffer === this.subst(rest) ? 'true' : 'false');
        return undefined;

      case 'gtb': {
        const val = this.argNumber(rest);
        this.setBuffer(val > this.bufferNumber() ? 'true' : 'false');
        return undefined;
      }

      case 'ltb': {
        const val = this.argNumber(rest);
        this.setBuffer(val < this.bufferNumber() ? 'true' : 'false');
        return undefined;
      }

      case 'geb': {
        const val = this.argNumber(rest);
        this.setBuffer(val >= this.bufferNumber() ? 'true' : 'false');
        return undefined;
      }

      case 'leb': {
        const val = this.argNumber(rest);
        this.setBuffer(val <= this.bufferNumber() ? 'true' : 'false');
        return undefined;
      }

      case 'splitter': {
        const val = this.subst(rest);
        if (val === '') throw new AutocalError('splitter cannot be empty', 'PARAMETER_MISSING');
        this.splitter = val;
        return undefined;
      }

      case 'split': {
        const idx = this.parseIntArg(rest);
        const parts = this.buffer.split(this.splitter);
        if (idx < 1 || idx > parts.length) {
          throw new AutocalError(`split index ${idx} out of range (1-${parts.length})`, 'PARAMETER_OOB');
        }
        this.setBuffer(parts[idx - 1]);
        return undefined;
      }

      case 'splitcount':
        this.setBuffer(String(this.buffer.split(this.splitter).length));
        return undefined;

      case 'length':
        this.setBuffer(String(this.buffer.length));
        return undefined;

      case 'first': {
        const n = this.parseIntArg(rest);
        if (n < 0) throw new AutocalError('first requires a non-negative amount', 'PARAMETER_OOB');
        this.setBuffer(this.buffer.slice(0, n));
        return undefined;
      }

      case 'last': {
        const n = this.parseIntArg(rest);
        if (n < 0) throw new AutocalError('last requires a non-negative amount', 'PARAMETER_OOB');
        this.setBuffer(n === 0 ? '' : this.buffer.slice(-n));
        return undefined;
      }

      case 'send': {
        const channel = this.subst(rest.trim());
        if (!channel) throw new AutocalError('send requires a channel', 'PARAMETER_MISSING');
        // Deliberately no stable source key: per the RoR spec, repeated
        // sends to the same channel within one tick (even from the same
        // script) are genuinely separate signals and should sum if numeric
        // ("5" and "7" sent together -> "12"), unlike a UI slider's own
        // repeated drag events.
        this.ror.write(channel, this.buffer);
        return undefined;
      }

      case 'listen': {
        const channel = this.subst(rest.trim());
        if (!channel) throw new AutocalError('listen requires a channel', 'PARAMETER_MISSING');
        const val = this.ror.readCommitted(channel);
        this.setBuffer(val === undefined || val === null ? '' : String(val));
        return undefined;
      }

      case 'poll': {
        const channel = this.subst(rest.trim());
        if (!channel) throw new AutocalError('poll requires a channel', 'PARAMETER_MISSING');
        const lastTick = this.ror.getChannelTick ? this.ror.getChannelTick(channel) : undefined;
        const fresh = lastTick !== undefined && lastTick === this.ror.getTick();
        const val = fresh ? this.ror.readCommitted(channel) : '';
        this.setBuffer(val === undefined || val === null ? '' : String(val));
        return undefined;
      }

      case 'worldtime':
        this.setBuffer(String(this.ror.getTick()));
        return undefined;

      default:
        throw new AutocalError(`Unknown command '${cmd}'`, 'UNRECOGNIZED_COMMAND');
    }
  }

  // Advances the interpreter by one RoR tick: runs up to clockSpeed real
  // instructions (comments/dest lines are free and don't count), then
  // applies a pending auto-reboot if one was triggered during this tick.
  tick() {
    if (!this.running && !this._pendingReboot) return;
    // While held by the debugger the script doesn't advance on its own,
    // but a pending auto-reboot still goes through.
    if (this.running && !this.debugPaused) this.executeTick();
    if (this._pendingReboot) {
      this.reset();
      this.running = true;
      this._pendingReboot = false;
    }
  }

  // Runs up to the clock-speed budget of real instructions (one tick's worth).
  executeTick() {
    let cycles = 0;
    // The global max may have been lowered since `clockspeed` ran.
    while (this.running && cycles < Math.min(this.clockSpeed, this.maxClockSpeed)) {
      const r = this.stepInstruction();
      cycles += r.cycles;
      if (r.stop) break;
    }
    this.lastTickCycles = cycles;
  }

  // Executes exactly one real instruction, silently passing over free lines
  // (comments, blanks, `dest`) first. Returns { cycles, stop }: `cycles` is 1
  // if an instruction ran (0 if the script just ended), `stop` is true when
  // the rest of the tick must not run (endtick, shutdown, fatal error, end
  // of script). This is the unit the debugger steps by.
  stepInstruction() {
    for (;;) {
      if (!this.running) return { cycles: 0, stop: true };
      if (this.pc < 0 || this.pc >= this.lines.length) {
        this.powerOff(null); // script concluded normally
        return { cycles: 0, stop: true };
      }

      const line = this.lines[this.pc].replace(/^[ \t]+/, '');
      if (this.isCommentOrBlank(line)) { this.pc++; continue; }

      const { cmd, rest } = this.parseLine(line);
      if (cmd.toLowerCase() === 'dest') { this.pc++; continue; } // dest is always free

      this.lastLine = this.pc;
      let outcome;
      try {
        outcome = this.executeCommand(cmd, rest);
      } catch (err) {
        this.cyclesExecuted++;
        this.lastError = err.message;
        if (this.ignoreErrors) {
          // Expose the error type to the script as a regular variable.
          this.vars.last_error = (err && err.code) || 'UNDEFINED';
          this.pc++;
          return { cycles: 1, stop: false };
        }
        this.errorLine = this.pc;
        this.powerOff(err.message);
        return { cycles: 1, stop: true };
      }

      this.cyclesExecuted++;

      if (outcome && outcome.jumpTo !== undefined) {
        this.pc = outcome.jumpTo;
        return { cycles: 1, stop: false };
      }
      if (outcome && outcome.endTick) {
        this.pc++;
        return { cycles: 1, stop: true };
      }
      if (outcome && outcome.shutdown) {
        this.pc++;
        this.powerOff(outcome.reason || null);
        return { cycles: 1, stop: true };
      }
      this.pc++;
      return { cycles: 1, stop: false };
    }
  }
}

/* ---------------- Device type: AUTOCAL ---------------- */

const DEFAULT_AUTOCAL_CODE = [
  'clockspeed 1',
  'dest loop',
  'listen input',
  'save val',  // eq below overwrites the buffer with its own true/false result,
  'eq',        // so the raw listened value has to be preserved first.
  'jmpif idle', // buffer == "" ? (an unset channel reads as empty, not "0" - can't eval that)
  'eval $val$ * 2',
  'send output',
  'dest idle',
  'endtick',
  'jmp loop',
  '',
].join('\n');

if (typeof registerDeviceType === 'function') {
  registerDeviceType({
    type: 'autocal',
    label: 'AUTOCAL',

    defaultConfig() {
      return {
        code: DEFAULT_AUTOCAL_CODE,
        ignoreErrors: false,
        autoReboot: false,
      };
    },

    // Best-effort static scan for send/listen/poll on a *literal* channel
    // name (one with no $substitution$), used only to draw connection lines.
    getChannels(config) {
      const names = new Set();
      (config.code || '').split('\n').forEach((raw) => {
        const line = raw.replace(/^[ \t]+/, '');
        const m = line.match(/^(send|listen|poll)\s+(\S+)/i);
        if (m && !m[2].includes('$')) names.add(m[2]);
      });
      return Array.from(names);
    },

    render(bodyEl, config, ctx) {
      bodyEl.innerHTML = '';

      if (!ctx._interpreter) {
        ctx._interpreter = new AutocalInterpreter(RoR, {
          code: config.code || '',
          ignoreErrors: !!config.ignoreErrors,
          autoReboot: !!config.autoReboot,
        });
      }
      const interp = ctx._interpreter;
      interp.ignoreErrors = !!config.ignoreErrors;
      interp.autoReboot = !!config.autoReboot;
      if (!interp.running) interp.setCode(config.code || '');

      const title = document.createElement('div');
      title.className = 'device-title';
      title.textContent = 'AUTOCAL';
      bodyEl.appendChild(title);

      const powerBtn = document.createElement('button');
      powerBtn.type = 'button';
      bodyEl.appendChild(powerBtn);

      const statusEl = document.createElement('div');
      statusEl.className = 'device-status';
      bodyEl.appendChild(statusEl);

      const updateStatus = () => {
        powerBtn.textContent = interp.running ? 'Power Off' : 'Power On';
        statusEl.classList.remove('device-status-error');
        if (interp.running) {
          statusEl.textContent = 'Running \u2014 line ' + (interp.pc + 1);
        } else if (interp.halted && interp.lastError) {
          const ln = interp.errorLine !== null ? interp.errorLine : interp.pc;
          statusEl.textContent = `Halted on line ${ln + 1}: ${interp.lastError}`;
          statusEl.classList.add('device-status-error');
        } else if (interp.halted && interp.lastLine !== null) {
          statusEl.textContent = `Off \u2014 stopped at line ${interp.lastLine + 1}`;
        } else {
          statusEl.textContent = 'Off';
        }
      };
      updateStatus();
      ctx._autocalUpdateStatus = updateStatus; // lets the dialogs refresh this card after manual actions

      powerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (interp.running) {
          interp.powerOff(null);
        } else {
          interp.setCode(config.code || '');
          interp.powerOn();
        }
        updateStatus();
        if (DeviceTypes.autocal.onStep) DeviceTypes.autocal.onStep(ctx);
      });

      const tickHandler = () => {
        interp.tick();
        updateStatus();
        if (DeviceTypes.autocal.onStep) DeviceTypes.autocal.onStep(ctx);
      };
      RoR.on('tick', tickHandler);
      if (ctx && ctx._cleanup) {
        ctx._cleanup.push(() => RoR.off('tick', tickHandler));
        ctx._cleanup.push(() => { ctx._autocalUpdateStatus = null; });
      }
    },

    renderConfig(config, onChange, device) {
      const wrap = document.createElement('div');

      const info = document.createElement('p');
      info.className = 'config-empty';
      info.textContent = 'Runs an MS-ES1.1 script. Editing is only possible while the unit is powered off. Clock, stack and buffer limits are global (see Settings).';
      wrap.appendChild(info);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.textContent = 'Open Code Editor';
      editBtn.addEventListener('click', () => {
        if (DeviceTypes.autocal.onOpenDialog && device) DeviceTypes.autocal.onOpenDialog(device);
      });
      wrap.appendChild(editBtn);

      const debugBtn = document.createElement('button');
      debugBtn.type = 'button';
      debugBtn.textContent = 'Open Debugger';
      debugBtn.addEventListener('click', () => {
        if (DeviceTypes.autocal.onOpenDebug && device) DeviceTypes.autocal.onOpenDebug(device);
      });
      wrap.appendChild(debugBtn);

      const mkCheckboxRow = (labelText, checked, onToggle) => {
        const row = document.createElement('div');
        row.className = 'config-row';
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = checked;
        box.addEventListener('change', () => onToggle(box.checked));
        label.appendChild(box);
        label.appendChild(document.createTextNode(' ' + labelText));
        row.appendChild(label);
        return row;
      };

      wrap.appendChild(mkCheckboxRow('Ignore errors', !!config.ignoreErrors, (v) => {
        config.ignoreErrors = v;
        onChange();
      }));

      wrap.appendChild(mkCheckboxRow('Automatic reboot', !!config.autoReboot, (v) => {
        config.autoReboot = v;
        onChange();
      }));

      if (device && device._interpreter) {
        const interp = device._interpreter;
        const statusP = document.createElement('p');
        statusP.className = 'config-empty';
        if (interp.running) {
          statusP.textContent = `Running \u2014 line ${interp.pc + 1}, clock speed ${interp.clockSpeed}`;
        } else if (interp.halted && interp.lastError) {
          const ln = interp.errorLine !== null ? interp.errorLine : interp.pc;
          statusP.textContent = `Halted on line ${ln + 1}: ${interp.lastError}`;
          statusP.classList.add('device-status-error');
        } else {
          statusP.textContent = 'Off';
        }
        wrap.appendChild(statusP);
      }

      return wrap;
    },
  });
}

/* ---------------- Node export shim (for automated tests) ---------------- */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AutocalSettings, AUTOCAL_ERROR_CODES, AutocalInterpreter, AutocalError, evaluateExpression, substituteVariables, DEFAULT_AUTOCAL_CODE };
}
