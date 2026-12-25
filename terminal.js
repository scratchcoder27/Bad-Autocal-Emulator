/* terminal.js
 * The RoR Terminal device: a small CLI-like console that can send values to
 * a RoR channel (locally, via typed commands) and/or be remotely driven by
 * another device over a channel (the "Terminal Command Table" protocol).
 *
 * Modeled after the reference RBMK terminal renderer: the screen shows a
 * fixed number of *history* lines (default 17, oldest at top / newest at
 * bottom) plus one always-visible *working line* at the very bottom - the
 * line currently being typed, which is its own persistent piece of state
 * (survives closing/reopening the dialog) and always shows the "> " prompt
 * even when empty, unlike history lines which only get the prefix when
 * non-blank.
 *
 * All of this (RorTerminalState + the parsing/execution functions) is DOM-
 * free and directly unit-testable under Node - see terminal.test.js.
 */

if (typeof window === 'undefined' && typeof require === 'function') {
  const rorExports = require('./ror.js');
  global.RoR = rorExports.RoR;
  global.DeviceTypes = rorExports.DeviceTypes;
  global.registerDeviceType = rorExports.registerDeviceType;
  global.formatVal = rorExports.formatVal;
  global.clamp = rorExports.clamp;
  global.stopDrag = rorExports.stopDrag;
}

/* ---------------- Minecraft formatting codes ----------------
 * "§" followed by one character: 0-9/a-f = colour, k = obfuscated, l = bold,
 * m = strikethrough, n = underline, o = italic, r = reset. As in Minecraft,
 * a colour code also clears any active formatting, codes take up no screen
 * width, and an unrecognised or dangling code is dropped silently.
 */

const MC_SECTION = '\u00a7';
const MC_COLORS = {
  '0': '#000000', '1': '#0000AA', '2': '#00AA00', '3': '#00AAAA',
  '4': '#AA0000', '5': '#AA00AA', '6': '#FFAA00', '7': '#AAAAAA',
  '8': '#555555', '9': '#5555FF', 'a': '#55FF55', 'b': '#55FFFF',
  'c': '#FF5555', 'd': '#FF55FF', 'e': '#FFFF55', 'f': '#FFFFFF',
};

function freshFormat() {
  return { color: null, bold: false, italic: false, underline: false, strike: false, obfuscated: false };
}

// Splits text into styled runs: [{ text, color, bold, italic, underline, strike, obfuscated }].
function parseFormattedText(text) {
  const str = String(text);
  const segs = [];
  let fmt = freshFormat();
  let buf = '';
  const flush = () => {
    if (buf) { segs.push(Object.assign({ text: buf }, fmt)); buf = ''; }
  };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch !== MC_SECTION) { buf += ch; continue; }
    if (i + 1 >= str.length) break; // dangling code at the end
    const code = str[++i].toLowerCase();
    flush();
    if (Object.prototype.hasOwnProperty.call(MC_COLORS, code)) {
      fmt = Object.assign(freshFormat(), { color: MC_COLORS[code] });
    } else if (code === 'r') fmt = freshFormat();
    else if (code === 'k') fmt = Object.assign({}, fmt, { obfuscated: true });
    else if (code === 'l') fmt = Object.assign({}, fmt, { bold: true });
    else if (code === 'm') fmt = Object.assign({}, fmt, { strike: true });
    else if (code === 'n') fmt = Object.assign({}, fmt, { underline: true });
    else if (code === 'o') fmt = Object.assign({}, fmt, { italic: true });
    // anything else: ignored
  }
  flush();
  return segs;
}

// Number of on-screen characters in text (formatting codes excluded).
function visibleLength(text) {
  return parseFormattedText(text).reduce((n, s) => n + s.text.length, 0);
}

// Truncates to `width` visible characters, keeping formatting codes intact.
function clipFormatted(text, width) {
  const str = String(text);
  let out = '';
  let visible = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === MC_SECTION) {
      out += str.slice(i, i + 2);
      i++;
      continue;
    }
    if (visible >= width) break;
    out += str[i];
    visible++;
  }
  return out;
}

const OBFUSCATION_CHARS = '!#$%&*+=?@0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
function obfuscate(text) {
  let out = '';
  for (const ch of text) {
    out += ch === ' ' ? ' ' : OBFUSCATION_CHARS[Math.floor(Math.random() * OBFUSCATION_CHARS.length)];
  }
  return out;
}

