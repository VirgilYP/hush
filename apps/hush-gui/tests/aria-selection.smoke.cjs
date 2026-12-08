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
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      const old = 'ARIA-DAP-TEMPLATE-01', fresh = 'ARIA-353CE9E682491808';
      const port = (serial, portName) => ({ portName, displayName: `ARIA CMSIS-DAP — ${portName}`, kind: 'usb', vid: 0x1acc, pid: 0x1a76, serialNumber: serial });
      const ports = [port(old, '/dev/cu.usbmodem1302'), port(fresh, '/dev/cu.usbmodem11302')];
      const probes = ports.map(p => ({ serial: p.serialNumber, displayName: `Aria · ${p.serialNumber}`, selector: `1acc:1a76-0:${p.serialNumber}`, ports: [p] }));
      window.probeLabel = '27a';
      window.mockCalls = []; window.probeScans = 0; window.mockModes = {}; window.failSwitch = false; window.delaySwitch = false;
      window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (command, args) => {
        window.mockCalls.push({ command, args });
        if (command === 'plugin:app|version') return '0.5.6';
        if (command === 'load_app_config') return { version: 2, consoleMode: 'aria', commandBankName: 'Test', transport: 'uart', serial: { portName: '/ordinary', baudRate: 115200, lineEnding: 'cr' }, hid: { path: '' }, rtt: {}, aria: { serial: fresh, mode: 'uart', uart: { portName: '/dev/cu.usbmodem11302', baudRate: 3000000, lineEnding: 'cr' }, rtt: {} }, ui: { terminalDark: true, splitPercent: 64, dm30GainMid: 8, dm30GainDb: 0, dm30AlgorithmMid: 1 }, slots: [{ id: 'help', name: 'Help', mode: 'text', value: 'help' }] };
        if (command === 'serial_ports') return [
          ...ports.map(p => p.serialNumber === fresh
            ? { ...p, probeLabel: window.probeLabel, displayName: `${window.probeLabel} · ${p.serialNumber} · ${p.displayName}` }
            : p),
          { portName: '/ordinary', displayName: 'Other UART', kind: 'unknown' },
        ];
        if (command === 'aria_probes') {
          window.probeScans++;
          return probes.map(p => p.serial === fresh
            ? { ...p, probeLabel: window.probeLabel, displayName: `${window.probeLabel} · ${p.displayName}` }
            : p);
        }
        if (command === 'rtt_probes') return probes.map(p => ({
          selector: p.selector,
          displayName: p.serial === fresh ? `${window.probeLabel} · ${p.displayName}` : p.displayName,
        }));
        if (command === 'aria_set_mode') {
          if (window.delaySwitch) await new Promise(resolve => { window.finishSwitch = resolve; });
          if (window.failSwitch) throw new Error('Probe owned by another session');
          window.mockModes[args.serial] = args.mode;
          return { mode: args.mode, result: 'ok', pending: false, dtr: false, firmware: args.serial === fresh ? '0x109' : '0x107' };
        }
        if (command === 'aria_status') {
          const status = { mode: window.mockModes[args.serial] || 'swd', result: 'ok', firmware: args.serial === fresh ? '0x108' : '0x107', pending: false, dtr: false };
          if (window.delayStatus) await new Promise(resolve => { window.finishStatus = resolve; });
          return status;
        }
        if (command === 'save_app_config') return;
        if (command === 'connect_serial') {
          const identity = args.ariaSerial === fresh ? { probeSerial: fresh, probeLabel: window.probeLabel } : {};
          return { transport: 'uart', displayName: args.settings.portName, detail: args.settings.portName, logPath: '/tmp/mock-only', ...identity };
        }
        if (command === 'disconnect_serial') return;
        throw new Error(`Unexpected mock IPC: ${command}`);
      }};
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const select = page.locator('#port-select');
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('0x108'));
    assert.equal(await page.locator('#aria-probe').count(), 0, 'only one Aria identity selector');
    assert.equal(await select.locator('option').count(), 3, 'placeholder plus both probes');
    assert.equal(await select.inputValue(), 'ARIA-353CE9E682491808');
    assert.match(await select.locator('option:checked').textContent(), /^27a · Aria · ARIA-353CE9E682491808 · \/dev\/cu\.usbmodem11302$/);
    assert.match(await page.locator('#aria-status').textContent(), /^27a · Probe SWD/);
    await select.selectOption('ARIA-DAP-TEMPLATE-01');
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('0x107'));
    await page.locator('#connect-button').click();
    await page.waitForFunction(() => document.querySelector('#connect-button').textContent === 'Disconnect');
    const connect = await page.evaluate(() => window.mockCalls.find(c => c.command === 'connect_serial').args);
    assert.equal(connect.ariaSerial, 'ARIA-DAP-TEMPLATE-01');
    assert.equal(connect.settings.portName, '/dev/cu.usbmodem1302');
    assert.equal(await select.isDisabled(), true, 'no device switch during a session');
    await page.locator('#connect-button').click();
    await select.selectOption('ARIA-353CE9E682491808');
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('27a · Probe UART'));
    await page.locator('#connect-button').click();
    await page.waitForFunction(() => document.querySelector('#connection-status').textContent.includes('Connected · 27a'));
    assert.match(await page.locator('#port-detail').textContent(), /^27a · ARIA-353CE9E682491808 · \/dev\/cu\.usbmodem11302$/);
    await page.evaluate(() => { window.probeLabel = '27A'; });
    await page.locator('#refresh-ports').click();
    await page.waitForFunction(() => document.querySelector('#connection-status').textContent.includes('Connected · 27A'));
    await page.locator('#connect-button').click();
    await page.locator('#aria-rtt').click();
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('Probe SWD'));
    assert.equal(await select.isVisible(), true, 'same picker visible in Aria RTT');
    assert.equal(await select.inputValue(), 'ARIA-353CE9E682491808');
    const scans = await page.evaluate(() => window.probeScans);
    await page.evaluate(() => { window.probeLabel = '27a'; });
    await page.locator('#refresh-ports').click();
    await page.waitForFunction(n => window.probeScans > n, scans);
    assert.equal(await select.inputValue(), 'ARIA-353CE9E682491808');
    assert.match(await select.locator('option:checked').textContent(), /^27a · Aria/);
    assert.match(await page.locator('#aria-status').textContent(), /^27a · Probe SWD/);
    assert.equal(await page.locator('#rtt-probe').inputValue(), '1acc:1a76-0:ARIA-353CE9E682491808');
    assert.equal(await page.locator('#aria-apply-mode').count(), 0, 'no separate apply button');
    const switches = await page.evaluate(() => window.mockCalls.filter(c => c.command === 'aria_set_mode').map(c => c.args));
    assert(switches.some(c => c.serial === 'ARIA-DAP-TEMPLATE-01' && c.mode === 'uart'));
    assert(switches.some(c => c.serial === 'ARIA-353CE9E682491808' && c.mode === 'swd'));
    assert.equal(await page.evaluate(() => window.mockCalls.some(c => c.command === 'connect_rtt')), false, 'choosing RTT switches probe without attaching target');
    await page.evaluate(() => { window.failSwitch = true; });
    await page.locator('#aria-uart').click();
    await page.waitForFunction(() => document.body.textContent.includes('Aria switch failed:'));
    assert.equal(await page.locator('#aria-status').textContent(), '27a · Probe state unknown');
    await page.evaluate(() => { window.failSwitch = false; window.delaySwitch = true; });
    await page.locator('#aria-uart').click();
    await page.waitForFunction(() => !!window.finishSwitch);
    assert.equal(await select.isDisabled(), true, 'device selection locked while switching');
    assert.equal(await page.locator('#aria-rtt').isDisabled(), true, 'transport locked while switching');
    assert.equal(await page.locator('#connect-button').isDisabled(), true, 'Connect waits for switching');
    await page.evaluate(() => { window.delaySwitch = false; window.finishSwitch(); });
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('Probe UART'));
    assert.equal(await select.isDisabled(), false, 'same UART click retries after failure');
    await page.evaluate(() => { window.delayStatus = true; });
    await page.locator('#refresh-ports').click();
    await page.waitForFunction(() => !!window.finishStatus);
    await page.locator('#aria-rtt').click();
    await page.waitForFunction(() => document.querySelector('#aria-status').textContent.includes('Probe SWD'));
    await page.evaluate(() => { window.delayStatus = false; window.finishStatus(); });
    await page.waitForFunction(() => !document.querySelector('#aria-rtt').disabled);
    assert.match(await page.locator('#aria-status').textContent(), /Probe SWD/, 'stale UART status cannot overwrite the completed SWD switch');

    await page.setViewportSize({ width: 960, height: 640 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'single selector fits minimum window');
    await page.locator('#transport-uart').click();
    await page.waitForFunction(() => document.querySelector('#device-field-label').textContent === 'Port');
    assert.equal(await select.locator('option').count(), 4, 'ordinary UART retains all ports');
    assert.equal(await select.inputValue(), '/ordinary', 'separate UART config preserved');
    assert.match(await select.locator('option[value="/dev/cu.usbmodem11302"]').textContent(), /^27a · ARIA-353CE9E682491808/);
    assert.deepEqual(errors, []);
    console.log('PASS: one Aria selector; both probes; exact SN/port binding; RTT continuity; automatic mode switch/readback; failure/retry; switch/session guards; refresh; ordinary UART isolation');
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
