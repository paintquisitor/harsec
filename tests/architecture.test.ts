import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const src = new URL("../src/", import.meta.url);

it("keeps network and process APIs out of application code and clocks out of core", () => {
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"));
  const offenders = files.filter((path) => {
    const source = readFileSync(new URL(path, src), "utf8");
    const imports = [...source.matchAll(/\b(?:from\s*|(?:import|require)\s*(?:\(\s*)?)["']([^"']+)["']/g)];
    const dockerCli = path === "sandbox/docker-cli.ts";
    const childProcessImports = imports.filter(([, name]) => /^(?:node:)?child_process(?:\/|$)/.test(name ?? ""));
    return imports.some(([, name]) => /^(?:node:)?(?:http|https|http2|net|tls|dgram|dns|worker_threads|cluster|inspector)(?:\/|$)/.test(name ?? ""))
      || (dockerCli
        ? childProcessImports.length !== 1 || !/^import \{ spawn \} from "node:child_process";$/m.test(source)
          || /\bexec(?:Sync|File|FileSync)?\b|shell\s*:\s*true|process\.env/.test(source)
        : childProcessImports.length !== 0 || /\bspawn\s*\(/.test(source))
      || /\b(?:fetch\s*\(|(?:WebSocket|EventSource|XMLHttpRequest)\b)/.test(source)
      || (path.startsWith("sandbox/") && imports.some(([, name]) =>
        /(?:^|\/)(?:database|sessions|evidence|gateway)(?:\/|$)/.test(name ?? "")))
      || (path.startsWith("core/") && (
        imports.some(([, name]) => /^node:(?!(?:util|crypto)$)/.test(name ?? ""))
        || /\b(?:Date|setTimeout|performance|Math\.random)\b/.test(source)
      ));
  });
  expect(offenders).toEqual([]);
});

it("exports a single in-process provider factory", () => {
  const gateway = new URL("gateway/", src);
  const exports = readdirSync(gateway, { encoding: "utf8" }).filter((path) => path.endsWith(".ts"))
    .flatMap((path) => [...readFileSync(new URL(path, gateway), "utf8")
      .matchAll(/\bexport\s+(?:async\s+)?(?:function|const|class)\s+(create\w*Provider)\b/g)]
      .map(([, name]) => [path, name]));
  expect(exports).toEqual([["mock-provider.ts", "createMockProvider"]]);
});

it("keeps handoffs out of scheduling", () => {
  expect(readFileSync(new URL("core/scheduler.ts", src), "utf8"))
    .not.toMatch(/\b(?:from\s*|import\s*(?:\(\s*)?)["'][^"']*handoff\.js["']/);
});
