import { testGrant } from "./helpers/grant.js";
import { idleDeadline } from "./helpers/timer.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EVIDENCE_LIMITS, type EvidenceHandle } from "../src/core/evidence.js";
import { evaluatePolicyGate } from "../src/core/gates.js";
import { toStoreError } from "../src/database/errors.js";
import type { RunRepository } from "../src/database/run-repository.js";
import { defaultEvidenceRoot, openEvidenceStore, type EvidenceDraft, type OpenEvidenceStoreOptions } from "../src/evidence/evidence-store.js";
import { EvidenceError, type EvidenceErrorCode } from "../src/evidence/errors.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { openFileStore, tamper, testDirectory } from "./helpers/store.js";

const session = { runId: "evidence-run", snapshotId: "evidence-snapshot" };
const fake = "FAKE0SECRET0MARKER0DO0NOT0USE";
const timestamp = 1_700_000_000_000;
const draft: EvidenceDraft = {
  kind: "tool_output", source: "scanner", tool: { name: "fixture", version: "1.0" },
  mediaType: "text/plain", content: `PASSWORD=${fake}`,
};
const locator = { runId: session.runId, seq: 1, ordinal: 0 };
const redacted = "PASSWORD=[REDACTED:secret_assignment]";
const start = { kind: "start" } as const;

let dir: ReturnType<typeof testDirectory>;
let root: string;
let repository: RunRepository | undefined;

beforeEach(() => {
  dir = testDirectory();
  root = join(dir.directory, "evidence");
});

afterEach(() => {
  try {
    repository?.close();
    repository = undefined;
  } finally {
    dir.cleanup();
  }
});

function artifacts(options?: Partial<OpenEvidenceStoreOptions>) {
  return openEvidenceStore({ root, clock: () => timestamp, ...options });
}

function setup() {
  repository = openFileStore(dir.path);
  const store = artifacts();
  const manager = createSessionManager({ repository, evidence: store });
  return { repository, store, manager, run: manager.startRun(session, testGrant()) };
}

function code(code: EvidenceErrorCode) {
  return expect.objectContaining({ code, name: "EvidenceError" });
}

function expectClosed(error: unknown) {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toHaveProperty("stack");
  expect(error).not.toHaveProperty("cause");
  for (const rendered of [String(error), inspect(error), JSON.stringify(error)]) {
    expect(rendered).not.toContain(fake);
    expect(rendered).not.toContain(dir.directory);
    expect(rendered).not.toMatch(/INSERT INTO|SELECT \*/i);
  }
}

function fileFor(content: string) {
  return join(root, "sha256", createHash("sha256").update(content).digest("hex"));
}

it("persists only redacted bytes, deduplicates files and resolves verified locators", () => {
  const { run, manager, store } = setup();
  expect(defaultEvidenceRoot("/harness")).toBe("/harness/.security-harness/evidence");
  run.commit(start, [run.captureEvidence(draft), run.captureEvidence(draft)]);
  const refs = manager.listEvidence(session.runId);
  expect(refs).toMatchObject([
    { capturedAt: timestamp, seq: 1, ordinal: 0, redaction: { redactor: "default-v1", rules: { secret_assignment: 1 } } },
    { capturedAt: timestamp, seq: 1, ordinal: 1 },
  ]);
  expect(Object.isFrozen(refs)).toBe(true);
  for (const ref of refs) {
    expect(Object.isFrozen(ref)).toBe(true);
    expect(Object.isFrozen(ref.tool)).toBe(true);
    expect(Object.isFrozen(ref.redaction.rules)).toBe(true);
    store.check(ref);
  }
  expect(manager.readEvidence(locator)).toEqual({ ref: refs[0], content: redacted });
  expect(manager.readEvidence({ ...locator, ordinal: 1 }).content).toBe(redacted);
  expect(() => manager.readEvidence({ ...locator, sha256: "a".repeat(64) })).toThrow(code("evidence_invalid"));
  expect(() => manager.readEvidence({ ...locator, ordinal: 2 })).toThrow(code("evidence_invalid"));
  expect(() => manager.readEvidence({ ...locator, runId: "unknown" })).toThrow(code("evidence_invalid"));
  expect(readdirSync(join(root, "sha256"))).toEqual([refs[0]?.sha256]);
  expect(readdirSync(join(root, "tmp"))).toEqual([]);
  const artifact = fileFor(redacted);
  expect(readFileSync(artifact, "utf8")).toBe(redacted);
  expect(statSync(artifact).mode & 0o777).toBe(0o600);
  for (const name of [root, join(root, "sha256"), join(root, "tmp")]) {
    expect(statSync(name).mode & 0o777).toBe(0o700);
  }
  run.release();
  repository?.close();
  expect(readFileSync(dir.path).includes(fake)).toBe(false);
});

