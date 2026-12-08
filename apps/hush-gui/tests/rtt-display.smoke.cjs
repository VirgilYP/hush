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
        const status = { state: 'live', sessionName: 'mock-rtt', probe: 'mock-probe', probeLabel: '27c', observers: 0, borrower: null };
        window.mockCalls = [];
        window.mockReceived = 0;
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke: async (command, args) => {
            window.mockCalls.push(command);
            if (command === 'plugin:app|version') return '0.5.2';
            if (command === 'load_app_config') return { version: 2, consoleMode: mode, commandBankName: 'Test', transport: 'uart', serial: { portName: '', baudRate: 115200, lineEnding: 'cr' }, hid: { path: '' }, rtt: settings, aria: { serial: 'mock-probe', mode: 'rtt', rtt: settings }, ui: { terminalDark: true, splitPercent: 64, dm30GainMid: 8, dm30GainDb: 0, dm30AlgorithmMid: 1 }, slots: [] };
            if (command === 'serial_ports' || command === 'hid_devices') return [];
            if (command === 'rtt_probes') return [{ selector: 'mock-probe', displayName: '27c · Mock RTT' }];
            if (command === 'aria_probes') return [{ serial: 'mock-probe', selector: 'mock-probe', displayName: 'Mock Aria', ports: [] }];
            if (command === 'aria_status') return { mode: 'swd', result: 'ok', pending: false };
            if (command === 'save_app_config') return;
            if (command === 'connect_rtt') {
              window.emitRtt = (text, channel = 0) => { window.mockReceived += text.length; args.onEvent.onmessage({ kind: 'data', channel, dataBase64: btoa(text), timeMs: Date.now() }); };
              window.emitChannel = channel => args.onEvent.onmessage({ kind: 'channel', channel, message: 'test channel' });
              return status;
            }
            if (command === 'rtt_status' || command === 'resume_rtt') return status;
            if (command === 'pause_rtt') return { ...status, state: 'stopped' };
            throw new Error(`Unexpected mock IPC: ${command}`);
          },
        };
      }, mode);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.locator('#rtt-open-settings').click();
      assert.equal(await page.locator('#rtt-probe option:checked').textContent(), '27c · Mock RTT');
      await page.locator('#rtt-connect').click();
      await page.waitForFunction(() => typeof window.emitRtt === 'function');
      await page.waitForFunction(() => document.querySelector('#rtt-status').textContent.startsWith('27c · live'));
      assert.match(await page.locator('#rtt-status').getAttribute('title'), /mock-probe$/);
      const output = page.locator('#rtt-output');
      const emit = text => page.evaluate(text => window.emitRtt(text), text);
      const rendered = text => page.waitForFunction(text => document.querySelector('#rtt-output').textContent.includes(text), text);
      const atBottom = () => output.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2);
      const seed = Array.from({ length: 300 }, (_, i) => `line ${i}\n`).join('');
      await emit(seed); await rendered('line 299'); assert.equal(await atBottom(), true);
      await output.hover(); await page.mouse.wheel(0, -300);
      await page.waitForFunction(() => document.querySelector('#rtt-pause-display').textContent === 'Resume display');
      const frozen = await output.textContent(), frozenTop = await output.evaluate(el => el.scrollTop);
      await emit('buffered after wheel\n'); await page.waitForTimeout(180);
      assert.equal(await output.textContent(), frozen); assert.equal(await output.evaluate(el => el.scrollTop), frozenTop);
      assert.equal(await page.locator('#rtt-pause-banner').isVisible(), true);
      await output.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
      await rendered('buffered after wheel'); assert.equal(await atBottom(), true);
      assert.equal(await page.locator('#rtt-pause-banner').isVisible(), false);
      await page.locator('#rtt-pause-display').click();
      await output.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
      await emit('manual buffered\n'); await page.waitForTimeout(180);
      assert.equal((await output.textContent()).includes('manual buffered'), false);
      await page.locator('#rtt-pause-display').click(); await rendered('manual buffered');
      const beforeTimer = await output.textContent();
      await page.evaluate(() => { window.emitRtt('timer race\n'); document.querySelector('#rtt-pause-display').click(); });
      await page.waitForTimeout(180); assert.equal(await output.textContent(), beforeTimer);
      await emit('\x1b[31mold red\n'); await page.locator('#rtt-clear').click();
      await page.waitForTimeout(180); assert.equal(await output.textContent(), '');
      assert.equal(await page.locator('#rtt-pause-display').textContent(), 'Resume display');
      await emit('new after clear\n'); await page.locator('#rtt-pause-display').click(); await rendered('new after clear');
      assert.equal(await output.textContent(), 'new after clear\n'); assert.equal(await output.locator('[style]').count(), 0);
      await page.evaluate(() => { window.emitRtt('discard scheduled\n'); document.querySelector('#rtt-clear').click(); });
      await page.waitForTimeout(180); assert.equal(await output.textContent(), '');
      await emit(seed); await rendered('line 299');
      await output.evaluate(el => { el.scrollTop = 100; el.dispatchEvent(new Event('scroll')); });
      assert.equal(await page.locator('#rtt-pause-display').textContent(), 'Resume display');
      await emit('discard scroll buffer\n'); await page.locator('#rtt-clear').click();
      assert.equal(await page.locator('#rtt-pause-display').textContent(), 'Pause display');
      await emit('live after scroll clear\n'); await rendered('live after scroll clear');
      await page.locator('#rtt-pause-display').click();
      await emit('dropped-prefix' + 'x'.repeat(160000) + '\nretained-tail\n');
      await page.locator('#rtt-pause-display').click(); await rendered('retained-tail');
      const bounded = await output.textContent(); assert.equal(bounded.includes('dropped-prefix'), false); assert.equal(bounded.length, 150000);
      await page.locator('#rtt-pause-display').click(); await emit('old channel buffered\n');
      await page.evaluate(() => window.emitChannel(1)); await page.locator('#rtt-open-settings').click();
      await page.locator('#rtt-channel').selectOption('1'); await page.locator('#rtt-close-settings').click();
      await page.evaluate(() => window.emitRtt('new channel\n', 1)); await page.locator('#rtt-pause-display').click(); await rendered('new channel');
      assert.equal(await output.textContent(), 'new channel\n');
      assert.equal(await page.evaluate(() => window.mockCalls.some(c => c === 'pause_rtt' || c === 'resume_rtt' || c === 'disconnect_rtt')), false);
      assert.ok(await page.evaluate(() => window.mockReceived > 160000));
      await page.locator('#rtt-pause').click(); await page.waitForFunction(() => document.querySelector('#rtt-pause').textContent === 'Resume capture');
      await page.locator('#rtt-pause').click(); await page.waitForFunction(() => document.querySelector('#rtt-pause').textContent === 'Pause capture');
      for (const id of ['#rtt-pause-display', '#rtt-clear', '#rtt-pause', '#rtt-disconnect']) {
        const box = await page.locator(id).boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= 960, id);
      }
      await page.evaluate(seed => window.emitRtt(seed, 1), seed); await rendered('line 299'); await output.hover(); await page.mouse.wheel(0, -300);
      await page.waitForFunction(() => !document.querySelector('#rtt-pause-banner').hidden);
      if (process.env.HUSH_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.HUSH_SCREENSHOT_DIR, `hush-${mode}-paused.png`) });
      assert.deepEqual(errors, []);
      console.log(`PASS ${mode}: wheel/scroll pause, frozen DOM/position, auto/manual resume, timer race, clear live/paused, ANSI reset, bounded buffer, channel change, independent capture controls, minimum window layout. Mock IPC only.`);
      await page.close();
    }
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
