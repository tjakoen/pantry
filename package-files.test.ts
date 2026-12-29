import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import pkg from "./package.json" with { type: "json" };

// A file the published code imports but `files` omits works in this checkout and fails for everyone
// who installs the package, which is how `pantry open` shipped broken.
test("every relative import in a published file is published too", () => {
  const shipped = (path: string) => pkg.files.some((f) => path === f || path.startsWith(f.replace(/\/$/, "") + "/"));
  const missing: string[] = [];
  for (const file of pkg.files.filter((f) => f.endsWith(".ts") && existsSync(join(import.meta.dir, f)))) {
    const source = readFileSync(join(import.meta.dir, file), "utf8");
    for (const [, spec] of source.matchAll(/(?:from\s+|import\(\s*|^import\s+)["'](\.{1,2}\/[^"']+)["']/gm)) {
      const target = normalize(join(dirname(file), spec));
      if (existsSync(join(import.meta.dir, target)) && !shipped(target)) missing.push(`${file} -> ${target}`);
    }
  }
  expect(missing).toEqual([]);
});