it("rejects forged, cloned, proxied, repeated and over-limit handles before any write", () => {
  const { run, repository } = setup();
  const handle = run.captureEvidence(draft);
  const trap = () => { throw new Error(fake); };
  const getterArray = Object.defineProperty([handle], "0", { get: trap });
  const invalid = [
    {}, Object.create(null), new Proxy(handle, {}), structuredClone(handle), fake, { content: fake },
  ];
  const before = repository.loadRun(session.runId);
  for (const evidence of [
    ...invalid.map((value) => [value]), fake, new Proxy([handle], { get: trap }),
    getterArray, new Array(1), [handle, handle],
    Array.from({ length: 17 }, (_, index) => run.captureEvidence({ ...draft, content: `Synthetic artifact ${index}` })),
  ]) {
    expect(() => run.commit(start, evidence as readonly EvidenceHandle[])).toThrow(code("evidence_invalid"));
  }
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(run.commit(start, [handle]).headSeq).toBe(1);
});

it("rejects handles from another run, snapshot or attempt, and rejects consumption twice", async () => {
  const { manager, run, repository, store } = setup();
  const before = repository.loadRun(session.runId);
  for (const binding of [
    { ...session, runId: "other-run", attempt: 1 }, { ...session, snapshotId: "other-snapshot", attempt: 1 },
  ]) {
    const other = store.capture(binding, draft);
    expect(() => run.commit(start, [other])).toThrow(code("evidence_invalid"));
  }
  expect(repository.loadRun(session.runId)).toEqual(before);
  const previousAttempt = run.captureEvidence(draft);
  run.release();
  const resumed = manager.resumeRun(session, testGrant());
  expect(() => resumed.commit(start, [previousAttempt])).toThrow(code("evidence_invalid"));

  const handle = resumed.captureEvidence(draft);
  resumed.commit(start, [handle]);
  const policy = await evaluatePolicyGate({ evaluate: async () => ({ decision: "allow" }) }, resumed.current(), idleDeadline);
  if (!policy.passed) throw new Error("Missing fixture policy proof");
  const pass = { kind: "pass_gate", proof: policy.proof } as const;
  expect(() => resumed.commit(pass, [handle])).toThrow(code("evidence_invalid"));
  expect(resumed.commit(pass).stage).toBe("sandbox_preflight");
});

