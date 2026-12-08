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
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.mockSends = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (command, args) => {
          if (command === 'plugin:app|version') return '0.5.5';
          if (command === 'load_app_config') return JSON.parse(localStorage.getItem('mock-config') || 'null') || {
            version: 2, commandBankName: 'Test', transport: 'uart',
            serial: { portName: '/mock-port', baudRate: 115200, lineEnding: 'cr' },
            hid: { path: '' }, rtt: {}, aria: {},
            ui: { terminalDark: true, splitPercent: 64, dm30GainMid: 8, dm30GainDb: 0, dm30AlgorithmMid: 1 },
            slots: [{ id: 'test', name: 'Test', mode: 'text', value: 'test' }],
          };
          if (command === 'serial_ports') return [{ portName: '/mock-port', displayName: 'Mock UART', kind: 'usb' }];
          if (command === 'rtt_probes' || command === 'aria_probes') return [];
          if (command === 'save_app_config') { localStorage.setItem('mock-config', JSON.stringify(args.config)); return; }
          if (command === 'connect_serial') { window.emitSerial = bytes => args.onEvent.onmessage({ kind: 'rx', bytes }); return { transport: 'uart', displayName: 'Mock UART', detail: 'No hardware', logPath: '/mock-log' }; }
          if (command === 'send_payload') {
            const value = args.request.value;
            if (value === 'fail') throw new Error('mock send failed');
            window.mockSends.push(value);
            if (value === 'slow') await new Promise(resolve => { window.finishSend = resolve; });
            return value.length;
          }
          throw new Error(`Unexpected mock IPC: ${command}`);
        },
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('#connect-button').click();
    await page.waitForFunction(() => document.querySelector('#connect-button').textContent === 'Disconnect');
    const format = page.locator('#receive-format');
    const output = page.locator('#terminal-output');
    const input = page.locator('#manual-input');
    const emit = bytes => page.evaluate(bytes => window.emitSerial(bytes), bytes);
    const rendered = text => page.waitForFunction(text => document.querySelector('#terminal-output').textContent.includes(text), text);
    assert.equal(await format.inputValue(), 'text');
    // Original Text mode still decodes UTF-8 split across receive events.
    await emit([0xE4, 0xB8]); await emit([0xAD, 0xE6, 0x96, 0x87]); await rendered('中文');
    await format.selectOption('hex');
    assert.equal((await output.textContent()).includes('中文'), false);
    const bytes = [0, 1, 0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x7f, 0x80, 0xfe, 0xff, 0xc0, 0x0d, 0x0a, 0x20, 0x41, 0x42];
    await emit(bytes);
    await rendered('00 01 1B 5B 33 31 6D 7F 80 FE FF C0 0D 0A 20 41\n42');
    assert.equal(await output.locator('[style]').count(), 0);
    // Hex rendering affects received bytes only; manual sends retain Text mode.
    await input.fill('help'); await input.press('Enter');
    await page.waitForFunction(() => document.querySelector('#manual-input').value === '');
    assert.deepEqual(await page.evaluate(() => window.mockSends), ['help']);
    await rendered('[TX] help');
    // Manual pause buffers the formatted display while byte counters keep rising.
    await page.locator('#pause-receive').click();
    const frozen = await output.textContent();
    await emit([0xde, 0xad]); await page.waitForTimeout(60);
    assert.equal(await output.textContent(), frozen);
    await page.locator('#pause-receive').click(); await rendered('DE AD');
    await page.locator('#clear-terminal').click();
    assert.equal((await output.textContent()).includes('DE AD'), false);
    await emit([0xca, 0xfe]); await rendered('CA FE');
    // Switching with pending paused output drops old display data and keeps manual pause.
    await page.locator('#pause-receive').click(); await emit([0xbb, 0xcc]);
    await format.selectOption('text');
    assert.equal(await page.locator('#pause-receive').textContent(), 'Resume display');
    await emit([0x4f, 0x4b, 0x0a]);
    await page.locator('#pause-receive').click(); await rendered('OK');
    assert.equal((await output.textContent()).includes('BB CC'), false);
    // Text decoder state is reset on format change, preventing old partial bytes leaking.
    await emit([0xe4, 0xb8]); await format.selectOption('hex'); await emit([0xad]); await rendered('AD');
    await format.selectOption('text'); await emit([0x4e, 0x45, 0x57]); await rendered('NEW');
    assert.equal((await output.textContent()).includes('中'), false);
    await format.selectOption('hex');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('mock-config') || '{}').ui?.receiveFormat === 'hex');
    await page.reload(); assert.equal(await format.inputValue(), 'hex');
    await page.locator('#connect-button').click();
    await page.waitForFunction(() => typeof window.emitSerial === 'function');
    const seed = Array.from({ length: 1800 }, (_, i) => i % 256);
    await emit(seed); await rendered('00 01 02 03');
    // Scrolling freezes Hex just like Text and returning to bottom resumes it.
    await output.hover(); await page.mouse.wheel(0, -200);
    await page.waitForFunction(() => document.querySelector('#pause-receive').textContent === 'Resume display');
    const scrolled = await output.textContent(), top = await output.evaluate(el => el.scrollTop);
    await emit([0xee, 0xff]); await page.waitForTimeout(80);
    assert.equal(await output.textContent(), scrolled); assert.equal(await output.evaluate(el => el.scrollTop), top);
    await output.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await rendered('EE FF');
    // All controls remain accessible with the Commands sidebar at minimum window size.
    await page.locator('#toggle-commands').click();
    const pane = await page.locator('.terminal-pane').boundingBox();
    const box = await format.boundingBox();
    assert.ok(box && box.x >= pane.x && box.x + box.width <= pane.x + pane.width && box.y + box.height <= pane.y + pane.height);
    if (process.env.HUSH_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.HUSH_SCREENSHOT_DIR, 'hush-uart-hex.png') });
    assert.deepEqual(errors, []);
    console.log('PASS UART: original bytes and controls/invalid UTF-8, 16-byte rows, Text decoding, independent manual sends, pause/resume, clear, format switch with queued data/partial UTF-8, preference after reload, scroll freeze, minimum-width Commands layout. Mock IPC only; no hardware accessed.');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