// Draws the terminal's lines into a <pre> as styled spans. Obfuscated text
// is re-randomised on every call, so it shimmers as the screen refreshes.
function renderTerminalScreen(el, state) {
  const lines = state.renderLines();
  el.textContent = '';
  lines.forEach((line, idx) => {
    parseFormattedText(line).forEach((seg) => {
      const span = document.createElement('span');
      span.textContent = seg.obfuscated ? obfuscate(seg.text) : seg.text;
      if (seg.color) span.style.color = seg.color;
      if (seg.bold) span.style.fontWeight = 'bold';
      if (seg.italic) span.style.fontStyle = 'italic';
      const deco = [];
      if (seg.underline) deco.push('underline');
      if (seg.strike) deco.push('line-through');
      if (deco.length) span.style.textDecoration = deco.join(' ');
      el.appendChild(span);
    });
    if (idx < lines.length - 1) el.appendChild(document.createTextNode('\n'));
  });
}

/* ---------------- Terminal state (screen buffer + CLI state) ---------------- */

const TERMINAL_HISTORY_LIMIT = 100;

class RorTerminalState {
  constructor(options) {
    options = options || {};
    this.width = options.width || 28;
    this.height = options.height || 17;
    // history[0] = most recent history line (just above the working line),
    // history[height-1] = oldest / topmost visible history line.
    this.history = new Array(this.height).fill('');
    this.workingLine = '';   // persistent in-progress typed text
    this.sendChannel = null; // set via `chan <name>`
    this.startValue = null;  // non-null while `start <val>` is active
    this.commandHistory = [];   // previously entered local commands, oldest first
    this.historyIndex = null;   // position while browsing with Up/Down (null = not browsing)
    this.historyDraft = '';     // what was being typed before browsing started
  }

  // Remembers a locally entered command (blank lines and immediate repeats
  // are skipped) and ends any history browsing.
  recordCommand(text) {
    this.historyIndex = null;
    this.historyDraft = '';
    if (String(text).trim() === '') return;
    if (this.commandHistory[this.commandHistory.length - 1] === text) return;
    this.commandHistory.push(text);
    if (this.commandHistory.length > TERMINAL_HISTORY_LIMIT) this.commandHistory.shift();
  }

  // Up: step to an older command. `current` is the text currently in the
  // input, kept as a draft so Down can come back to it. Returns the text to
  // show, or null if there is no history.
  historyPrev(current) {
    if (this.commandHistory.length === 0) return null;
    if (this.historyIndex === null) {
      this.historyDraft = current;
      this.historyIndex = this.commandHistory.length - 1;
    } else {
      this.historyIndex = Math.max(0, this.historyIndex - 1);
    }
    return this.commandHistory[this.historyIndex];
  }

  // Down: step to a newer command, ending on the draft. Returns null if not browsing.
  historyNext() {
    if (this.historyIndex === null) return null;
    if (this.historyIndex < this.commandHistory.length - 1) {
      this.historyIndex++;
      return this.commandHistory[this.historyIndex];
    }
    this.historyIndex = null;
    return this.historyDraft;
  }

  clip(text) {
    // Width counts visible characters only; formatting codes are free.
    return clipFormatted(text, this.width);
  }

  // Changing width only affects future lines. Changing height reflows the
  // history buffer, keeping as many of the most recent (bottom-most) lines
  // as still fit.
  resize(width, height) {
    this.width = Math.max(1, width | 0);
    const newHeight = Math.max(1, height | 0);
    if (newHeight !== this.height) {
      const newHistory = new Array(newHeight).fill('');
      const keep = Math.min(newHeight, this.history.length);
      for (let i = 0; i < keep; i++) newHistory[i] = this.history[i];
      this.history = newHistory;
      this.height = newHeight;
    }
  }

  // Pushes a new line onto the bottom of history, scrolling everything else
  // up and dropping the oldest (topmost) line if the buffer is full.
  appendLine(text) {
    const clipped = this.clip(text);
    for (let i = this.history.length - 1; i > 0; i--) this.history[i] = this.history[i - 1];
    this.history[0] = clipped;
  }

  // Directly pokes one addressable line (1 = bottom-most history line,
  // `height` = topmost), without scrolling anything else. Returns false if
  // the line number is out of range.
  setLine(lineNum, text) {
    if (!Number.isInteger(lineNum) || lineNum < 1 || lineNum > this.height) return false;
    this.history[lineNum - 1] = this.clip(text);
    return true;
  }