it.each(["run_evidence", "run_checkpoints"])("rolls back every row when %s rejects a commit", (table) => {
  openFileStore(dir.path).close();
  repository = openFileStore(dir.path, (path, options) => {
    const db = new DatabaseSync(path, options);
    db.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON main.${table} BEGIN SELECT RAISE(ABORT, '${fake}'); END`);
    return db;
  });
  const evidence = artifacts();
  const manager = createSessionManager({ repository, evidence });
  const run = manager.startRun(session, testGrant());
  const before = repository.loadRun(session.runId);
  const handle = run.captureEvidence(draft);
  let error: unknown;
  try { run.commit(start, [handle]); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ code: "store_constraint" });
  expectClosed(error);
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(run.current().headSeq).toBe(0);
  expect(() => run.commit(start, [handle])).toThrow(expect.objectContaining({ code: "session_closed" }));
  expect(manager.listEvidence(session.runId)).toEqual([]);
  expect(readFileSync(fileFor(redacted), "utf8")).toBe(redacted);
  run.release();
  repository.close();
  expect(readFileSync(dir.path).includes(fake)).toBe(false);
  repository = openFileStore(dir.path);
  expect(createSessionManager({ repository, evidence }).resumeRun(session, testGrant()).current().attempt).toBe(2);
});

it.each([
  ["throw", () => { throw new Error(fake); }],
  ["leave a secret", (text: string) => ({ text, rules: {} })],
  ["return invalid counters", () => ({ text: "", rules: { jwt: -1 } })],
  ["return malformed text", () => ({ text: "\uD800", rules: {} })],
  ["return invalid JSON", () => ({ text: "{", rules: {} })],
] as const)("fails closed if a custom redactor can %s", (_label, redact) => {
  const store = artifacts({ redactor: { id: "fixture-v1", redact } });
  let error: unknown;
  try {
    store.capture({ ...session, attempt: 1 }, { ...draft, mediaType: "application/json", content: JSON.stringify({ token: fake }) });
  } catch (caught) { error = caught; }
  expect(error).toMatchObject(code("redaction_failed"));
  expectClosed(error);
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
});

it("reserves the default redactor id for the built-in instance", () => {
  expect(() => artifacts({ redactor: { id: "default-v1", redact: (text) => ({ text, rules: {} }) } }))
    .toThrow(code("evidence_invalid"));
  expect(readdirSync(dir.directory)).toEqual([]);
});

it.each([
  String.raw`{"value":"https:\/\/fake-user:${fake}@example.invalid"}`,
  String.raw`{"Bearer\u0020${fake}":"synthetic"}`,
])("rejects decoded JSON secrets left by a custom redactor %#", (content) => {
  const store = artifacts({ redactor: { id: "fixture-v1", redact: (text) => ({ text, rules: {} }) } });
  expect(() => store.capture({ ...session, attempt: 1 }, { ...draft, mediaType: "application/json", content }))
    .toThrow(code("redaction_failed"));
});

it.each([
  ["canonical JSON", "application/json", JSON.stringify(["https://fake-user:\t" + fake + "@example.invalid"])],
  ["plain text", "text/plain", "Bearer " + fake],
] as const)("rejects a residual secret in %s", (_label, mediaType, text) => {
  const json = mediaType === "application/json";
  const store = artifacts({ redactor: { id: "fixture-v1", redact: (input) => ({ text: json ? text : input, rules: {} }) } });
  expect(() => store.capture({ ...session, attempt: 1 }, { ...draft, mediaType, content: json ? "0" : text }))
    .toThrow(code("redaction_failed"));
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
  expect(readdirSync(join(root, "tmp"))).toEqual([]);
});

it("rejects a lone surrogate in a decoded JSON string without writing files", () => {
  const store = artifacts();
  const content = String.raw`["\uD800"]`;
  expect(() => store.capture({ ...session, attempt: 1 }, { ...draft, mediaType: "application/json", content }))
    .toThrow(code("redaction_failed"));
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
  expect(readdirSync(join(root, "tmp"))).toEqual([]);
});

it("fails closed beyond the JSON traversal limit", () => {
  const store = artifacts();
  const capture = (depth: number) => store.capture({ ...session, attempt: 1 }, {
    ...draft, mediaType: "application/json", content: "[".repeat(depth) + '"fixture"' + "]".repeat(depth),
  });
  expect(() => capture(129)).toThrow(code("redaction_failed"));
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
  expect(() => capture(128)).not.toThrow();
});

it("rejects getters, proxies, malformed input, invalid JSON and UTF-8 byte limit overflow", () => {
  const store = artifacts();
  const capture = (data: unknown) => store.capture({ ...session, attempt: 1 }, data);
  const trap = () => { throw new Error(fake); };
  for (const data of [
    Object.defineProperty({ ...draft }, "content", { get: trap }),
    new Proxy(draft, { get: trap }),
    { ...draft, tool: Object.defineProperty({ name: "fixture" }, "version", { get: trap }) },
    { ...draft, content: "\uD800" }, { ...draft, mediaType: "application/json", content: "{" },
  ]) expect(() => capture(data)).toThrow(code("evidence_invalid"));

  expect(() => capture({ ...draft, content: "ę".repeat(EVIDENCE_LIMITS.maxInputBytes / 2) + "x" }))
    .toThrow(code("evidence_too_large"));
  expect(() => capture({ ...draft, content: "token=" + "x".repeat(EVIDENCE_LIMITS.maxInputBytes) }))
    .toThrow(code("evidence_too_large"));
  expect(() => capture({ ...draft, content: "token=x\n".repeat(40_000) })).toThrow(code("evidence_too_large"));
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
});

it("rejects an invalid or throwing clock without writing a ref", () => {
  repository = openFileStore(dir.path);
  for (const [runId, clock] of [["negative", () => -1], ["throws", () => { throw new Error(fake); }]] as const) {
    const manager = createSessionManager({ repository, evidence: artifacts({ clock }) });
    const run = manager.startRun({ ...session, runId }, testGrant());
    let error: unknown;
    try { run.captureEvidence(draft); } catch (caught) { error = caught; }
    expect(error).toMatchObject(code("evidence_invalid"));
    expectClosed(error);
    expect(manager.listEvidence(run.current().runId)).toEqual([]);
  }
});

it("round-trips JSON, empty artifacts and leading UTF-8 BOM bytes", () => {
  const { run, manager } = setup();
  run.commit(start, [
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify({ token: fake }) }),
    run.captureEvidence({ ...draft, content: "" }),
    run.captureEvidence({ ...draft, content: "\uFEFFfixture" }),
  ]);
  expect(JSON.parse(manager.readEvidence(locator).content)).toEqual({ token: "[REDACTED:secret_assignment]" });
  expect(manager.readEvidence({ ...locator, ordinal: 1 }).content).toBe("");
  expect(manager.readEvidence({ ...locator, ordinal: 2 }).content).toBe("\uFEFFfixture");
});

const assignmentMarker = "[REDACTED:secret_assignment]";
it.each([
  "SPRING_DATASOURCE_PASSWORD",
  "NEXT_PUBLIC_STRIPE_API_KEY",
  "TF_VAR_database_master_password",
  "AZURE_STORAGE_ACCOUNT_ACCESS_KEY",
  "POSTGRES_ADMIN_USER_PASSWORD",
])("redacts long environment variable %s in text and JSON", (name) => {
  const { run, manager } = setup();
  const content = `${name}=${fake}`;
  const safe = `${name}=${assignmentMarker}`;
  run.commit(start, [
    run.captureEvidence({ ...draft, content }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify({ [name]: fake }) }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify({ [content]: "fixture" }) }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify([content]) }),
  ]);
  const expected = [
    safe, JSON.stringify({ [name]: assignmentMarker }), JSON.stringify({ [safe]: assignmentMarker }), JSON.stringify([safe]),
  ];
  for (const [ordinal, text] of expected.entries()) {
    const stored = manager.readEvidence({ ...locator, ordinal }).content;
    expect(stored).not.toContain(fake);
    expect(stored).toBe(text);
  }
});

it.each([
  ["assignment", `password=${assignmentMarker}${fake}`, `password=${assignmentMarker}`],
  ["URL", `https://[REDACTED:url_credentials]x:${fake}@example.invalid`,
    "https://[REDACTED:url_credentials]@example.invalid"],
])("redacts a placeholder-prefixed %s in text and JSON", (_label, content, expected) => {
  const { run, manager } = setup();
  run.commit(start, [
    run.captureEvidence({ ...draft, content }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify([content]) }),
  ]);
  expect(manager.readEvidence(locator).content).toBe(expected);
  expect(manager.readEvidence({ ...locator, ordinal: 1 }).content).toBe(JSON.stringify([expected]));
});

