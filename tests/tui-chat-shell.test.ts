import { describe, expect, test } from "bun:test";
import type { Component } from "@earendil-works/pi-tui";

import { ChatShell } from "../apps/tui/src/ui/chat-shell";

class FixedLines implements Component {
  constructor(private readonly lines: string[]) {}

  invalidate(): void {}

  render(_width: number): string[] {
    return [...this.lines];
  }
}

describe("ChatShell", () => {
  test("docks bottom chrome and fills shortfall so overlays cannot reflow the composer", () => {
    const shell = new ChatShell(
      [new FixedLines(["header", "transcript"])],
      [new FixedLines(["Idle", "composer", "status"])],
      () => 12,
    );

    const lines = shell.render(40);

    expect(lines).toHaveLength(12);
    expect(lines.slice(0, 2)).toEqual(["header", "transcript"]);
    expect(lines.slice(-3)).toEqual(["Idle", "composer", "status"]);
    expect(lines.slice(2, -3).every((line) => line === "")).toBe(true);
  });

  test("does not insert spacer when content already fills the viewport", () => {
    const shell = new ChatShell(
      [new FixedLines(["a", "b", "c", "d", "e"])],
      [new FixedLines(["composer", "status"])],
      () => 7,
    );

    expect(shell.render(40)).toEqual(["a", "b", "c", "d", "e", "composer", "status"]);
  });

  test("lets long transcripts grow past the viewport without clipping the composer", () => {
    const shell = new ChatShell(
      [new FixedLines(Array.from({ length: 20 }, (_, index) => `line-${index}`))],
      [new FixedLines(["composer", "status"])],
      () => 8,
    );

    const lines = shell.render(40);
    expect(lines).toHaveLength(22);
    expect(lines[0]).toBe("line-0");
    expect(lines.slice(-2)).toEqual(["composer", "status"]);
  });
});
