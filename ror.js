/* ror.js
 * Core Redstone-over-Radio (RoR) channel/tick engine, plus the device
 * type registry (Numeric Display, Generic Machine, Programmable Machine).
 * Loaded before main.js, exposes RoR, DeviceTypes, registerDeviceType globally.
 */

const RoR = (() => {
  const channels = {};        // committed channel values, channel name -> value
  const channelLastTick = {}; // channel name -> tick number it was last committed on (for `poll`)
  const pendingWrites = {};   // channel name -> { sourceKey -> value } queued for the next commit
  let tickCount = 0;
  let paused = true;
  let ticksPerSecond = 1;
  let timer = null;
  const listeners = {};

  function on(event, cb) {
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(cb);
  }

  function off(event, cb) {
    if (!listeners[event]) return;
    listeners[event] = listeners[event].filter((fn) => fn !== cb);
  }

  function emit(event, data) {
    (listeners[event] || []).slice().forEach((cb) => cb(data));
  }

  function write(channel, value, sourceKey) {
    if (!channel) return;
    if (!pendingWrites[channel]) pendingWrites[channel] = {};
    const key = (sourceKey !== undefined && sourceKey !== null)
      ? String(sourceKey)
      : ('__anon_' + Math.random().toString(36).slice(2));
    pendingWrites[channel][key] = value;
  }

  function readCommitted(channel) {
    return channels[channel];
  }

  // Commits all pending writes: numeric signals from distinct sources on the
  // same channel in the same tick are summed, non-numeric (or mixed) signals
  // just use the most recently queued value.
  function commitTick() {
    tickCount++;
    for (const ch in pendingWrites) {
      const writesBySource = pendingWrites[ch];
      const keys = Object.keys(writesBySource);
      if (keys.length === 0) continue;
      const vals = keys.map((k) => writesBySource[k]);
      const allNumeric = vals.every((v) => v !== '' && v !== null && v !== undefined && !isNaN(Number(v)));
      let result;
      if (allNumeric && vals.length > 1) {
        result = vals.reduce((sum, v) => sum + Number(v), 0);
      } else {
        result = vals[vals.length - 1];
      }
      channels[ch] = result;
      channelLastTick[ch] = tickCount;
      delete pendingWrites[ch];
    }
    emit('tick', { tick: tickCount, channels });
  }

  function step() {
    commitTick();
  }

  function startTimer() {
    stopTimer();
    // Above 20 tick/s, fire every 50 ms and commit several ticks per slice.
    const fast = ticksPerSecond > 20;
    const sliceMs = fast ? 50 : 1000 / ticksPerSecond;
    const perSlice = fast ? Math.max(1, Math.round(ticksPerSecond * sliceMs / 1000)) : 1;
    timer = setInterval(() => {
      for (let i = 0; i < perSlice; i++) commitTick();
    }, sliceMs);
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function setPaused(p) {
    paused = p;
    if (paused) stopTimer();
    else startTimer();
    emit('pauseChange', { paused });
  }

  function isPaused() {
    return paused;
  }

  function setSpeed(tps) {
    ticksPerSecond = Math.max(1, Number(tps) || 1);
    if (!paused) startTimer();
  }

  function getSpeed() {
    return ticksPerSecond;
  }

  function getTick() {
    return tickCount;
  }

  // The tick number a channel was last committed on - used by `poll` to tell
  // whether a signal is fresh (from the immediately preceding tick) or stale.
  function getChannelTick(channel) {
    return channelLastTick[channel];
  }

  return {
    on,
    off,
    write,
    readCommitted,
    commitTick,
    step,
    setPaused,
    isPaused,
    setSpeed,
    getSpeed,
    getTick,
    getChannelTick,
    channels,
  };
})();

/* ---------------- Device type registry ---------------- */

const DeviceTypes = {};

function registerDeviceType(def) {
  DeviceTypes[def.type] = def;
}

function formatVal(v) {
  return (v === undefined || v === null || v === '') ? '\u2014' : v;
}

function clamp(v, min, max) {
  v = Number(v);
  if (isNaN(v)) return min;
  if (max < min) return min;
  return Math.min(Math.max(v, min), max);
}

// Small helper: stop pointer/mouse events on interactive controls from
// bubbling up to the device's own drag handler.
function stopDrag(el) {
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.addEventListener('mousedown', (e) => e.stopPropagation());
}

/* ----- Numeric Display -----
 * Reads and displays the current value of a single configurable channel.
 */
registerDeviceType({
  type: 'numericDisplay',
  label: 'Numeric Display',

  defaultConfig() {
    return { channel: 'channel1' };
  },

  getChannels(config) {
    return config.channel ? [config.channel] : [];
  },

  render(bodyEl, config, ctx) {
    bodyEl.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = 'Numeric Display';

    const valueEl = document.createElement('div');
    valueEl.className = 'device-value';
    valueEl.textContent = formatVal(RoR.readCommitted(config.channel));

    const chLabel = document.createElement('div');
    chLabel.className = 'device-channel-label';
    chLabel.textContent = 'ch: ' + (config.channel || '-');

    bodyEl.appendChild(title);
    bodyEl.appendChild(valueEl);
    bodyEl.appendChild(chLabel);

    // Keep the displayed value in sync with committed channel values on every tick.
    const updater = () => {
      valueEl.textContent = formatVal(RoR.readCommitted(config.channel));
      chLabel.textContent = 'ch: ' + (config.channel || '-');
    };
    RoR.on('tick', updater);
    if (ctx && ctx._cleanup) ctx._cleanup.push(() => RoR.off('tick', updater));
  },

  renderConfig(config, onChange) {
    const wrap = document.createElement('div');

    const row = document.createElement('div');
    row.className = 'config-row';
    const label = document.createElement('label');
    label.textContent = 'Channel';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = config.channel || '';
    input.addEventListener('input', () => {
      config.channel = input.value;
      onChange();
    });

    row.appendChild(label);
    row.appendChild(input);
    wrap.appendChild(row);
    return wrap;
  },
});

/* ----- Generic Machine -----
 * Sends values to one or more configurable output channels, using either a
 * slider or a plain number input per channel. Separately, it can also watch
 * and display any number of *arbitrary* channels (not just its own outputs)
 * as a number or a fill bar - like several Numeric Displays built in.
 */
registerDeviceType({
  type: 'genericMachine',
  label: 'Generic Machine',

  defaultConfig() {
    return {
      channels: [
        { name: 'channel1', mode: 'slider', min: 0, max: 100, value: 0 },
      ],
      displays: [
        { channel: 'channel1', style: 'number', min: 0, max: 100 },
      ],
    };
  },

  getChannels(config) {
    const names = new Set();
    (config.channels || []).forEach((c) => { if (c.name) names.add(c.name); });
    (config.displays || []).forEach((d) => { if (d.channel) names.add(d.channel); });
    return Array.from(names);
  },

  render(bodyEl, config, ctx) {
    bodyEl.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = 'Generic Machine';
    bodyEl.appendChild(title);

    const tickUpdaters = [];

    // ---- Output controls ----
    (config.channels || []).forEach((chCfg, idx) => {
      const min = Number(chCfg.min ?? 0);
      const max = Number(chCfg.max ?? 100);

      // Clamp the stored value to the current range so a lowered max (or a
      // stale value) can never sneak a number outside [min, max] onto the
      // channel via the slider/input.
      chCfg.value = clamp(chCfg.value ?? 0, min, max);

      const row = document.createElement('div');
      row.className = 'device-channel-row';

      const label = document.createElement('div');
      label.className = 'device-channel-label';
      label.textContent = chCfg.name || ('ch' + (idx + 1));
      row.appendChild(label);

      let inputEl;
      if (chCfg.mode === 'input') {
        inputEl = document.createElement('input');
        inputEl.type = 'number';
      } else {
        inputEl = document.createElement('input');
        inputEl.type = 'range';
      }
      inputEl.min = min;
      inputEl.max = max;
      inputEl.value = chCfg.value;
      stopDrag(inputEl);

      // Each control is its own write "source": repeated input events while
      // dragging replace this control's own contribution instead of piling
      // up, while two different controls/devices on the same channel still
      // sum together at commit time (see RoR.write).
      const sourceKey = (ctx && ctx.id ? ctx.id : 'anon') + ':ctrl' + idx;

      inputEl.addEventListener('input', () => {
        const clamped = clamp(inputEl.value, min, max);
        chCfg.value = clamped;
        inputEl.value = clamped; // reflect the clamp back into the control itself
        RoR.write(chCfg.name, clamped, sourceKey);
      });
      row.appendChild(inputEl);
      bodyEl.appendChild(row);

      // Queue the current value so the channel reflects it after the next tick,
      // even if the user hasn't touched the control yet.
      RoR.write(chCfg.name, chCfg.value, sourceKey);
    });

    // ---- Arbitrary channel displays ----
    (config.displays || []).forEach((dispCfg) => {
      const row = document.createElement('div');
      row.className = 'device-channel-row';

      const label = document.createElement('div');
      label.className = 'device-channel-label';
      label.textContent = dispCfg.channel || '-';
      row.appendChild(label);

      let numberEl = null;
      let barFillEl = null;
      if (dispCfg.style === 'bar') {
        const barOuter = document.createElement('div');
        barOuter.className = 'bar-outer';
        barFillEl = document.createElement('div');
        barFillEl.className = 'bar-fill';
        barOuter.appendChild(barFillEl);
        row.appendChild(barOuter);
      } else {
        numberEl = document.createElement('div');
        numberEl.className = 'device-value-small';
        row.appendChild(numberEl);
      }

      const updateDisplay = () => {
        const committed = RoR.readCommitted(dispCfg.channel);
        if (numberEl) {
          numberEl.textContent = formatVal(committed);
        }
        if (barFillEl) {
          const dMin = Number(dispCfg.min ?? 0);
          const dMax = Number(dispCfg.max ?? 100);
          const num = Number(committed);
          const range = dMax - dMin || 1;
          const pct = isNaN(num) ? 0 : clamp(((num - dMin) / range) * 100, 0, 100);
          barFillEl.style.width = pct + '%';
        }
      };
      updateDisplay();
      tickUpdaters.push(updateDisplay);

      bodyEl.appendChild(row);
    });

    const tickHandler = () => tickUpdaters.forEach((fn) => fn());
    RoR.on('tick', tickHandler);
    if (ctx && ctx._cleanup) ctx._cleanup.push(() => RoR.off('tick', tickHandler));
  },

  renderConfig(config, onChange) {
    const wrap = document.createElement('div');
    config.channels = config.channels || [];
    config.displays = config.displays || [];

    // ---- Output controls section ----
    const channelsHeading = document.createElement('h4');
    channelsHeading.textContent = 'Output controls';
    wrap.appendChild(channelsHeading);

    const list = document.createElement('div');
    list.className = 'channel-config-list';

    function renderChannelList() {
      list.innerHTML = '';
      config.channels.forEach((chCfg, idx) => {
        const item = document.createElement('div');
        item.className = 'channel-config-item';

        // Name
        const nameRow = document.createElement('div');
        nameRow.className = 'config-row';
        const nameLabel = document.createElement('label');
        nameLabel.textContent = 'Channel name';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.value = chCfg.name;
        nameInput.addEventListener('input', () => {
          chCfg.name = nameInput.value;
          onChange();
        });
        nameRow.appendChild(nameLabel);
        nameRow.appendChild(nameInput);

        // Control type
        const modeRow = document.createElement('div');
        modeRow.className = 'config-row';
        const modeLabel = document.createElement('label');
        modeLabel.textContent = 'Control type';
        const modeSelect = document.createElement('select');
        [['slider', 'Slider'], ['input', 'Number Input']].forEach(([val, text]) => {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          if (chCfg.mode === val) opt.selected = true;
          modeSelect.appendChild(opt);
        });
        modeSelect.addEventListener('change', () => {
          chCfg.mode = modeSelect.value;
          onChange();
        });
        modeRow.appendChild(modeLabel);
        modeRow.appendChild(modeSelect);

        // Min / Max
        const minRow = document.createElement('div');
        minRow.className = 'config-row';
        const minLabel = document.createElement('label');
        minLabel.textContent = 'Min';
        const minInput = document.createElement('input');
        minInput.type = 'number';
        minInput.value = chCfg.min ?? 0;
        minInput.addEventListener('input', () => {
          chCfg.min = Number(minInput.value);
          onChange();
        });
        minRow.appendChild(minLabel);
        minRow.appendChild(minInput);

        const maxRow = document.createElement('div');
        maxRow.className = 'config-row';
        const maxLabel = document.createElement('label');
        maxLabel.textContent = 'Max';
        const maxInput = document.createElement('input');
        maxInput.type = 'number';
        maxInput.value = chCfg.max ?? 100;
        maxInput.addEventListener('input', () => {
          chCfg.max = Number(maxInput.value);
          onChange();
        });
        maxRow.appendChild(maxLabel);
        maxRow.appendChild(maxInput);

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.textContent = 'Remove channel';
        removeBtn.addEventListener('click', () => {
          config.channels.splice(idx, 1);
          renderChannelList();
          onChange();
        });

        item.appendChild(nameRow);
        item.appendChild(modeRow);
        item.appendChild(minRow);
        item.appendChild(maxRow);
        item.appendChild(removeBtn);
        list.appendChild(item);
      });
    }
    renderChannelList();

    const addChannelBtn = document.createElement('button');
    addChannelBtn.type = 'button';
    addChannelBtn.textContent = '+ Add channel';
    addChannelBtn.addEventListener('click', () => {
      config.channels.push({
        name: 'channel' + (config.channels.length + 1),
        mode: 'slider',
        min: 0,
        max: 100,
        value: 0,
      });
      renderChannelList();
      onChange();
    });

    wrap.appendChild(list);
    wrap.appendChild(addChannelBtn);

    // ---- Arbitrary channel displays section ----
    const displaysHeading = document.createElement('h4');
    displaysHeading.textContent = 'Channel displays';
    wrap.appendChild(displaysHeading);

    const displaysInfo = document.createElement('p');
    displaysInfo.className = 'config-empty';
    displaysInfo.textContent = 'Watch any channel (including ones this machine doesn\'t send to) and show its value as a number or a bar.';
    wrap.appendChild(displaysInfo);

    const displayList = document.createElement('div');
    displayList.className = 'channel-config-list';

    function renderDisplayList() {
      displayList.innerHTML = '';
      config.displays.forEach((dispCfg, idx) => {
        const item = document.createElement('div');
        item.className = 'channel-config-item';

        const chanRow = document.createElement('div');
        chanRow.className = 'config-row';
        const chanLabel = document.createElement('label');
        chanLabel.textContent = 'Channel to watch';
        const chanInput = document.createElement('input');
        chanInput.type = 'text';
        chanInput.value = dispCfg.channel || '';
        chanInput.addEventListener('input', () => {
          dispCfg.channel = chanInput.value;
          onChange();
        });
        chanRow.appendChild(chanLabel);
        chanRow.appendChild(chanInput);

        const styleRow = document.createElement('div');
        styleRow.className = 'config-row';
        const styleLabel = document.createElement('label');
        styleLabel.textContent = 'Show as';
        const styleSelect = document.createElement('select');
        [['number', 'Number'], ['bar', 'Bar']].forEach(([val, text]) => {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          if ((dispCfg.style || 'number') === val) opt.selected = true;
          styleSelect.appendChild(opt);
        });
        styleSelect.addEventListener('change', () => {
          dispCfg.style = styleSelect.value;
          onChange();
        });
        styleRow.appendChild(styleLabel);
        styleRow.appendChild(styleSelect);

        const minRow = document.createElement('div');
        minRow.className = 'config-row';
        const minLabel = document.createElement('label');
        minLabel.textContent = 'Bar min';
        const minInput = document.createElement('input');
        minInput.type = 'number';
        minInput.value = dispCfg.min ?? 0;
        minInput.addEventListener('input', () => {
          dispCfg.min = Number(minInput.value);
          onChange();
        });
        minRow.appendChild(minLabel);
        minRow.appendChild(minInput);

        const maxRow = document.createElement('div');
        maxRow.className = 'config-row';
        const maxLabel = document.createElement('label');
        maxLabel.textContent = 'Bar max';
        const maxInput = document.createElement('input');
        maxInput.type = 'number';
        maxInput.value = dispCfg.max ?? 100;
        maxInput.addEventListener('input', () => {
          dispCfg.max = Number(maxInput.value);
          onChange();
        });
        maxRow.appendChild(maxLabel);
        maxRow.appendChild(maxInput);

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.textContent = 'Remove display';
        removeBtn.addEventListener('click', () => {
          config.displays.splice(idx, 1);
          renderDisplayList();
          onChange();
        });

        item.appendChild(chanRow);
        item.appendChild(styleRow);
        item.appendChild(minRow);
        item.appendChild(maxRow);
        item.appendChild(removeBtn);
        displayList.appendChild(item);
      });
    }
    renderDisplayList();

    const addDisplayBtn = document.createElement('button');
    addDisplayBtn.type = 'button';
    addDisplayBtn.textContent = '+ Add display';
    addDisplayBtn.addEventListener('click', () => {
      config.displays.push({ channel: '', style: 'number', min: 0, max: 100 });
      renderDisplayList();
      onChange();
    });

    wrap.appendChild(displayList);
    wrap.appendChild(addDisplayBtn);

    return wrap;
  },
});


/* ----- Programmable Machine -----
 * Runs user-supplied JS once per tick. The code is executed inside a Web
 * Worker (a separate global scope, no DOM/window access) via `new Function`,
 * and only gets `get`/`set`/`state`/`log` handles - it never receives a
 * reference to RoR, the page, or any other object, so it cannot reach
 * outside its sandbox except through those four functions. If Workers
 * aren't available (some restricted file:// setups) it falls back to
 * running in-page, which is *not* isolated - this is noted in the UI.
 */

const DEFAULT_PM_CODE = [
  '// Available helpers:',
  '//   get(channel)          -> read the committed value of a channel',
  '//   set(channel, value)   -> queue a value to send to a channel',
  '//   state                 -> plain object that persists between ticks',
  '//   log(...)              -> leave a short debug message',
  '',
  "const v = Number(get('input')) || 0;",
  "set('output', v * 2);",
  '',
].join('\n');

const pmInstances = {}; // device.id -> device object, for routing worker results back

function registerPMInstance(device) {
  pmInstances[device.id] = device;
}
function unregisterPMInstance(id) {
  delete pmInstances[id];
}

const PM_WORKER_SOURCE = [
  'self.onmessage = function (e) {',
  '  var id = e.data.id;',
  '  var code = e.data.code;',
  '  var channels = e.data.channels;',
  '  var state = e.data.state;',
  '  var writes = [];',
  '  var logs = [];',
  '  var nextState = state || {};',
  '  var error = null;',
  '  try {',
  '    var get = function (name) { return channels[name]; };',
  '    var set = function (name, value) { writes.push({ channel: name, value: value }); };',
  '    var log = function () { logs.push(Array.prototype.map.call(arguments, String).join(" ")); };',
  '    var fn = new Function("get", "set", "state", "log", code);',
  '    var result = fn(get, set, nextState, log);',
  '    if (result && typeof result === "object") nextState = result;',
  '  } catch (err) {',
  '    error = err && err.message ? err.message : String(err);',
  '  }',
  '  self.postMessage({ id: id, writes: writes, state: nextState, error: error, logs: logs });',
  '};',
].join('\n');

let pmWorker = null;
let pmWorkerFailed = false;

function getPMWorker() {
  if (pmWorker || pmWorkerFailed) return pmWorker;
  try {
    const blob = new Blob([PM_WORKER_SOURCE], { type: 'application/javascript' });
    pmWorker = new Worker(URL.createObjectURL(blob));
    pmWorker.onmessage = (e) => handlePMResult(e.data);
    pmWorker.onerror = () => { pmWorkerFailed = true; pmWorker = null; };
  } catch (err) {
    pmWorkerFailed = true;
    pmWorker = null;
  }
  return pmWorker;
}

function handlePMResult(data) {
  const { id, writes, state, error, logs } = data;
  const device = pmInstances[id];
  if (!device) return;
  (writes || []).forEach((w) => RoR.write(w.channel, w.value, id + ':' + w.channel));
  device.config.state = state || {};
  device._pmLastError = error || null;
  device._pmLastLogs = logs || [];
  if (device._pmStatusEl) {
    device._pmStatusEl.textContent = error ? ('Error: ' + error) : 'OK';
    device._pmStatusEl.classList.toggle('device-status-error', !!error);
  }
  if (DeviceTypes.programmableMachine && DeviceTypes.programmableMachine.onResult) {
    DeviceTypes.programmableMachine.onResult(device, { error, logs });
  }
}

// Fallback used only if Web Workers are unavailable - NOT sandboxed from the page.
function runPMInline(device, config) {
  const channels = Object.assign({}, RoR.channels);
  const writes = [];
  const logs = [];
  let nextState = config.state || {};
  let error = null;
  try {
    const get = (name) => channels[name];
    const set = (name, value) => writes.push({ channel: name, value });
    const log = (...args) => logs.push(args.map(String).join(' '));
    const fn = new Function('get', 'set', 'state', 'log', config.code || '');
    const result = fn(get, set, nextState, log);
    if (result && typeof result === 'object') nextState = result;
  } catch (err) {
    error = err.message;
  }
  handlePMResult({ id: device.id, writes, state: nextState, error, logs });
}

function runProgrammableMachine(device, config) {
  const worker = getPMWorker();
  if (worker) {
    worker.postMessage({
      id: device.id,
      code: config.code || '',
      channels: Object.assign({}, RoR.channels),
      state: config.state || {},
    });
  } else {
    runPMInline(device, config);
  }
}

registerDeviceType({
  type: 'programmableMachine',
  label: 'Programmable Machine',

  defaultConfig() {
    return {
      code: DEFAULT_PM_CODE,
      state: {},
    };
  },

  // Best-effort static scan of the code for get('x') / set('x', ...) calls,
  // used only to draw connection lines - the real channels touched can only
  // be known by actually running the code.
  getChannels(config) {
    const code = config.code || '';
    const names = new Set();
    const regex = /\b(?:get|set)\s*\(\s*(['"`])([^'"`]+)\1/g;
    let m;
    while ((m = regex.exec(code))) names.add(m[2]);
    return Array.from(names);
  },

  render(bodyEl, config, ctx) {
    bodyEl.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = 'Programmable Machine';
    bodyEl.appendChild(title);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = 'Edit Code';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (DeviceTypes.programmableMachine.onEditRequest) {
        DeviceTypes.programmableMachine.onEditRequest(ctx);
      }
    });
    bodyEl.appendChild(editBtn);

    const statusEl = document.createElement('div');
    statusEl.className = 'device-status';
    statusEl.textContent = ctx && ctx._pmLastError ? ('Error: ' + ctx._pmLastError) : 'OK';
    if (ctx && ctx._pmLastError) statusEl.classList.add('device-status-error');
    bodyEl.appendChild(statusEl);
    if (ctx) ctx._pmStatusEl = statusEl;

    if (ctx && ctx.id) {
      registerPMInstance(ctx);
      if (ctx._cleanup) ctx._cleanup.push(() => unregisterPMInstance(ctx.id));
    }

    const tickHandler = () => runProgrammableMachine(ctx, config);
    RoR.on('tick', tickHandler);
    if (ctx && ctx._cleanup) ctx._cleanup.push(() => RoR.off('tick', tickHandler));
  },

  renderConfig(config, onChange, device) {
    const wrap = document.createElement('div');

    const info = document.createElement('p');
    info.className = 'config-empty';
    info.textContent = 'This device runs your JS code once per tick. Open the code editor to change it.';
    wrap.appendChild(info);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = 'Open Code Editor';
    editBtn.addEventListener('click', () => {
      if (DeviceTypes.programmableMachine.onEditRequest && device) {
        DeviceTypes.programmableMachine.onEditRequest(device);
      }
    });
    wrap.appendChild(editBtn);

    if (device && device._pmLastError) {
      const err = document.createElement('p');
      err.className = 'config-empty device-status-error';
      err.textContent = 'Last error: ' + device._pmLastError;
      wrap.appendChild(err);
    }

    return wrap;
  },
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { RoR, DeviceTypes, registerDeviceType, formatVal, clamp, stopDrag };
}