it.each([
  `user[:password] = "${fake}"`,
  `options[:password] = "${fake}"`,
  `params[:api_key] = '${fake}'`,
  `ENV[:token]=${fake}`,
  `h[:secret] => "${fake}"`,
  `const API_KEY: &str = "${fake}";`,
  `let password: &str = "${fake}";`,
  `val apiKey: String? = "${fake}"`,
  `api_key: Optional[str] = "${fake}"`,
  `TOKEN: Final[str] = "${fake}"`,
  `static TOKEN: &'static str = "${fake}"`,
  `apiKey: string | undefined = "${fake}"`,
  `apiKey: string | null = "${fake}"`,
  "\tvar token TokenSource = src",
  `\tvar token oauth2Token = "${fake}"`,
  `\nvar\t token TokenSource = "${fake}"`,
])("redacts only the assigned value in text and JSON for %s", (content) => {
  const { run, manager } = setup();
  run.commit(start, [
    run.captureEvidence({ ...draft, content }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify([content]) }),
  ]);
  const expected = content.replace(fake, assignmentMarker).replace("= src", "= " + assignmentMarker);
  expect(manager.readEvidence(locator).content).toBe(expected);
  expect(manager.readEvidence({ ...locator, ordinal: 1 }).content).toBe(JSON.stringify([expected]));
});

it("redacts escaped JSON embedded in plain text", () => {
  const { run, manager } = setup();
  const content = String.raw`{\"secret\": \"${fake}\"}`;
  run.commit(start, [run.captureEvidence({ ...draft, content })]);
  expect(manager.readEvidence(locator).content).toBe(String.raw`{\"secret\": \"${assignmentMarker}\"}`);
});

const pemMarker = "[REDACTED:private_key_block]";
const pemHeader = "-----BEGIN PRIVATE KEY-----\n";
const pemFooter = "-----END PRIVATE KEY-----\n";

it.each([
  ["split private key", JSON.stringify({ source: [pemHeader, fake + "\n", pemFooter, "after"] }),
    { source: [pemMarker, pemMarker, pemMarker, "after"] }],
  ["inline split private key", JSON.stringify(["before " + pemHeader, fake, pemFooter + fake, "after"]),
    ["before " + pemMarker, pemMarker, pemMarker, "after"]],
  ["next private key starts after a footer in the same leaf",
    JSON.stringify([pemHeader + "FAKE\n" + pemFooter + pemHeader, fake, pemFooter, "after"]),
    [pemMarker + "\n" + pemMarker, pemMarker, pemMarker, "after"]],
  ["unterminated private key scoped to siblings", JSON.stringify([[pemHeader, fake, null, fake], ["after"]]),
    [[pemMarker, pemMarker, null, pemMarker], ["after"]]],
  ["number", '{ "max_tokens": 100 }', { max_tokens: assignmentMarker }],
  ["null", '{"secret":null}', { secret: assignmentMarker }],
  ["array", '{"tokens":["a","b"]}', { tokens: assignmentMarker }],
  ["object", '{"auth":{"user":"a"}}', { auth: assignmentMarker }],
  ["boolean", '{"passphrase":true}', { passphrase: assignmentMarker }],
  ["escaped URL", String.raw`{"notes":["https:\/\/fake-user:${fake}@example.invalid"]}`,
    { notes: ["https://[REDACTED:url_credentials]@example.invalid"] }],
  ["escaped key", String.raw`{"pass\u0077ord":"${fake}"}`, { password: assignmentMarker }],
  ["long value", JSON.stringify({ password: "x".repeat(4096) + fake }), { password: assignmentMarker }],
  ["string key", JSON.stringify({ "Bearer FAKE0HEADER0VALUE": "synthetic" }),
    { "Bearer [REDACTED:authorization_header]": "synthetic" }],
  ["quoted assignment in leaf", JSON.stringify({ notes: `password="${fake}"` }),
    { notes: `password="${assignmentMarker}"` }],
  ["encoded assignment terminators", JSON.stringify([`password=${fake}\nfixture`, `password=${fake}"fixture"`]),
    [`password=${assignmentMarker}\nfixture`, `password=${assignmentMarker}`]],
  ["delimiters in adjacent leaves", '["password=","https://fake-user:","@example.invalid"]',
    ["password=", "https://fake-user:", "@example.invalid"]],
] as const)("redacts JSON structurally for %s", (_label, content, expected) => {
  const { run, manager } = setup();
  run.commit(start, [run.captureEvidence({ ...draft, mediaType: "application/json", content })]);
  const { content: output } = manager.readEvidence(locator);
  expect(output).not.toContain(fake);
  expect(JSON.parse(output)).toEqual(expected);
  expect(output).toBe(JSON.stringify(expected));
});

