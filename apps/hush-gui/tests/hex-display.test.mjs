import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHexBytes } from '../src/hex-display.ts';

test('Hex preserves every raw byte, including NUL, ESC, and invalid UTF-8', () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const text = formatHexBytes(bytes);
  assert.deepEqual(Uint8Array.from(text.trim().split(/\s+/).map(value => parseInt(value, 16))), bytes);
  assert.equal(text.includes('\x1b'), false);
  for (const line of text.trimEnd().split('\n')) {
    assert.equal(line.split(' ').length, 16);
    assert.match(line, /^[0-9A-F]{2}( [0-9A-F]{2})*$/);
  }
  assert.equal(formatHexBytes(new Uint8Array()), '');
  assert.equal(formatHexBytes(Uint8Array.of(0, 255)), '00 FF\n');
});
