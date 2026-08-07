import type { Component } from "@earendil-works/pi-tui";

/**
 * Chat layout shell: transcript grows from the top, composer chrome stays
 * docked to the bottom of the terminal viewport.
 *
 * pi-tui main-screen overlays pad short content to terminal height so
 * bottom-anchored panels have screen-relative positions. Without a docked
 * composer, opening `/setup` or the palette jumps the input from mid-screen
 * to the top and leaves a canyon above the picker. Filling the shortfall
 * with blank rows keeps that chrome stable before and after overlays.
 */
export class ChatShell implements Component {
  constructor(
    private readonly top: readonly Component[],
    private readonly bottom: readonly Component[],
    private readonly getTermHeight: () => number = defaultTermHeight,
  ) {}

  invalidate(): void {
    for (const child of this.top) {
      child.invalidate?.();
    }
    for (const child of this.bottom) {
      child.invalidate?.();
    }
  }

  render(width: number): string[] {
    const topLines = renderComponents(this.top, width);
    const bottomLines = renderComponents(this.bottom, width);
    const termHeight = Math.max(1, Math.floor(this.getTermHeight()));
    const spacerLines = Math.max(0, termHeight - topLines.length - bottomLines.length);
    if (spacerLines === 0) {
      return topLines.length === 0
        ? bottomLines
        : bottomLines.length === 0
          ? topLines
          : [...topLines, ...bottomLines];
    }
    return [...topLines, ...Array.from({ length: spacerLines }, () => ""), ...bottomLines];
  }
}

function renderComponents(components: readonly Component[], width: number): string[] {
  const lines: string[] = [];
  for (const component of components) {
    lines.push(...component.render(width));
  }
  return lines;
}

function defaultTermHeight(): number {
  const rows = process.stdout.rows;
  return typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24;
}
