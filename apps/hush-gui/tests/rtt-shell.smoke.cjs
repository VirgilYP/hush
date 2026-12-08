// Run after npm run build, with Playwright available via NODE_PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const dist = path.resolve(__dirname, '../dist');
(async () => {
  const server = http.createServer((req, res) => {
    const file = path.join(dist, req.url === '/' ? 'index.html' : req.url);
    res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(file).on('error', () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    for (const mode of ['rtt', 'aria']) {
      const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(mode => {
        const settings = { sessionName: 'mock-rtt', probe: 'mock-probe', chip: 'mock-chip', targetYaml: '', elf: '', scanAddress: '0x20000000', autoScan: false, pollMs: 10, protocol: 'swd', speedKhz: 1000, allowBorrow: false, displayChannel: 0, displayFormat: 'text' };
        const status = { state: 'live', sessionName: 'mock-rtt', observers: 0, borrower: null, downChannels: [{ number: 0, name: 'shell' }, { number: 2, name: 'aux' }] }; window.mockStatus = status; window.mockSends = [];
        window.mockCalls = [];
        window.mockReceived = 0;
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke: async (command, args) => {
            window.mockCalls.push(command);
            if (command === 'plugin:app|version') return '0.5.4';
            if (command === 'load_app_config') return { version: 2, consoleMode: mode, commandBankName: 'Test', transport: 'uart', serial: { portName: '', baudRate: 115200, lineEnding: 'cr' }, hid: { path: '' }, rtt: settings, aria: { serial: 'mock-probe', mode: 'rtt', rtt: settings }, ui: { terminalDark: true, splitPercent: 64, dm30GainMid: 8, dm30GainDb: 0, dm30AlgorithmMid: 1 }, slots: [{ id: 'help', name: 'Help', mode: 'text', value: 'help' }, { id: 'hex', name: 'Raw', mode: 'hex', value: '68 69 0a' }] };
            if (command === 'serial_ports' || command === 'hid_devices') return [];
            if (command === 'rtt_probes') return [{ selector: 'mock-probe', displayName: 'Mock RTT' }];
            if (command === 'aria_probes') return [{ serial: 'mock-probe', selector: 'mock-probe', displayName: 'Mock Aria', ports: [] }];
            if (command === 'aria_status') return { mode: 'swd', result: 'ok', pending: false };
            if (command === 'save_app_config') return;
            if (command === 'connect_rtt') {
              window.emitRtt = (text, channel = 0) => { window.mockReceived += text.length; args.onEvent.onmessage({ kind: 'data', channel, dataBase64: btoa(text), timeMs: Date.now() }); };
              window.emitAgentTx = text => args.onEvent.onmessage({ kind: 'tx', channel: 3, dataBase64: btoa(text), message: 'agent' });
              window.emitChannel = channel => args.onEvent.onmessage({ kind: 'channel', channel, message: 'test channel' });
              window.setMockStatus = update => { Object.assign(status, update); args.onEvent.onmessage({ kind: status.state, channel: null, message: null }); };
              return status;
            }
            if (command === 'rtt_status') return status;
            if (command === 'send_rtt_payload') {
              const request = { ...args.request }; window.mockSends.push(request);
              if (request.value === 'fail') throw new Error('mock RTT send failed');
              if (request.value === 'slow') await new Promise(resolve => { window.finishSend = resolve; });
              return request.value.length + (request.lineEnding === 'crlf' ? 2 : request.lineEnding === 'none' ? 0 : 1);
            }
            if (command === 'disconnect_rtt') return;
            if (command === 'resume_rtt') { status.state = 'live'; return status; }
            if (command === 'pause_rtt') return { ...status, state: 'stopped' };
            throw new Error(`Unexpected mock IPC: ${command}`);
          },
        };
      }, mode);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.locator('#rtt-open-settings').click();
      await page.locator('#rtt-connect').click();
      await page.waitForFunction(() => typeof window.emitRtt === 'function');
      const input = page.locator('#manual-input');
      const output = page.locator('#rtt-output');
      const sent = () => page.evaluate(() => window.mockSends);
      const send = async value => {
        await input.fill(value); await input.press('Enter');
        await page.waitForFunction(() => document.querySelector('#manual-input').value === '');
      };
      assert.equal(await input.isVisible(), true);
      assert.equal(await page.locator('#rtt-input-channel').inputValue(), '0');
      assert.equal(await page.locator('#line-ending').inputValue(), 'lf');
      await send('version');
      assert.deepEqual((await sent())[0], { channel: 0, mode: 'text', value: 'version', lineEnding: 'lf' });
      await page.waitForFunction(() => document.querySelector('#rtt-output').textContent.includes('[TX] version'));
      // Empty Enter sends a newline but is not a history entry.
      await input.press('Enter'); await page.waitForFunction(() => window.mockSends.length === 2);
      await input.fill('draft'); await input.press('ArrowUp'); assert.equal(await input.inputValue(), 'version');
      await input.press('ArrowDown'); assert.equal(await input.inputValue(), 'draft');
      // Preset commands use the same RTT route, including HEX payloads.
      await page.locator('#rtt-toggle-commands').click(); assert.equal(await page.locator('#command-pane').isVisible(), true);
      await page.locator('[data-slot-id="help"] .slot-send').click();
      await page.waitForFunction(() => window.mockSends.length === 3);
      assert.deepEqual((await sent())[2], { channel: 0, mode: 'text', value: 'help', lineEnding: 'lf' });
      await page.locator('#rtt-input-channel').selectOption('2');
      await page.locator('#line-ending').selectOption('crlf');
      await page.locator('[data-slot-id="hex"] .slot-send').click();
      await page.waitForFunction(() => window.mockSends.length === 4);
      assert.deepEqual((await sent())[3], { channel: 2, mode: 'hex', value: '68 69 0a', lineEnding: 'crlf' });
      // Input remains usable while only the display is paused.
      await page.locator('#rtt-pause-display').click(); const frozen = await output.textContent();
      await send('while-paused'); await page.waitForTimeout(150); assert.equal(await output.textContent(), frozen);
      await page.locator('#rtt-pause-display').click();
      await page.waitForFunction(() => document.querySelector('#rtt-output').textContent.includes('while-paused'));
      // Capture/probe availability, absent channels and disconnect gate both manual and preset sends.
      for (const state of ['stopped', 'leased', 'releasing', 'waiting', 'needsImage']) {
        await page.evaluate(state => window.setMockStatus({ state }), state);
        await page.waitForFunction(() => document.querySelector('#manual-send').disabled);
        assert.equal(await page.locator('[data-slot-id="help"] .slot-send').isEnabled(), false);
        const before = (await sent()).length; await input.fill('blocked'); await input.press('Enter');
        assert.equal((await sent()).length, before);
      }
      await page.evaluate(() => window.setMockStatus({ state: 'live', downChannels: [] }));
      await page.waitForFunction(() => document.querySelector('#rtt-input-hint').textContent.includes('no selected RTT down channel'));
      assert.equal(await page.locator('#manual-send').isEnabled(), false);
      await page.evaluate(() => window.setMockStatus({ downChannels: [{ number: 3, name: 'shell3' }] }));
      await page.waitForFunction(() => document.querySelector('#rtt-input-channel').value === '3');
      assert.equal(await page.locator('#manual-send').isEnabled(), true);
      // Failed sends keep the draft and do not enter command history.
      await input.fill('fail'); await input.press('Enter');
      await page.waitForFunction(() => document.body.textContent.includes('mock RTT send failed'));
      assert.equal(await input.inputValue(), 'fail'); await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'while-paused'); await input.press('ArrowDown'); assert.equal(await input.inputValue(), 'fail');
      // Duplicate input while a write is pending cannot send twice; new drafts survive completion.
      await input.fill('slow'); await input.press('Enter'); await page.waitForFunction(() => typeof window.finishSend === 'function');
      const count = (await sent()).length; await input.press('Enter'); assert.equal((await sent()).length, count);
      await input.fill('next draft'); await page.evaluate(() => window.finishSend());
      await page.waitForFunction(() => !document.querySelector('#manual-send').disabled);
      assert.equal(await input.inputValue(), 'next draft');
      await page.evaluate(() => window.emitAgentTx('help from agent\n'));
      await page.waitForFunction(() => document.querySelector('#rtt-output').textContent.includes('[TX · Agent · RTT down 3] help from agent'));
      // Move the shared input bar back to UART, then restore RTT settings and sidebar.
      await page.locator('#transport-uart').click();
      assert.equal(await input.evaluate(el => el.closest('.terminal-pane') !== null), true);
      assert.equal(await page.locator('#line-ending').inputValue(), 'cr');
      await page.locator(mode === 'aria' ? '#transport-aria' : '#transport-rtt').click();
      assert.equal(await input.evaluate(el => el.closest('.rtt-console') !== null), true);
      assert.equal(await page.locator('#line-ending').inputValue(), 'crlf');
      assert.equal(await page.locator('#command-pane').isVisible(), true);
      for (const id of ['#manual-input', '#manual-send', '#rtt-clear', '#rtt-pause-display', '#command-pane', '#rtt-input-channel']) {
        const box = await page.locator(id).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 960 && box.y + box.height <= 640, id);
      }
      const footer = await page.locator('.rtt-console > .manual-send-bar').boundingBox();
      for (const id of ['#manual-input', '#manual-send', '#rtt-input-channel', '#line-ending']) {
        const box = await page.locator(id).boundingBox();
        assert.ok(box.x >= footer.x && box.x + box.width <= footer.x + footer.width + 1 && box.y + box.height <= footer.y + footer.height + 1, id + ' footer containment');
      }
      assert.ok((await page.locator('#command-list').boundingBox()).height > 200);
      assert.equal(await page.locator('[data-slot-id="help"] .slot-send').isVisible(), true);
      assert.equal(await page.evaluate(() => window.mockCalls.includes('send_payload')), false);
      if (process.env.HUSH_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.HUSH_SCREENSHOT_DIR, `hush-${mode}-shell.png`) });
      await page.locator('#rtt-disconnect').click();
      await page.waitForFunction(() => document.querySelector('#manual-send').disabled);
      assert.equal(await page.locator('[data-slot-id="help"] .slot-send').isEnabled(), false);
      assert.deepEqual(errors, []);
      console.log(`PASS ${mode}: shell Enter/newline, successful-only history, presets text/HEX, down channel/line ending, display pause, capture/loan/no-channel/disconnect guards, failed/async sends, mode switching and minimum-width sidebar layout. Mock IPC only.`);
      await page.close();
    }
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
