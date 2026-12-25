/* main.js
 * UI layer on top of ror.js: placing/dragging/selecting devices on the
 * canvas, rendering the config panel, the searchable device library,
 * connection lines between devices sharing a channel, the header's tick
 * controls, the settings dialog, and the Programmable Machine code editor.
 */

document.addEventListener('DOMContentLoaded', () => {

  // MS-ES1.1 syntax highlighting for the AUTOCAL editor: comments, the
  // fixed set of commands (only at the start of a line, since that's the
  // only place a command can appear), $variable$ substitutions, numbers
  // (including exponential notation), and true/false.
  let autocalModeAvailable = false;
  if (typeof CodeMirror !== 'undefined' && typeof CodeMirror.defineSimpleMode === 'function') {
    CodeMirror.defineSimpleMode('mses1', {
      start: [
        { regex: /#.*/, token: 'comment' },
        { regex: /\$[^$]*\$/, token: 'variable-2' },
        {
          regex: /\b(?:nop|clockspeed|dest|jmpif|jmpnot|jmp|endtick|shutdown|load|save|buffer|push|pop|peek|evalr|eval|rounddown|floor|roundup|ceil|round|nearest|concat|geb|leb|gtb|ltb|eq|splitter|splitcount|split|length|first|last|send|listen|poll|worldtime)\b/,
          token: 'keyword',
          sol: true,
        },
        { regex: /\b(?:true|false)\b/, token: 'atom' },
        { regex: /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, token: 'number' },
      ],
    });
    autocalModeAvailable = true;
  }

  const canvasWrapper = document.getElementById('canvas-wrapper');
  const canvasEl = document.getElementById('canvas');
  const devicesLayer = document.getElementById('devices-layer');
  const connectionsLayer = document.getElementById('connections-layer');
  const configContent = document.getElementById('config-content');
  const deviceListEl = document.getElementById('device-list');
  const deviceSearchEl = document.getElementById('device-search');

  const pauseBtn = document.getElementById('tick-pause-btn');
  const stepBtn = document.getElementById('tick-step-btn');
  const speedInput = document.getElementById('tick-speed-input');
  const speedValueEl = document.getElementById('tick-speed-value');
  const tickCounterEl = document.getElementById('tick-counter');

  const settingsBtn = document.getElementById('settings-btn');
  const settingsDialog = document.getElementById('settings-dialog');
  const settingsCloseBtn = document.getElementById('settings-close-btn');

  const state = {
    devices: [],   // { id, type, x, y, config, _cleanup }
    selectedId: null,
    nextId: 1,
  };

  /* ---------------- Persistence (localStorage) ---------------- */

  const STORAGE_KEY = 'ror-autocal-emulator:v1';
  let saveTimer = null;

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      const data = {
        version: 1,
        nextId: state.nextId,
        devices: state.devices.map((d) => ({ id: d.id, type: d.type, x: d.x, y: d.y, config: d.config })),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (err) { /* storage full/unavailable: persistence is best-effort */ }
  }

  // Debounced so typing in the editor or dragging doesn't write on every event.
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 300);
  }

  function loadSaved() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.devices)) return;
      let maxId = 0;
      data.devices.forEach((saved) => {
        const def = DeviceTypes[saved.type];
        if (!def || typeof saved.id !== 'string') return;
        const device = {
          id: saved.id,
          type: saved.type,
          x: Math.max(0, Number(saved.x) || 0),
          y: Math.max(0, Number(saved.y) || 0),
          // Defaults first so configs saved by older versions gain new fields.
          config: Object.assign(def.defaultConfig(), saved.config || {}),
        };
        delete device.config.maxClockSpeed; // now a global setting
        state.devices.push(device);
        renderDevice(device);
        const m = /^dev(\d+)$/.exec(device.id);
        if (m) maxId = Math.max(maxId, Number(m[1]));
      });
      state.nextId = Math.max(Number(data.nextId) || 1, maxId + 1);
      updateConnections();
    } catch (err) { /* corrupt save: start with an empty workspace */ }
  }

  function resetWorkspace() {
    state.devices.slice().forEach((d) => deleteDevice(d.id));
    state.nextId = 1;
    try { localStorage.removeItem(STORAGE_KEY); } catch (err) { /* ignore */ }
  }

  window.addEventListener('beforeunload', saveNow);
  // Slider / number-input values on devices live in config but don't go through onChange.
  devicesLayer.addEventListener('input', scheduleSave);
  devicesLayer.addEventListener('change', scheduleSave);

  /* ---------------- Device creation / rendering ---------------- */

  function createDevice(type, x, y) {
    const def = DeviceTypes[type];
    if (!def) return null;
    const device = {
      id: 'dev' + (state.nextId++),
      type,
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      config: def.defaultConfig(),
    };
    state.devices.push(device);
    renderDevice(device);
    updateConnections();
    selectDevice(device.id);
    scheduleSave();
    return device;
  }

  function renderDevice(device) {
    let el = document.getElementById(device.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'device';
      el.id = device.id;
      el.dataset.type = device.type;

      const body = document.createElement('div');
      body.className = 'device-body';
      el.appendChild(body);

      devicesLayer.appendChild(el);
      attachDragHandlers(el, device);

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        selectDevice(device.id);
        const def = DeviceTypes[device.type];
        if (def && def.onDeviceClick && !e.target.closest('button, input, select, textarea')) {
          def.onDeviceClick(device);
        }
      });
    }

    el.style.left = device.x + 'px';
    el.style.top = device.y + 'px';

    // Tear down any listeners the previous render registered (tick
    // subscriptions, worker registrations, etc.) before re-rendering.
    if (device._cleanup) {
      device._cleanup.forEach((fn) => { try { fn(); } catch (err) { /* ignore */ } });
    }
    device._cleanup = [];

    const def = DeviceTypes[device.type];
    const body = el.querySelector('.device-body');
    def.render(body, device.config, device);

    el.classList.toggle('selected', state.selectedId === device.id);
  }

  function deleteDevice(id) {
    const device = state.devices.find((d) => d.id === id);
    if (device && device._cleanup) {
      device._cleanup.forEach((fn) => { try { fn(); } catch (err) { /* ignore */ } });
    }
    state.devices = state.devices.filter((d) => d.id !== id);
    const el = document.getElementById(id);
    if (el) el.remove();
    if (state.selectedId === id) state.selectedId = null;
    if (editingDevice && editingDevice.id === id) {
      closeCodeEditor();
    }
    if (typeof autocalEditingDevice !== 'undefined' && autocalEditingDevice && autocalEditingDevice.id === id) {
      closeAutocalDialog();
    }
    if (typeof autocalDebugDevice !== 'undefined' && autocalDebugDevice && autocalDebugDevice.id === id) {
      closeAutocalDebug();
    }
    if (typeof terminalEditingDevice !== 'undefined' && terminalEditingDevice && terminalEditingDevice.id === id) {
      closeTerminalDialog();
    }
    renderConfigPanel();
    updateConnections();
    scheduleSave();
  }

  /* ---------------- Dragging ---------------- */

  function attachDragHandlers(el, device) {
    let dragging = false;
    let startX = 0, startY = 0, origX = 0, origY = 0;

    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('input, select, button, textarea')) return;
      dragging = true;
      el.setPointerCapture(e.pointerId);
      startX = e.clientX;
      startY = e.clientY;
      origX = device.x;
      origY = device.y;
      selectDevice(device.id);
    });

    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      device.x = Math.max(0, origX + dx);
      device.y = Math.max(0, origY + dy);
      el.style.left = device.x + 'px';
      el.style.top = device.y + 'px';
      updateConnections();
    });

    function endDrag(e) {
      const moved = dragging;
      dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (moved) scheduleSave();
    }
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
  }

  /* ---------------- Selection & config panel ---------------- */

  function selectDevice(id) {
    state.selectedId = id;
    document.querySelectorAll('.device').forEach((d) => {
      d.classList.toggle('selected', d.id === id);
    });
    renderConfigPanel();
  }

  function renderConfigPanel() {
    configContent.innerHTML = '';
    const device = state.devices.find((d) => d.id === state.selectedId);

    if (!device) {
      const p = document.createElement('p');
      p.className = 'config-empty';
      p.textContent = 'Select a device on the canvas to configure it.';
      configContent.appendChild(p);
      return;
    }

    const def = DeviceTypes[device.type];

    const header = document.createElement('h3');
    header.textContent = def.label + ' \u2014 ' + device.id;
    configContent.appendChild(header);

    const onChange = () => {
      renderDevice(device);
      updateConnections();
      scheduleSave();
    };

    const configForm = def.renderConfig(device.config, onChange, device);
    configContent.appendChild(configForm);

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.textContent = 'Delete device';
    deleteBtn.addEventListener('click', () => deleteDevice(device.id));
    configContent.appendChild(deleteBtn);
  }

  canvasEl.addEventListener('click', () => {
    state.selectedId = null;
    document.querySelectorAll('.device').forEach((d) => d.classList.remove('selected'));
    renderConfigPanel();
  });

  /* ---------------- Connection lines ---------------- */

  function channelColor(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash * 31 + name.charCodeAt(i)) | 0;
    }
    const hue = Math.abs(hash) % 360;
    return `hsl(${hue}, 70%, 45%)`;
  }

  function updateConnections() {
    connectionsLayer.innerHTML = '';
    const channelMap = {}; // channel name -> array of {x, y} centers

    state.devices.forEach((device) => {
      const def = DeviceTypes[device.type];
      const channels = (def.getChannels(device.config, device) || []).filter(Boolean);
      const el = document.getElementById(device.id);
      if (!el) return;

      const cx = device.x + el.offsetWidth / 2;
      const cy = device.y + el.offsetHeight / 2;

      channels.forEach((ch) => {
        if (!channelMap[ch]) channelMap[ch] = [];
        channelMap[ch].push({ x: cx, y: cy });
      });
    });

    Object.keys(channelMap).forEach((ch) => {
      const pts = channelMap[ch];
      if (pts.length < 2) return;
      const color = channelColor(ch);
      for (let i = 0; i < pts.length - 1; i++) {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('x1', pts[i].x);
        line.setAttribute('y1', pts[i].y);
        line.setAttribute('x2', pts[i + 1].x);
        line.setAttribute('y2', pts[i + 1].y);
        line.setAttribute('stroke', color);
        line.setAttribute('stroke-width', '2');
        connectionsLayer.appendChild(line);
      }
    });
  }

  /* ---------------- Device library (bottom panel) ---------------- */

  function renderDeviceList(filter) {
    const f = (filter || '').toLowerCase();
    deviceListEl.innerHTML = '';
    Object.values(DeviceTypes)
      .filter((def) => def.label.toLowerCase().includes(f))
      .forEach((def) => {
        const item = document.createElement('div');
        item.className = 'device-list-item';
        item.textContent = def.label;
        item.draggable = true;

        item.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', def.type);
        });

        item.addEventListener('click', () => {
          const x = canvasWrapper.scrollLeft + 100;
          const y = canvasWrapper.scrollTop + 100;
          createDevice(def.type, x, y);
        });

        deviceListEl.appendChild(item);
      });
  }

  deviceSearchEl.addEventListener('input', () => renderDeviceList(deviceSearchEl.value));

  canvasEl.addEventListener('dragover', (e) => e.preventDefault());
  canvasEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('text/plain');
    if (!type) return;
    const rect = canvasEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    createDevice(type, x, y);
  });

  /* ---------------- Tick controls (header) ---------------- */

  pauseBtn.addEventListener('click', () => {
    const nowPaused = !RoR.isPaused();
    RoR.setPaused(nowPaused);
    pauseBtn.textContent = nowPaused ? 'Resume' : 'Pause';
  });

  stepBtn.addEventListener('click', () => RoR.step());

  speedInput.addEventListener('input', () => {
    const v = Number(speedInput.value);
    RoR.setSpeed(v);
    speedValueEl.textContent = v + ' tick/s';
  });

  RoR.on('tick', ({ tick }) => {
    tickCounterEl.textContent = 'Tick: ' + tick;
    updateConnections();
  });

  RoR.setSpeed(Number(speedInput.value));
  RoR.setPaused(true); // start paused; user presses Resume/Step to run

  /* ---------------- Settings dialog ---------------- */

  // Global AUTOCAL limits (stored separately from the workspace so that
  // "Reset workspace" doesn't touch them).
  const SETTINGS_KEY = 'ror-autocal-emulator:settings:v1';
  const settingInputs = {
    maxClockSpeed: document.getElementById('setting-max-clock'),
    maxStackSize: document.getElementById('setting-max-stack'),
    maxBufferLength: document.getElementById('setting-max-buffer'),
  };

  function loadSettings() {
    try {
      const data = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (!data) return;
      Object.keys(AutocalSettings).forEach((k) => {
        const v = Math.floor(Number(data[k]));
        if (v >= 1) AutocalSettings[k] = v;
      });
    } catch (err) { /* ignore corrupt settings */ }
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(AutocalSettings)); } catch (err) { /* ignore */ }
  }

  Object.keys(settingInputs).forEach((k) => {
    const input = settingInputs[k];
    input.addEventListener('input', () => {
      const v = Math.floor(Number(input.value));
      if (v >= 1) { AutocalSettings[k] = v; saveSettings(); }
    });
    input.addEventListener('change', () => { input.value = AutocalSettings[k]; }); // snap invalid entries back
  });

  settingsBtn.addEventListener('click', () => settingsDialog.showModal());
  const resetWorkspaceBtn = document.getElementById('reset-workspace-btn');
  resetWorkspaceBtn.addEventListener('click', () => {
    if (confirm('Remove all devices and clear the saved workspace?')) {
      resetWorkspace();
      settingsDialog.close();
    }
  });
  settingsCloseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    settingsDialog.close();
  });

  /* ---------------- Programmable Machine code editor ---------------- */

  const codeEditorDialog = document.getElementById('code-editor-dialog');
  const codeEditorTitle = document.getElementById('code-editor-title');
  const codeEditorContainer = document.getElementById('code-editor-container');
  const codeEditorStatus = document.getElementById('code-editor-status');
  const codeEditorCloseBtn = document.getElementById('code-editor-close-btn');

  let codeMirrorInstance = null;
  let editingDevice = null;

  function updateEditorStatus(error, logs) {
    if (!codeEditorStatus) return;
    if (error) {
      codeEditorStatus.textContent = 'Error: ' + error;
      codeEditorStatus.classList.add('device-status-error');
    } else {
      codeEditorStatus.classList.remove('device-status-error');
      codeEditorStatus.textContent = (logs && logs.length) ? ('log: ' + logs.join(' | ')) : 'OK';
    }
  }

  function openCodeEditor(device) {
    editingDevice = device;
    codeEditorTitle.textContent = 'Programmable Machine \u2014 ' + device.id;
    codeEditorDialog.showModal();

    if (typeof CodeMirror === 'undefined') {
      codeEditorContainer.textContent = 'Code editor failed to load (check your network connection).';
      return;
    }

    if (!codeMirrorInstance) {
      codeEditorContainer.innerHTML = '';
      codeMirrorInstance = CodeMirror(codeEditorContainer, {
        value: device.config.code || '',
        mode: 'javascript',
        lineNumbers: true,
        indentUnit: 2,
        tabSize: 2,
      });
      codeMirrorInstance.on('change', () => {
        if (editingDevice) {
          editingDevice.config.code = codeMirrorInstance.getValue();
          scheduleSave();
        }
      });
    } else {
      codeMirrorInstance.setValue(device.config.code || '');
    }

    updateEditorStatus(device._pmLastError, device._pmLastLogs);
    setTimeout(() => codeMirrorInstance && codeMirrorInstance.refresh(), 0);
  }

  function closeCodeEditor() {
    editingDevice = null;
    if (codeEditorDialog.open) codeEditorDialog.close();
  }

  codeEditorCloseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    closeCodeEditor();
  });
  codeEditorDialog.addEventListener('close', () => { editingDevice = null; });

  if (DeviceTypes.programmableMachine) {
    DeviceTypes.programmableMachine.onEditRequest = (device) => openCodeEditor(device);
    DeviceTypes.programmableMachine.onResult = (device, { error, logs }) => {
      if (editingDevice && editingDevice.id === device.id) {
        updateEditorStatus(error, logs);
      }
    };
  }

  /* ---------------- AUTOCAL dialog ---------------- */

  const autocalDialog = document.getElementById('autocal-dialog');
  const autocalDialogTitle = document.getElementById('autocal-dialog-title');
  const autocalEditorContainer = document.getElementById('autocal-editor-container');
  const autocalPowerBtn = document.getElementById('autocal-power-btn');
  const autocalDialogStatus = document.getElementById('autocal-dialog-status');
  const autocalCloseBtn = document.getElementById('autocal-dialog-close-btn');

  let autocalCM = null;
  let autocalHighlightedLine = null;
  let autocalHighlightClass = null;
  let autocalEditingDevice = null;

  // Which source line to point at for a given interpreter state, and how.
  function getAutocalMarker(interp) {
    if (!interp) return null;
    if (interp.running) {
      return (interp.pc >= 0 && interp.pc < interp.lines.length) ? { line: interp.pc, kind: 'current' } : null;
    }
    if (interp.halted) {
      if (interp.errorLine !== null) return { line: interp.errorLine, kind: 'error' };
      if (interp.lastLine !== null) return { line: interp.lastLine, kind: 'stopped' };
    }
    return null;
  }

  // Shared by the dialogs: refresh everything showing this device after a
  // manual action (power, step...) that didn't come from a RoR tick.
  function afterAutocalAction(device) {
    if (device._autocalUpdateStatus) device._autocalUpdateStatus();
    refreshAutocalDialog(device);
    refreshAutocalDebug(device);
  }

  function refreshAutocalDialog(device) {
    if (!autocalEditingDevice || autocalEditingDevice.id !== device.id) return;
    const interp = device._interpreter;
    const running = !!(interp && interp.running);

    autocalPowerBtn.textContent = running ? 'Power Off' : 'Power On';
    autocalDialogStatus.classList.remove('device-status-error');
    if (!interp) {
      autocalDialogStatus.textContent = 'Off';
    } else if (interp.running) {
      autocalDialogStatus.textContent = 'Running \u2014 line ' + (interp.pc + 1) + ' (clock speed ' + interp.clockSpeed + ')';
    } else if (interp.halted && interp.lastError) {
      const ln = interp.errorLine !== null ? interp.errorLine : interp.pc;
      autocalDialogStatus.textContent = 'Halted on line ' + (ln + 1) + ': ' + interp.lastError;
      autocalDialogStatus.classList.add('device-status-error');
    } else if (interp.halted && interp.lastLine !== null) {
      autocalDialogStatus.textContent = 'Off \u2014 stopped at line ' + (interp.lastLine + 1);
    } else {
      autocalDialogStatus.textContent = 'Off';
    }

    if (autocalCM) {
      autocalCM.setOption('readOnly', running);
      if (autocalHighlightedLine !== null) {
        autocalCM.removeLineClass(autocalHighlightedLine, 'background', autocalHighlightClass);
        autocalHighlightedLine = null;
        autocalHighlightClass = null;
      }
      // While running: the line about to execute. After halting: keep showing
      // the line that failed (in red) or, for a normal stop, the last line run.
      const marker = getAutocalMarker(interp);
      const line = marker ? marker.line : null;
      const cls = marker ? 'cm-autocal-' + marker.kind + '-line' : null;
      if (line !== null && line < autocalCM.lineCount()) {
        autocalCM.addLineClass(line, 'background', cls);
        autocalHighlightedLine = line;
        autocalHighlightClass = cls;
        autocalCM.scrollIntoView({ line, ch: 0 }, 60);
      }
    }
  }

  function openAutocalDialog(device) {
    autocalEditingDevice = device;
    autocalDialogTitle.textContent = 'AUTOCAL \u2014 ' + device.id;
    autocalDialog.showModal();

    if (typeof CodeMirror === 'undefined') {
      autocalEditorContainer.textContent = 'Code editor failed to load (check your network connection).';
    } else {
      if (!autocalCM) {
        autocalEditorContainer.innerHTML = '';
        autocalCM = CodeMirror(autocalEditorContainer, {
          value: device.config.code || '',
          mode: autocalModeAvailable ? 'mses1' : null, // fall back to plain text if the simple-mode addon didn't load
          lineNumbers: true,
          indentUnit: 2,
          tabSize: 2,
        });
        autocalCM.on('change', (cm, change) => {
          const dev = autocalEditingDevice;
          if (dev && !(dev._interpreter && dev._interpreter.running)) {
            dev.config.code = autocalCM.getValue();
            scheduleSave();
            // A user edit invalidates the remembered line; ignore programmatic setValue.
            if (change.origin !== 'setValue' && dev._interpreter) {
              dev._interpreter.clearLastLine();
              refreshAutocalDialog(dev);
            }
          }
        });
      } else {
        autocalHighlightedLine = null;
        autocalHighlightClass = null;
        autocalCM.setValue(device.config.code || '');
      }
      setTimeout(() => autocalCM && autocalCM.refresh(), 0);
    }

    refreshAutocalDialog(device);
  }

  function closeAutocalDialog() {
    autocalEditingDevice = null;
    if (autocalDialog.open) autocalDialog.close();
  }

  function toggleAutocalPower(device) {
    if (!device || !device._interpreter) return;
    const interp = device._interpreter;
    if (interp.running) {
      interp.powerOff(null);
    } else {
      interp.setCode(device.config.code || '');
      interp.powerOn();
    }
    afterAutocalAction(device);
  }

  autocalPowerBtn.addEventListener('click', () => toggleAutocalPower(autocalEditingDevice));
  document.getElementById('autocal-debug-open-btn').addEventListener('click', () => {
    if (autocalEditingDevice) openAutocalDebug(autocalEditingDevice);
  });

  autocalCloseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    closeAutocalDialog();
  });
  autocalDialog.addEventListener('close', () => { autocalEditingDevice = null; });

  if (DeviceTypes.autocal) {
    DeviceTypes.autocal.onOpenDialog = (device) => openAutocalDialog(device);
    DeviceTypes.autocal.onDeviceClick = (device) => openAutocalDialog(device);
    DeviceTypes.autocal.onStep = (device) => { refreshAutocalDialog(device); refreshAutocalDebug(device); };
    DeviceTypes.autocal.onOpenDebug = (device) => openAutocalDebug(device);
  }

  /* ---------------- AUTOCAL debugger dialog ---------------- */

  const debugDialog = document.getElementById('autocal-debug-dialog');
  const debugTitle = document.getElementById('autocal-debug-title');
  const debugPowerBtn = document.getElementById('autocal-debug-power-btn');
  const debugHold = document.getElementById('autocal-debug-hold');
  const debugStepBtn = document.getElementById('autocal-debug-step-btn');
  const debugTickBtn = document.getElementById('autocal-debug-tick-btn');
  const debugStatus = document.getElementById('autocal-debug-status');
  const debugProgramEl = document.getElementById('autocal-debug-program');
  const debugRegistersEl = document.getElementById('autocal-debug-registers');
  const debugBufferEl = document.getElementById('autocal-debug-buffer');
  const debugBufferMeta = document.getElementById('autocal-debug-buffer-meta');
  const debugStackEl = document.getElementById('autocal-debug-stack');
  const debugStackMeta = document.getElementById('autocal-debug-stack-meta');
  const debugVarsEl = document.getElementById('autocal-debug-vars');
  const debugVarsMeta = document.getElementById('autocal-debug-vars-meta');

  let autocalDebugDevice = null;
  let debugListingSource = null; // script text the listing was built from
  let debugListingRows = [];
  let debugMarkedRow = null;
  let debugPrev = null;          // last state snapshot that differed from its predecessor
  let debugChanged = new Set();  // keys that changed in that last change

  function debugSnapshot(interp) {
    return { buffer: interp.buffer, vars: Object.assign({}, interp.vars), stack: interp.stack.slice() };
  }

  // Keys that differ between two snapshots: 'buffer', 'var:<name>', 'stack:<index>'.
  function debugDiff(prev, cur) {
    const d = new Set();
    if (prev.buffer !== cur.buffer) d.add('buffer');
    Object.keys(cur.vars).forEach((k) => {
      if (!(k in prev.vars) || prev.vars[k] !== cur.vars[k]) d.add('var:' + k);
    });
    cur.stack.forEach((v, i) => { if (prev.stack[i] !== v) d.add('stack:' + i); });
    return d;
  }

  function debugValueSpan(value, cls) {
    const span = document.createElement('span');
    if (value === '') {
      span.className = (cls ? cls + ' ' : '') + 'debug-empty';
      span.textContent = '(empty)';
    } else {
      if (cls) span.className = cls;
      span.textContent = value;
    }
    return span;
  }

  function debugRow(name, value, changed) {
    const row = document.createElement('div');
    row.className = 'debug-row' + (changed ? ' debug-changed' : '');
    const n = document.createElement('span');
    n.className = 'debug-name';
    n.textContent = name;
    row.appendChild(n);
    row.appendChild(debugValueSpan(value, 'debug-val'));
    return row;
  }

  // Syntax colouring for the listing, matching the editor's MS-ES1.1 mode.
  const AUTOCAL_COMMANDS = new Set(('nop clockspeed dest jmpif jmpnot jmp endtick shutdown load save buffer push pop peek ' +
    'evalr eval rounddown floor roundup ceil round nearest concat geb leb gtb ltb eq splitter splitcount split ' +
    'length first last send listen poll worldtime').split(' '));
  const AUTOCAL_ARG_TOKEN = /\$[^$]*\$|\b(?:true|false)\b|(?<![\w.$])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w$])/g;

  function tokSpan(text, cls) {
    if (!cls) return document.createTextNode(text);
    const span = document.createElement('span');
    span.className = 'tok-' + cls;
    span.textContent = text;
    return span;
  }

  function highlightAutocalLine(text, target) {
    const lead = /^[ \t]*/.exec(text)[0];
    const body = text.slice(lead.length);
    if (lead) target.appendChild(document.createTextNode(lead));
    if (body.startsWith('# ')) { target.appendChild(tokSpan(body, 'comment')); return; }
    const sp = body.indexOf(' ');
    const cmd = sp === -1 ? body : body.slice(0, sp);
    let rest = sp === -1 ? '' : body.slice(sp);
    if (AUTOCAL_COMMANDS.has(cmd.toLowerCase())) {
      target.appendChild(tokSpan(cmd, 'keyword'));
    } else {
      rest = body; // unknown command: leave unstyled, but still colour its arguments
    }
    let last = 0;
    let m;
    AUTOCAL_ARG_TOKEN.lastIndex = 0;
    while ((m = AUTOCAL_ARG_TOKEN.exec(rest))) {
      if (m.index > last) target.appendChild(document.createTextNode(rest.slice(last, m.index)));
      const t = m[0];
      target.appendChild(tokSpan(t, t[0] === '$' ? 'var' : (t === 'true' || t === 'false') ? 'atom' : 'number'));
      last = m.index + t.length;
    }
    if (last < rest.length) target.appendChild(document.createTextNode(rest.slice(last)));
  }

  function renderDebugListing(device, interp) {
    const source = interp.running ? interp.lines : (device.config.code || '').split('\n');
    const key = source.join('\n');
    if (key !== debugListingSource) {
      debugListingSource = key;
      debugMarkedRow = null;
      debugProgramEl.innerHTML = '';
      debugListingRows = source.map((text, i) => {
        const row = document.createElement('div');
        row.className = 'debug-line';
        const no = document.createElement('span');
        no.className = 'debug-lineno';
        no.textContent = String(i + 1);
        const code = document.createElement('span');
        code.className = 'debug-code';
        highlightAutocalLine(text, code);
        row.appendChild(no);
        row.appendChild(code);
        debugProgramEl.appendChild(row);
        return row;
      });
    }
    if (debugMarkedRow) {
      debugMarkedRow.className = 'debug-line';
      debugMarkedRow = null;
    }
    const marker = getAutocalMarker(interp);
    if (marker && debugListingRows[marker.line]) {
      const row = debugListingRows[marker.line];
      row.className = 'debug-line cm-autocal-' + marker.kind + '-line';
      debugMarkedRow = row;
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < debugProgramEl.scrollTop) debugProgramEl.scrollTop = top;
      else if (bottom > debugProgramEl.scrollTop + debugProgramEl.clientHeight) {
        debugProgramEl.scrollTop = bottom - debugProgramEl.clientHeight;
      }
    }
  }

  function refreshAutocalDebug(device) {
    if (!autocalDebugDevice || autocalDebugDevice.id !== device.id) return;
    const interp = device._interpreter;
    if (!interp) return;

    debugPowerBtn.textContent = interp.running ? 'Power Off' : 'Power On';
    debugHold.checked = !!interp.debugPaused;

    debugStatus.classList.remove('device-status-error');
    if (interp.running) {
      debugStatus.textContent = 'Running \u2014 next line ' + (interp.pc + 1) + (interp.debugPaused ? ' (held)' : '');
    } else if (interp.halted && interp.lastError) {
      const ln = interp.errorLine !== null ? interp.errorLine : interp.pc;
      debugStatus.textContent = 'Halted on line ' + (ln + 1) + ': ' + interp.lastError;
      debugStatus.classList.add('device-status-error');
    } else if (interp.halted && interp.lastLine !== null) {
      debugStatus.textContent = 'Off \u2014 stopped at line ' + (interp.lastLine + 1);
    } else {
      debugStatus.textContent = 'Off';
    }

    // What changed since the last time anything did (kept highlighted until the next change).
    const cur = debugSnapshot(interp);
    if (!debugPrev) {
      debugPrev = cur;
    } else {
      const d = debugDiff(debugPrev, cur);
      if (d.size > 0) { debugChanged = d; debugPrev = cur; }
    }

    renderDebugListing(device, interp);

    // Registers
    const effectiveClock = Math.min(interp.clockSpeed, interp.maxClockSpeed);
    const regs = [
      ['line', interp.running ? String(interp.pc + 1) + ' / ' + interp.lines.length : '\u2014'],
      ['clock speed', effectiveClock + (effectiveClock !== interp.clockSpeed ? ' (capped from ' + interp.clockSpeed + ')' : '') + '  [max ' + interp.maxClockSpeed + ']'],
      ['splitter', JSON.stringify(interp.splitter)],
      ['last tick cycles', String(interp.lastTickCycles)],
      ['instructions run', String(interp.cyclesExecuted)],
      ['ignore errors', interp.ignoreErrors ? 'on' : 'off'],
      ['auto reboot', interp.autoReboot ? 'on' : 'off'],
    ];
    debugRegistersEl.innerHTML = '';
    regs.forEach(([k, v]) => {
      const kEl = document.createElement('span');
      kEl.className = 'debug-key';
      kEl.textContent = k;
      const vEl = document.createElement('span');
      vEl.textContent = v;
      debugRegistersEl.appendChild(kEl);
      debugRegistersEl.appendChild(vEl);
    });

    // Buffer
    debugBufferEl.innerHTML = '';
    debugBufferEl.appendChild(debugValueSpan(interp.buffer));
    debugBufferEl.classList.toggle('debug-changed', debugChanged.has('buffer'));
    debugBufferMeta.textContent = interp.buffer.length + ' / ' + interp.maxBufferLength + ' chars';

    // Stack (top first)
    debugStackEl.innerHTML = '';
    if (interp.stack.length === 0) {
      const e = document.createElement('div');
      e.className = 'debug-empty';
      e.textContent = '(empty)';
      debugStackEl.appendChild(e);
    } else {
      for (let i = interp.stack.length - 1; i >= 0; i--) {
        const label = '#' + (i + 1) + (i === interp.stack.length - 1 ? ' top' : '');
        debugStackEl.appendChild(debugRow(label, interp.stack[i], debugChanged.has('stack:' + i)));
      }
    }
    debugStackMeta.textContent = interp.stack.length + ' / ' + interp.maxStackSize;

    // Variables
    debugVarsEl.innerHTML = '';
    const names = Object.keys(interp.vars).sort();
    if (names.length === 0) {
      const e = document.createElement('div');
      e.className = 'debug-empty';
      e.textContent = '(none)';
      debugVarsEl.appendChild(e);
    } else {
      names.forEach((n) => debugVarsEl.appendChild(debugRow(n, interp.vars[n], debugChanged.has('var:' + n))));
    }
    debugVarsMeta.textContent = names.length + (names.length === 1 ? ' variable' : ' variables');
  }

  function openAutocalDebug(device) {
    autocalDebugDevice = device;
    debugTitle.textContent = 'AUTOCAL Debugger \u2014 ' + device.id;
    debugListingSource = null;
    debugPrev = null;
    debugChanged = new Set();
    if (!debugDialog.open) debugDialog.showModal();
    refreshAutocalDebug(device);
  }

  function closeAutocalDebug() {
    autocalDebugDevice = null;
    if (debugDialog.open) debugDialog.close();
  }

  // Both step buttons hold execution (otherwise the clock would keep running
  // alongside the manual steps). If the unit is off they power it on and stop
  // at line 1 without running anything, so the first instruction is visible
  // before it executes.
  function debugAdvance(runTick) {
    const device = autocalDebugDevice;
    if (!device || !device._interpreter) return;
    const interp = device._interpreter;
    interp.debugPaused = true;
    if (!interp.running) {
      interp.setCode(device.config.code || '');
      interp.powerOn();
    } else if (runTick) {
      interp.executeTick();
    } else {
      interp.stepInstruction();
    }
    afterAutocalAction(device);
  }

  debugStepBtn.addEventListener('click', () => debugAdvance(false));
  debugTickBtn.addEventListener('click', () => debugAdvance(true));
  debugPowerBtn.addEventListener('click', () => toggleAutocalPower(autocalDebugDevice));
  debugHold.addEventListener('change', () => {
    const device = autocalDebugDevice;
    if (!device || !device._interpreter) return;
    device._interpreter.debugPaused = debugHold.checked;
    afterAutocalAction(device);
  });
  document.getElementById('autocal-debug-close-btn').addEventListener('click', (e) => {
    e.preventDefault();
    closeAutocalDebug();
  });
  debugDialog.addEventListener('close', () => { autocalDebugDevice = null; });

  /* ---------------- RoR Terminal dialog ---------------- */

  const terminalDialog = document.getElementById('terminal-dialog');
  const terminalDialogTitle = document.getElementById('terminal-dialog-title');
  const terminalDialogScreen = document.getElementById('terminal-dialog-screen');
  const terminalDialogInput = document.getElementById('terminal-dialog-input');
  const terminalCloseBtn = document.getElementById('terminal-dialog-close-btn');

  let terminalEditingDevice = null;

  function refreshTerminalDialog(device) {
    if (!terminalEditingDevice || terminalEditingDevice.id !== device.id) return;
    const state = device._terminalState;
    if (!state) return;
    renderTerminalScreen(terminalDialogScreen, state);
    terminalDialogScreen.classList.toggle('terminal-repeating', state.startValue !== null);
  }

  function openTerminalDialog(device) {
    terminalEditingDevice = device;
    terminalDialogTitle.textContent = 'RoR Terminal \u2014 ' + device.id;
    terminalDialog.showModal();

    const state = device._terminalState;
    if (state) {
      state.historyIndex = null;
      terminalDialogInput.value = state.workingLine || '';
    }
    refreshTerminalDialog(device);
    terminalDialogInput.focus();
  }

  function closeTerminalDialog() {
    terminalEditingDevice = null;
    if (terminalDialog.open) terminalDialog.close();
  }

  function syncTerminalWorkingLine() {
    const device = terminalEditingDevice;
    if (!device || !device._terminalState) return;
    device._terminalState.workingLine = terminalDialogInput.value;
    refreshTerminalDialog(device);
    if (device._terminalRefresh) device._terminalRefresh(); // keep the on-canvas preview in sync too
  }

  terminalDialogInput.addEventListener('input', syncTerminalWorkingLine);

  terminalDialogInput.addEventListener('keydown', (e) => {
    const device = terminalEditingDevice;
    if (!device || !device._terminalState) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const text = terminalDialogInput.value;
      device._terminalState.recordCommand(text);
      executeLocalCommand(device._terminalState, text, RoR);
      device._terminalState.workingLine = '';
      terminalDialogInput.value = '';
      refreshTerminalDialog(device);
      if (device._terminalRefresh) device._terminalRefresh();
      updateConnections(); // `chan` may have changed which channel this device connects to
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); // keep the caret from jumping to the start/end of the line
      const st = device._terminalState;
      const recalled = e.key === 'ArrowUp' ? st.historyPrev(terminalDialogInput.value) : st.historyNext();
      if (recalled !== null) {
        terminalDialogInput.value = recalled;
        const end = recalled.length;
        terminalDialogInput.setSelectionRange(end, end);
        syncTerminalWorkingLine();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTerminalDialog();
    }
  });

  terminalCloseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    closeTerminalDialog();
  });
  terminalDialog.addEventListener('close', () => { terminalEditingDevice = null; });

  if (DeviceTypes.rorTerminal) {
    DeviceTypes.rorTerminal.onOpenDialog = (device) => openTerminalDialog(device);
    DeviceTypes.rorTerminal.onDeviceClick = (device) => openTerminalDialog(device);
    DeviceTypes.rorTerminal.onStep = (device) => refreshTerminalDialog(device);
  }

  /* ---------------- Init ---------------- */

  loadSettings();
  Object.keys(settingInputs).forEach((k) => { settingInputs[k].value = AutocalSettings[k]; });
  loadSaved();
  renderDeviceList('');
  renderConfigPanel();
});