it.each([
  'SyntaxError: Unexpected token "else"',
  'Use Basic "realm"',
  String.raw`Token C:\a\b`,
  "Token ab\u0001cd",
  "GET https://example.invalid\nuser:alice\nmail:alice@example.invalid",
  "Proxy: http://proxy.invalid:8080\nNo-Proxy:localhost,admin@corp",
  ...["\t", "\r", "\f", "\v", "\u2028"].map((space) => "https://example.invalid" + space + "mail:alice@example.invalid"),
])("preserves harmless JSON message %#", (message) => {
  const { run, manager } = setup();
  const content = JSON.stringify({ message });
  run.commit(start, [run.captureEvidence({ ...draft, mediaType: "application/json", content })]);
  expect(manager.readEvidence(locator).content).toBe(content);
});

it("keeps a SARIF parse error while redacting the accompanying snippet", () => {
  const { run, manager } = setup();
  const report = (value: string) => JSON.stringify({ version: "2.1.0", runs: [{ results: [{
    message: { text: 'SyntaxError: Unexpected token "else"' },
    locations: [{ physicalLocation: { region: { snippet: { text: `else password = "${value}"` } } } }],
  }] }] });
  run.commit(start, [run.captureEvidence({ ...draft, mediaType: "application/json", content: report(fake) })]);
  expect(manager.readEvidence(locator).content).toBe(report(assignmentMarker));
});

it("redacts a long unquoted value and fails closed on a long quoted plaintext value", () => {
  const { run, manager } = setup();
  const value = "x".repeat(4096) + fake;
  expect(() => run.captureEvidence({ ...draft, content: `password="${value}"` })).toThrow(code("redaction_failed"));
  const longToken = "xoxb-" + value;
  expect(() => run.captureEvidence({ ...draft, content: `password="${longToken}"` })).toThrow(code("redaction_failed"));
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
  run.commit(start, [run.captureEvidence({ ...draft, content: `password=${value}` })]);
  expect(manager.readEvidence(locator).content).toBe(`password=${assignmentMarker}`);
});

const typeJwt = `eyJFAKEHEADER.eyJ${fake}.sig`;
const typeGithub = "ghp_" + fake.padEnd(36, "F");

it.each([
  ["JWT as type", `token: ${typeJwt} = expired`],
  ["GitHub token in union", `token: A | ${typeGithub} = x`],
  ["JWT in union", `token: str | ${typeJwt} = None`],
  ["JWT in Optional", `auth: Optional[${typeJwt}] = None`],
  ["JWT in YAML list type", `- token: List[${typeJwt}] = x`],
  ["token in literal type", `api_key: Literal["sk-${fake}"] = DEFAULT`],
  ["token in map type", `token: Map<sk-${fake}, x> = 1`],
  ["Slack token in type", `token: X[xoxb-${fake}] = 1`],
  ["Bearer JWT in type", `token: Dict[str, "Bearer ${typeJwt}"] = h`],
  ["Bearer value in type", `token: Dict[str, "Bearer ${fake}"] = h`],
  ["URL in annotation", `secret: Annotated[str, "https://u:${fake}@db.invalid"] = Field()`],
  ["access key after lifetime", `password: &'static AKIA${fake} = x`],
  ["GitHub token as type", `token: ${typeGithub} = x`],
  ["GitHub token as Go type", `var token ${typeGithub} = x`],
  ["tab before Go GitHub token", `\tvar token ${typeGithub} = x`],
  ["newline before Go access key", `\nvar password AKIA${fake} = "v"`],
  ["tab before Go payment token", `\tvar secret sk_live_${fake} = nil`],
  ["PEM starting in type", `secret: X[-----BEGIN PRIVATE KEY-----] = x\n${fake}\n-----END PRIVATE KEY-----`],
  ["fat arrow with quotes", `'password' => '${fake}'`],
  ["colon equals with quotes", `secret := "${fake}"`],
  ["colon equals", `token := ${fake}`],
  ["fat arrow", `password => ${fake}`],
  ["equality", `if password == "${fake}"`],
  ["strict equality", `token === '${fake}'`],
  ["inequality", `password != "${fake}"`],
  ...["?=", "+=", "||=", "??="].map((op) => ["assignment " + op, `password ${op} "${fake}"`]),
  ["typed assignment with attached equals", `const apiKey: string="FAKE ${fake}"`],
  ["padded value followed by another line", `password: ${fake}=\nnext line`],
  ["equals inside value", `token: ${fake}=extra`],
  ["YAML sequence", `passwords:\n  - ${fake}`],
  ["pretty JSON array", `"api_keys": [\n "${fake}"\n]`],
  ...["...", "1.", "-", "2", "_", "+"].map((prefix) =>
    ["URL after " + prefix, `${prefix}https://user:${fake}@h`]),
  ...["password", '"password"', "'password'"].map((key) => ["form key " + key, `user[${key}]=${fake}`]),
  ...["]", "}", ",", ";", '"', "'"].map((char) => ["punctuation " + char, "password=ab" + char + fake]),
  ...[assignmentMarker + "]", assignmentMarker + "[REDACTED:jwt]", "[redacted:secret_assignment]",
    "\\[REDACTED:secret_assignment]"].map((prefix) => ["prefix " + prefix, "password=" + prefix + fake]),
  ["Bearer suffix", "Bearer [REDACTED:authorization_header]" + fake],
  ["Token suffix", "Token [REDACTED:authorization_header]/" + fake],
  ["escaped embedded quote", String.raw`\"secret\": \"abc\\\"${fake}\"`],
  ["two escape levels", String.raw`{\\\"secret\\\": \\\"${fake}\\\"}`],
  ["escaped single quote", String.raw`\'secret\': \'abc\\\'${fake}\'`],
  ["long prefix", "a".repeat(512) + "password=" + fake],
  ["long suffix", "secret" + "a".repeat(512) + ":" + fake],
  ...["\u2028", "\u3000", "\u00a0", "\t", "\n", "\f", "\v"].map((space) => ["Unicode space " + space.charCodeAt(0), "pwd=" + space + fake]),
  ["raw @ in URL user", "https://a@x:" + fake + "@host"],
  ["token used as a key", "sk-" + fake + "=sample"],
  ["quoted assignment in header", 'Bearer password="abc ' + fake + '"'],
  ["second assignment crossing a space", 'password=x;secret="abc ' + fake + '"'],
  ["PEM in assignment", "secret=-----BEGIN PRIVATE KEY-----\n" + fake + "\n-----END PRIVATE KEY-----"],
])("removes %s from stored text and JSON leaves", (_label, content) => {
  const { run, manager } = setup();
  run.commit(start, [
    run.captureEvidence({ ...draft, content }),
    run.captureEvidence({ ...draft, mediaType: "application/json", content: JSON.stringify([content]) }),
  ]);
  for (const ordinal of [0, 1]) {
    const stored = manager.readEvidence({ ...locator, ordinal }).content;
    expect(stored).not.toContain(fake);
    expect(stored).toContain("[REDACTED:");
  }
});

