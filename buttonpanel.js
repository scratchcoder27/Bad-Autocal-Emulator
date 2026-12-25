/* buttonpanel.js
 * The Button Panel device: a 2x2 grid of momentary buttons, each with its
 * own channel and its own "pressed" / "otherwise" value. Every RoR tick,
 * each visible button writes whichever value matches its current state.
 */

const BUTTON_COUNT = 4; // 2x2 grid

function defaultButton(i) {
  return {
    visible: true,
    channel: 'button' + (i + 1),
    pressedValue: '1',
    releasedValue: '0',
  };
}

registerDeviceType({
  type: 'buttonPanel',
  label: 'Button Panel',

  defaultConfig() {
    return {
      buttons: [defaultButton(0), defaultButton(1), defaultButton(2), defaultButton(3)],
    };
  },

  getChannels(config) {
    const names = new Set();
    (config.buttons || []).forEach((b) => {
      if (b.visible && b.channel) names.add(b.channel);
    });
    return Array.from(names);
  },

  render(bodyEl, config, ctx) {
    bodyEl.innerHTML = '';

    // Press state lives on the device instance (not config), so it survives
    // a re-render triggered mid-press by a config-panel edit, and resets
    // cleanly if the device is ever recreated.
    if (!ctx._buttonPressed) ctx._buttonPressed = [false, false, false, false];
    const pressed = ctx._buttonPressed;

    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = 'Button Panel';
    bodyEl.appendChild(title);

    const grid = document.createElement('div');
    grid.className = 'button-panel-grid';
    bodyEl.appendChild(grid);

    const buttons = config.buttons || [];
    for (let i = 0; i < BUTTON_COUNT; i++) {
      const btnCfg = buttons[i] || defaultButton(i);

      if (!btnCfg.visible) {
        const placeholder = document.createElement('div');
        placeholder.className = 'button-panel-placeholder';
        grid.appendChild(placeholder);
        continue;
      }

      const btnEl = document.createElement('button');
      btnEl.type = 'button';
      btnEl.className = 'button-panel-btn';
      btnEl.textContent = String(i + 1);
      btnEl.classList.toggle('pressed', !!pressed[i]);
      stopDrag(btnEl);

      const press = (e) => {
        e.preventDefault();
        pressed[i] = true;
        btnEl.classList.add('pressed');
        try { btnEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      };
      const release = (e) => {
        pressed[i] = false;
        btnEl.classList.remove('pressed');
        try { btnEl.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      };

      btnEl.addEventListener('pointerdown', press);
      btnEl.addEventListener('pointerup', release);
      btnEl.addEventListener('pointercancel', release);

      grid.appendChild(btnEl);
    }

    const tickHandler = () => {
      const bs = config.buttons || [];
      for (let i = 0; i < BUTTON_COUNT; i++) {
        const btnCfg = bs[i];
        if (!btnCfg || !btnCfg.visible || !btnCfg.channel) continue;
        const value = pressed[i] ? btnCfg.pressedValue : btnCfg.releasedValue;
        RoR.write(btnCfg.channel, value, ctx.id + ':btn' + i);
      }
    };
    RoR.on('tick', tickHandler);
    if (ctx && ctx._cleanup) ctx._cleanup.push(() => RoR.off('tick', tickHandler));
  },

  renderConfig(config, onChange) {
    const wrap = document.createElement('div');
    config.buttons = config.buttons || [defaultButton(0), defaultButton(1), defaultButton(2), defaultButton(3)];

    const positionLabels = ['Top-left', 'Top-right', 'Bottom-left', 'Bottom-right'];

    for (let i = 0; i < BUTTON_COUNT; i++) {
      const btnCfg = config.buttons[i] || (config.buttons[i] = defaultButton(i));

      const item = document.createElement('div');
      item.className = 'channel-config-item';

      const heading = document.createElement('div');
      heading.className = 'device-channel-label';
      heading.textContent = 'Button ' + (i + 1) + ' (' + positionLabels[i] + ')';
      item.appendChild(heading);

      const visibleRow = document.createElement('div');
      visibleRow.className = 'config-row';
      const visibleLabel = document.createElement('label');
      const visibleBox = document.createElement('input');
      visibleBox.type = 'checkbox';
      visibleBox.checked = !!btnCfg.visible;
      visibleBox.addEventListener('change', () => {
        btnCfg.visible = visibleBox.checked;
        onChange();
      });
      visibleLabel.appendChild(visibleBox);
      visibleLabel.appendChild(document.createTextNode(' Visible'));
      visibleRow.appendChild(visibleLabel);
      item.appendChild(visibleRow);

      const channelRow = document.createElement('div');
      channelRow.className = 'config-row';
      const channelLabel = document.createElement('label');
      channelLabel.textContent = 'Channel';
      const channelInput = document.createElement('input');
      channelInput.type = 'text';
      channelInput.value = btnCfg.channel || '';
      channelInput.addEventListener('input', () => {
        btnCfg.channel = channelInput.value;
        onChange();
      });
      channelRow.appendChild(channelLabel);
      channelRow.appendChild(channelInput);
      item.appendChild(channelRow);

      const pressedRow = document.createElement('div');
      pressedRow.className = 'config-row';
      const pressedLabel = document.createElement('label');
      pressedLabel.textContent = 'Value while pressed';
      const pressedInput = document.createElement('input');
      pressedInput.type = 'text';
      pressedInput.value = btnCfg.pressedValue ?? '';
      pressedInput.addEventListener('input', () => {
        btnCfg.pressedValue = pressedInput.value;
        onChange();
      });
      pressedRow.appendChild(pressedLabel);
      pressedRow.appendChild(pressedInput);
      item.appendChild(pressedRow);

      const releasedRow = document.createElement('div');
      releasedRow.className = 'config-row';
      const releasedLabel = document.createElement('label');
      releasedLabel.textContent = 'Value otherwise';
      const releasedInput = document.createElement('input');
      releasedInput.type = 'text';
      releasedInput.value = btnCfg.releasedValue ?? '';
      releasedInput.addEventListener('input', () => {
        btnCfg.releasedValue = releasedInput.value;
        onChange();
      });
      releasedRow.appendChild(releasedLabel);
      releasedRow.appendChild(releasedInput);
      item.appendChild(releasedRow);

      wrap.appendChild(item);
    }

    return wrap;
  },
});