  // Only clears the scrollback - a remotely-triggered `clear` should not
  // wipe out whatever the user currently has half-typed.
  clearScreen() {
    this.history = new Array(this.height).fill('');
  }

  // Rendered top-to-bottom: oldest history line first, working line last.
  // History lines only get the "> " prefix when non-blank; the working line
  // always gets it, even empty.
  renderLines() {
    const out = [];
    for (let i = this.history.length - 1; i >= 0; i--) {
      const row = this.history[i];
      out.push(row === '' ? '' : ('> ' + row));
    }
    out.push('> ' + this.clip(this.workingLine));
    return out;
  }
}

/* ---------------- Command parsing / execution ---------------- */

// The four remote "Terminal Command Table" commands. A leading "!"-delimited
// parameter is truncated at a *second* "!" if present, per the docs
// ("any additional exclamation points will be ignored and anything written
// after one will make the message not be sent").
function parseRemoteCommand(raw) {
  const str = String(raw);
  if (str === 'clear') return { type: 'clear' };
  if (str.startsWith('write!')) {
    return { type: 'write', text: str.slice('write!'.length).split('!')[0] };
  }
  const setMatch = str.match(/^set(\d+)!([\s\S]*)$/);
  if (setMatch) {
    return { type: 'set', line: parseInt(setMatch[1], 10), text: setMatch[2].split('!')[0] };
  }
  if (str.startsWith('submit!')) {
    return { type: 'submit', command: str.slice('submit!'.length).split('!')[0] };
  }
  return null;
}

// Executes one locally-typed (or `submit!`-routed) command line: `chan`,
// `send`, `start`, `stop`, `clear`, or anything else (reported as unknown).
// Always echoes the raw text into history first, then any response.
// `ror`, if given, is used for `send`/`start`'s actual channel writes.
function executeLocalCommand(state, rawText, ror) {
  state.appendLine(rawText);
  const trimmed = rawText.trim();
  if (trimmed === '') return;

  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = (spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1)).trim();

  switch (cmd) {
    case 'chan':
      if (!rest) { state.appendLine('Usage: chan <name>'); break; } // 19 chars
      state.sendChannel = rest;
      state.appendLine('Channel: ' + rest);
      break;

    case 'send':
      if (!state.sendChannel) { state.appendLine('No channel selected'); break; } // 20 chars
      if (!rest) { state.appendLine('Usage: send <value>'); break; } // 20 chars
      if (ror) ror.write(state.sendChannel, rest);
      break;

    case 'start':
      if (!state.sendChannel) { state.appendLine('No channel selected'); break; }
      if (!rest) { state.appendLine('Usage: start <value>'); break; } // 21 chars
      state.startValue = rest;
      state.appendLine('Sending: ' + rest);
      break;

    case 'stop':
      state.startValue = null;
      state.appendLine('Stopped');
      break;

    case 'clear':
      state.clearScreen();
      break;

    default:
      state.appendLine('Unknown: ' + cmd);
  }
}

// Dispatches one incoming remote value per the Terminal Command Table.
// Unrecognized values are silently ignored.
function processRemoteCommand(state, raw, ror) {
  const parsed = parseRemoteCommand(raw);
  if (!parsed) return;
  switch (parsed.type) {
    case 'clear':
      state.clearScreen();
      break;
    case 'write':
      state.appendLine(parsed.text);
      break;
    case 'set':
      state.setLine(parsed.line, parsed.text);
      break;
    case 'submit':
      executeLocalCommand(state, parsed.command, ror);
      break;
  }
}

/* ---------------- Device type: RoR Terminal ---------------- */