const sharedJwtPayload = "-eyJ".repeat(126) + "AAAA.eyJ" + "-eyJ".repeat(2047) + " ";
const heavy = '\\"' + "pwd".repeat(43) + '\\" ';
const mixed = "a b c d e f g h i j : x= a://h@h Bearer x -eyJ ";
const shapes: [string, string, string][] = [
  ["-eyJAAAAAAAA", "", "-eyJAAAAAAAA"],
  ["JWT payload near miss", "-eyJAAAAAAAA.eyJ", "-eyJAAAAAAAA"],
  [".pwd", "", ".pwd"],
  [".a-auth", "", ".a-auth"],
  [".auth", "", ".auth"],
  ["-token", "", "-token"],
  ["-sk-", "", "-sk-"],
  [".a://", "", ".a://"],
  ["xoxb- then hyphens", "xoxb-", "-"],
  ["-----BEGIN ", "", "-----BEGIN "],
  ["password= then spaces", "password=", " "],
  [":-", "", ":-"],
  ["=-", "", "=-"],
  ["-!=", "", "-!="],
  ["password= then -=>", "password=", "-=>"],
  ["token starts in type spans", "", "token: X[" + "-eyJ.ghp_.sk-.xoxb-".repeat(6) + "] = " + fake + "\n"],
  ["long type chains", "", "password: FakeTypeWithLongSyntheticName | " + "FakeType | ".repeat(128)],
  ["escaped tabs", "", "\t"],
  ["JWT shared payload", "", sharedJwtPayload],
  ["Bearer shared starts", "Bearer ", "-Bearer "],
  ["password=", "", "password="],
  ["Bearer ", "", "Bearer "],
  ["eyJFAKE", "", "eyJFAKE"],
  ["https://fake:", "", "https://fake:"],
  ["mixed", "", mixed],
];
for (const links of [7, 8]) {
  for (const [label, link] of [
    ["sk-", "sk-" + "A".repeat(255)],
    ["sk-ant-", "sk-ant-" + "A".repeat(255)],
    ["JWT", "eyJFAKEHEADER.eyJFAKEPAYLOAD." + "A".repeat(1024)],
    ["Bearer", "Bearer " + "A".repeat(4096)],
  ] as const) {
    shapes.push([label + " × " + links, link.repeat(links), heavy]);
  }
}

function timedCapture(store: ReturnType<typeof artifacts>, prefix: string, repeat: string,
  mediaType: EvidenceDraft["mediaType"], size: number = EVIDENCE_LIMITS.maxInputBytes) {
  const json = mediaType === "application/json";
  const remaining = size - (json ? JSON.stringify([prefix]).length : prefix.length);
  const width = json ? JSON.stringify(repeat).length - 2 : repeat.length;
  const tail = width === repeat.length ? repeat.slice(0, remaining % width) : " ".repeat(remaining % width);
  const leaf = prefix + repeat.repeat(Math.floor(remaining / width)) + tail;
  const content = json ? JSON.stringify([leaf]) : leaf;
  expect(Buffer.byteLength(content)).toBe(size);
  const start = performance.now();
  store.capture({ ...session, attempt: 1 }, { ...draft, content, mediaType });
  return performance.now() - start;
}

