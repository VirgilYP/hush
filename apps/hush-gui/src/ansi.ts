type AnsiStyle = {
  foreground: string | null;
  background: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
};

const PALETTE = [
  "#1d232b", "#c65d58", "#72a66a", "#c7a65b",
  "#6798ca", "#a77cc7", "#69aeb1", "#d8dde5",
  "#657282", "#ec746c", "#92c97c", "#e5c870",
  "#86b5eb", "#c49ee6", "#83d0d1", "#f7f8fa",
];

function resetStyle(): AnsiStyle {
  return {
    foreground: null, background: null, bold: false, dim: false,
    italic: false, underline: false, inverse: false,
  };
}

function color(index: number): string | null {
  if (!Number.isInteger(index) || index < 0 || index > 255) return null;
  if (index < 16) return PALETTE[index];
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level}, ${level}, ${level})`;
  }
  const cube = index - 16;
  const step = (n: number): number => n === 0 ? 0 : 55 + n * 40;
  return `rgb(${step(Math.floor(cube / 36))}, ${step(Math.floor(cube / 6) % 6)}, ${step(cube % 6)})`;
}

/** Render SGR colours without allowing terminal bytes to create HTML. */
export class AnsiRenderer {
  private style = resetStyle();
  private escape = "";

  reset(): void {
    this.style = resetStyle();
    this.escape = "";
  }

  append(container: HTMLElement, value: string): void {
    const fragment = document.createDocumentFragment();
    let text = "";
    const flush = (): void => {
      if (!text) return;
      const { foreground, background, bold, dim, italic, underline, inverse } = this.style;
      if (!foreground && !background && !bold && !dim && !italic && !underline && !inverse) {
        fragment.append(document.createTextNode(text));
      } else {
        const span = document.createElement("span");
        span.textContent = text;
        if (inverse) {
          span.style.color = background ?? "var(--ansi-default-bg)";
          span.style.backgroundColor = foreground ?? "var(--ansi-default-fg)";
        } else {
          if (foreground) span.style.color = foreground;
          if (background) span.style.backgroundColor = background;
        }
        if (bold) span.style.fontWeight = "700";
        if (dim) span.style.opacity = "0.65";
        if (italic) span.style.fontStyle = "italic";
        if (underline) span.style.textDecoration = "underline";
        fragment.append(span);
      }
      text = "";
    };

    for (const character of value) {
      if (this.escape) {
        this.escape += character;
        if (this.escape.length === 2 && character !== "[") {
          this.escape = "";
        } else if (this.escape.length > 2 && /[@-~]/.test(character)) {
          if (character === "m") this.applySgr(this.escape.slice(2, -1));
          this.escape = "";
        } else if (this.escape.length > 128) {
          this.escape = "";
        }
      } else if (character === "\x1b") {
        flush();
        this.escape = character;
      } else {
        text += character;
      }
    }
    flush();
    container.append(fragment);
  }

  private applySgr(value: string): void {
    const codes = value === "" ? [0] : value.split(";").map((part) => Number(part || "0"));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0) { this.style = resetStyle(); continue; }
      if (code === 1) this.style.bold = true;
      else if (code === 2) this.style.dim = true;
      else if (code === 3) this.style.italic = true;
      else if (code === 4) this.style.underline = true;
      else if (code === 7) this.style.inverse = true;
      else if (code === 22) { this.style.bold = false; this.style.dim = false; }
      else if (code === 23) this.style.italic = false;
      else if (code === 24) this.style.underline = false;
      else if (code === 27) this.style.inverse = false;
      else if (code === 39) this.style.foreground = null;
      else if (code === 49) this.style.background = null;
      else if (code >= 30 && code <= 37) this.style.foreground = color(code - 30);
      else if (code >= 40 && code <= 47) this.style.background = color(code - 40);
      else if (code >= 90 && code <= 97) this.style.foreground = color(code - 90 + 8);
      else if (code >= 100 && code <= 107) this.style.background = color(code - 100 + 8);
      else if (code === 38 || code === 48) {
        const target = code === 38 ? "foreground" : "background";
        if (codes[i + 1] === 5 && i + 2 < codes.length) {
          this.style[target] = color(codes[i + 2]);
          i += 2;
        } else if (codes[i + 1] === 2 && i + 4 < codes.length) {
          const rgb = codes.slice(i + 2, i + 5);
          if (rgb.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
            this.style[target] = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
          }
          i += 4;
        }
      }
    }
  }
}