if (typeof registerDeviceType === 'function') {
  registerDeviceType({
    type: 'rorTerminal',
    label: 'RoR Terminal',

    defaultConfig() {
      return {
        width: 28,
        height: 17,
        controllable: false,
        controlChannel: 'terminal_in',
      };
    },

    // The control-input channel (if enabled) and whatever channel the
    // terminal is currently sending on (set live via `chan`, so it lives on
    // the device instance rather than in config).
    getChannels(config, device) {
      const names = new Set();
      if (config.controllable && config.controlChannel) names.add(config.controlChannel);
      if (device && device._terminalState && device._terminalState.sendChannel) {
        names.add(device._terminalState.sendChannel);
      }
      return Array.from(names);
    },

    render(bodyEl, config, ctx) {
      bodyEl.innerHTML = '';

      if (!ctx._terminalState) {
        ctx._terminalState = new RorTerminalState({ width: config.width, height: config.height });
      }
      const state = ctx._terminalState;
      state.resize(config.width || 28, config.height || 17);

      const title = document.createElement('div');
      title.className = 'device-title';
      title.textContent = 'RoR Terminal';
      bodyEl.appendChild(title);

      const screen = document.createElement('pre');
      screen.className = 'terminal-screen';
      bodyEl.appendChild(screen);

      const refreshScreen = () => {
        renderTerminalScreen(screen, state);
        screen.classList.toggle('terminal-repeating', state.startValue !== null);
      };
      refreshScreen();
      ctx._terminalRefresh = refreshScreen;

      const tickHandler = () => {
        // Continuous send: re-queue every tick while `start` is active.
        if (state.startValue !== null && state.sendChannel) {
          RoR.write(state.sendChannel, state.startValue, ctx.id + ':start');
        }
        // Remote control: only react to a value freshly written *this*
        // tick, not a stale committed value from earlier (otherwise a
        // single `write!` would re-fire forever).
        if (config.controllable && config.controlChannel) {
          const lastTick = RoR.getChannelTick(config.controlChannel);
          if (lastTick !== undefined && lastTick === RoR.getTick()) {
            processRemoteCommand(state, RoR.readCommitted(config.controlChannel), RoR);
          }
        }
        refreshScreen();
        if (DeviceTypes.rorTerminal.onStep) DeviceTypes.rorTerminal.onStep(ctx);
      };
      RoR.on('tick', tickHandler);
      if (ctx && ctx._cleanup) {
        ctx._cleanup.push(() => RoR.off('tick', tickHandler));
        ctx._cleanup.push(() => { ctx._terminalRefresh = null; });
      }
    },

    renderConfig(config, onChange, device) {
      const wrap = document.createElement('div');

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = 'Open Terminal';
      openBtn.addEventListener('click', () => {
        if (DeviceTypes.rorTerminal.onOpenDialog && device) DeviceTypes.rorTerminal.onOpenDialog(device);
      });
      wrap.appendChild(openBtn);

      const mkNumberRow = (labelText, value, onSet) => {
        const row = document.createElement('div');
        row.className = 'config-row';
        const label = document.createElement('label');
        label.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'number';
        input.min = 1;
        input.value = value;
        input.addEventListener('input', () => onSet(Math.max(1, Number(input.value) || 1)));
        row.appendChild(label);
        row.appendChild(input);
        return row;
      };

      wrap.appendChild(mkNumberRow('Width (characters)', config.width || 28, (v) => {
        config.width = v;
        onChange();
      }));
      wrap.appendChild(mkNumberRow('Height (lines)', config.height || 17, (v) => {
        config.height = v;
        onChange();
      }));

      const controllableRow = document.createElement('div');
      controllableRow.className = 'config-row';
      const controllableLabel = document.createElement('label');
      const controllableBox = document.createElement('input');
      controllableBox.type = 'checkbox';
      controllableBox.checked = !!config.controllable;
      controllableBox.addEventListener('change', () => {
        config.controllable = controllableBox.checked;
        onChange();
      });
      controllableLabel.appendChild(controllableBox);
      controllableLabel.appendChild(document.createTextNode(' controllable?'));
      controllableRow.appendChild(controllableLabel);
      wrap.appendChild(controllableRow);

      const channelRow = document.createElement('div');
      channelRow.className = 'config-row';
      const channelLabel = document.createElement('label');
      channelLabel.textContent = 'Control channel (incoming)';
      const channelInput = document.createElement('input');
      channelInput.type = 'text';
      channelInput.value = config.controlChannel || '';
      channelInput.addEventListener('input', () => {
        config.controlChannel = channelInput.value;
        onChange();
      });
      channelRow.appendChild(channelLabel);
      channelRow.appendChild(channelInput);
      wrap.appendChild(channelRow);

      if (device && device._terminalState) {
        const st = device._terminalState;
        const status = document.createElement('p');
        status.className = 'config-empty';
        status.textContent = st.sendChannel
          ? `Sending on '${st.sendChannel}'${st.startValue !== null ? ` (repeating '${st.startValue}')` : ''}`
          : 'No channel selected (use chan <name> in the terminal)';
        wrap.appendChild(status);
      }

      return wrap;
    },
  });
}

/* ---------------- Node export shim (for automated tests) ---------------- */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseFormattedText, visibleLength, clipFormatted, RorTerminalState, parseRemoteCommand, executeLocalCommand, processRemoteCommand };
}