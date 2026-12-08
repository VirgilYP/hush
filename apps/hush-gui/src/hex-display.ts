/** Display original receive bytes, including control and invalid UTF-8 bytes. */
export function formatHexBytes(bytes: Uint8Array): string {
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    lines.push(Array.from(bytes.subarray(offset, offset + 16), byte =>
      byte.toString(16).padStart(2, "0").toUpperCase()).join(" "));
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}