for (const type of ["text/plain", "application/json"] as const) {
  it.each(shapes)("captures 1 MiB of adversarial " + type + " %s in under 2000 ms", (name, prefix, repeat) => {
    const measure = (artifactRoot: string) => timedCapture(artifacts({ root: artifactRoot }), prefix, repeat, type);
    measure(join(dir.directory, "warm-up"));
    const elapsed = Math.min(measure(root), measure(join(dir.directory, "repeat-2")), measure(join(dir.directory, "repeat-3")));
    expect(elapsed).toBeLessThan(2000);
    console.info(`capture ${type} ${JSON.stringify(name)}: ${elapsed.toFixed(1)} ms`);
    if (repeat === heavy) {
      const [file] = readdirSync(join(root, "sha256"));
      const stored = readFileSync(join(root, "sha256", file!), "utf8");
      expect(stored).not.toContain("A".repeat(32));
      expect(stored).toContain("pwd".repeat(43));
    }
  });
}

it("scales linearly on mixed JSON at 256 KiB and 1 MiB", () => {
  const store = artifacts();
  const measure = (size: number) => timedCapture(store, "", mixed, "application/json", size);
  const median = (size: number) => [measure(size), measure(size), measure(size)].sort((a, b) => a - b)[1]!;
  measure(256 * 1024);
  const small = median(256 * 1024);
  const large = median(1024 * 1024);
  console.info(`mixed JSON: ${small.toFixed(1)} ms → ${large.toFixed(1)} ms, ${(large / small).toFixed(2)}×`);
  expect(large / small).toBeLessThan(6);
});

it("rejects a missing artifact parent directory", () => {
  expect(() => artifacts({ root: join(root, "missing", "artifacts") })).toThrow(code("evidence_path_rejected"));
});

it("removes the temporary file when writing an artifact fails", () => {
  const store = artifacts();
  const previous = process.umask(0o200);
  try {
    expect(() => store.capture({ ...session, attempt: 1 }, draft)).toThrow(code("evidence_path_rejected"));
  } finally {
    process.umask(previous);
  }
  expect(readdirSync(join(root, "tmp"))).toEqual([]);
  expect(readdirSync(join(root, "sha256"))).toEqual([]);
});

it.each(["root symlink", "hash directory symlink", "public parent", "public root", "directory drift"] as const)(
  "rejects %s", (issue) => {
    if (issue === "directory drift") {
      const store = artifacts();
      renameSync(join(root, "sha256"), join(root, "replaced"));
      mkdirSync(join(root, "sha256"), { mode: 0o700 });
      expect(() => store.capture({ ...session, attempt: 1 }, draft)).toThrow(code("evidence_path_rejected"));
      return;
    }
    const target = join(dir.directory, "target");
    switch (issue) {
      case "root symlink":
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, root);
        break;
      case "hash directory symlink":
        mkdirSync(target, { mode: 0o700 });
        mkdirSync(root, { mode: 0o700 });
        symlinkSync(target, join(root, "sha256"));
        break;
      case "public parent":
        chmodSync(dir.directory, 0o755);
        break;
      case "public root":
        mkdirSync(root, { mode: 0o700 });
        chmodSync(root, 0o755);
        break;
    }
    expect(() => artifacts()).toThrow(code("evidence_path_rejected"));
  },
);

it.each(["symlink", "hard link", "public mode"] as const)("rejects an artifact with a %s", (issue) => {
  const { run, manager } = setup();
  run.commit(start, [run.captureEvidence(draft)]);
  run.release();
  const file = fileFor(redacted);
  const target = join(root, "target");
  if (issue === "symlink") {
    renameSync(file, target);
    symlinkSync(target, file);
  } else if (issue === "hard link") {
    linkSync(file, target);
  } else {
    chmodSync(file, 0o644);
  }
  expect(() => manager.readEvidence(locator)).toThrow(code("evidence_path_rejected"));
  expect(() => manager.resumeRun(session, testGrant())).toThrow(code("evidence_path_rejected"));
});

it("rejects same-size corruption on read and dedup without rewriting the existing file", () => {
  const { run, manager } = setup();
  run.commit(start, [run.captureEvidence(draft)]);
  const file = fileFor(redacted);
  const flipped = Buffer.from(redacted);
  flipped[0] = 0x58;
  writeFileSync(file, flipped);
  expect(() => manager.readEvidence(locator)).toThrow(code("evidence_corrupt"));
  expect(() => run.captureEvidence(draft)).toThrow(code("evidence_corrupt"));
  expect(readFileSync(file)).toEqual(flipped);
});

it("blocks resume on a truncated or missing artifact and permits retry after restoration", () => {
  const { run, manager, repository } = setup();
  run.commit(start, [run.captureEvidence(draft)]);
  run.release();
  const before = repository.loadRun(session.runId);
  const file = fileFor(redacted);
  truncateSync(file, 1);
  expect(() => manager.resumeRun(session, testGrant())).toThrow(code("evidence_corrupt"));
  expect(repository.loadRun(session.runId)).toEqual(before);
  unlinkSync(file);
  expect(() => manager.resumeRun(session, testGrant())).toThrow(code("evidence_missing"));
  expect(manager.inspectRun(session.runId)).toBeDefined();
  expect(manager.listEvidence(session.runId)).toHaveLength(1);
  expect(repository.loadRun(session.runId)).toEqual(before);
  writeFileSync(file, redacted, { mode: 0o600 });
  expect(manager.resumeRun(session, testGrant()).current()).toMatchObject({ attempt: 2, headSeq: 2 });
});

