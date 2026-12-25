import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** Every @font-face in a generated sheet, with its unicode-range as [start, end] pairs. */
function faces(sheet: string) {
  return read(`src/assets/inter/${sheet}`)
    .split("@font-face")
    .slice(1)
    .map((css) => {
      const get = (property: string) => new RegExp(`${property}: ([^;]+);`).exec(css)![1];
      return {
        face: `${get("font-family")} ${get("font-style")} ${get("font-weight")}`,
        file: /url\("\.\/([^"]+)"\)/.exec(css)![1],
        ranges: get("unicode-range")
          .split(",")
          .map((r) => r.replace("U+", "").split("-").map((hex) => parseInt(hex, 16)))
          .map((ends) => [ends[0], ends.at(-1)!] as const),
      };
    });
}

describe("self-hosted Inter", () => {
  test("the page preloads only Regular and asks no other origin for fonts", () => {
    const html = read("index.html");
    expect(html).not.toContain("rsms.me");
    const preloads = html.match(/<link[^>]*rel="preload"[^>]*>/g);
    expect(preloads).toHaveLength(1);
    expect(preloads![0]).toContain('href="/src/assets/inter/Inter-Regular.main.woff2"');
    expect(preloads![0]).toContain("crossorigin");
  });

  test.each(["inter.css", "inter-display.css"])("%s: a character never needs both files of a face", (sheet) => {
    const all = faces(sheet);
    for (const main of all.filter((f) => f.file.endsWith(".main.woff2"))) {
      const rest = all.find((f) => f.file === main.file.replace(".main.", ".rest."))!;
      expect(rest.face).toBe(main.face);
      const overlap = main.ranges.filter(([a, b]) => rest.ranges.some(([c, d]) => a <= d && c <= b));
      expect(overlap).toEqual([]);
      const size = readFileSync(new URL(`../src/assets/inter/${main.file}`, import.meta.url)).byteLength;
      expect(size).toBeLessThan(25_000);
    }
  });
});