it("allows retry on artifact precheck failure and requires a store when attaching or resuming refs", () => {
  const { run, repository, manager } = setup();
  const handle = run.captureEvidence(draft);
  const file = fileFor(redacted);
  unlinkSync(file);
  expect(() => run.commit(start, [handle])).toThrow(code("evidence_missing"));
  expect(run.current().headSeq).toBe(0);
  writeFileSync(file, redacted, { mode: 0o600 });
  const withoutEvidence = createSessionManager({ repository });
  const other = withoutEvidence.startRun({ ...session, runId: "no-store" }, testGrant());
  expect(() => other.captureEvidence(draft)).toThrow(code("evidence_unavailable"));
  expect(() => other.commit(start, [handle])).toThrow(code("evidence_unavailable"));

  run.commit(start, [handle]);
  expect(() => withoutEvidence.resumeRun(session, testGrant())).toThrow(expect.objectContaining({ code: "run_locked" }));
  run.release();
  expect(() => withoutEvidence.resumeRun(session, testGrant())).toThrow(code("evidence_unavailable"));
  expect(() => withoutEvidence.readEvidence(locator)).toThrow(code("evidence_unavailable"));
  expect(manager.resumeRun(session, testGrant()).current().attempt).toBe(2);
});

it("rejects a stored ref attached to a resume event", () => {
  const { run, manager } = setup();
  run.commit(start, [run.captureEvidence(draft)]);
  run.release();
  manager.resumeRun(session, testGrant()).release();
  repository?.close();
  tamper(dir.path, `INSERT INTO run_evidence SELECT run_id, 2, ordinal, snapshot_id, kind, source, tool_name,
    tool_version, media_type, sha256, size_bytes, redactor, redactions, captured_at FROM run_evidence WHERE seq = 1`);
  const reopened = repository = openFileStore(dir.path);
  const corrupted = createSessionManager({ repository: reopened, evidence: artifacts() });
  expect(() => corrupted.listEvidence(session.runId))
    .toThrow(expect.objectContaining({ code: "history_invalid" }));
  expect(() => corrupted.readEvidence({ ...locator, seq: 2 }))
    .toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("rejects invalid run ids consistently across session reads", () => {
  const { manager } = setup();
  const runId = "invalid run";
  for (const read of [
    () => manager.inspectRun(runId),
    () => manager.listEvidence(runId),
    () => manager.readEvidence({ ...locator, runId }),
  ]) {
    expect(read).toThrow(TypeError);
    expect(read).toThrow("Nieprawidłowe dane sesji uruchomienia.");
  }
});

it("limits artifact-files imports to the evidence store", () => {
  const src = new URL("../src/", import.meta.url);
  const importers = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => /["'][^"'\n]*\bartifact-files(?:\.js|\.ts)?["']/.test(readFileSync(path, "utf8")));
  expect(importers).toEqual([fileURLToPath(new URL("evidence/evidence-store.ts", src))]);
});

it("keeps the SQLite lock across capture, commit, read and stat", () => {
  const { run, manager, store } = setup();
  run.commit(start, [run.captureEvidence(draft)]);
  const { ref } = manager.readEvidence(locator);
  store.check(ref);
  const child = spawnSync(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    let db;
    try {
      db = new DatabaseSync(process.argv[1], { timeout: 0 });
      db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; ROLLBACK");
      process.stdout.write("opened");
    } catch (error) {
      process.stdout.write(JSON.stringify({ errcode: error.errcode }));
    } finally { db?.close(); }
  `, dir.path], { encoding: "utf8", timeout: 2500 });
  expect(child.status).toBe(0);
  expect(toStoreError(JSON.parse(child.stdout), "store_unavailable").code).toBe("store_locked");
});

it("produces identical refs, SQLite rows and files with the same clock", () => {
  function collect() {
    const { manager, run } = setup();
    run.commit(start, [run.captureEvidence(draft), run.captureEvidence({ ...draft, content: "fixture" })]);
    const refs = JSON.stringify(manager.listEvidence(session.runId));
    repository?.close();
    const db = new DatabaseSync(dir.path);
    try {
      const rows = db.prepare("SELECT * FROM run_evidence ORDER BY run_id, seq, ordinal").all();
      const hashes = join(root, "sha256");
      const files = readdirSync(hashes).sort().map((name) => [name, readFileSync(join(hashes, name))]);
      return { refs, rows, files };
    } finally {
      db.close();
    }
  }

  const first = collect();
  dir.cleanup();
  dir = testDirectory();
  root = join(dir.directory, "evidence");
  expect(collect()).toEqual(first);
});

it("uses closed messages, with no stack or cause, for all evidence error codes", () => {
  for (const errorCode of [
    "evidence_invalid", "evidence_too_large", "redaction_failed", "evidence_unavailable",
    "evidence_path_rejected", "evidence_missing", "evidence_corrupt", "evidence_io",
  ] as const) {
    expectClosed(new EvidenceError(errorCode));
  }
});
