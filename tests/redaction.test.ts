import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { EVIDENCE_LIMITS } from "../src/core/evidence.js";
import { checkRedactedText, defaultRedactor, hasCanonicalJsonSecrets } from "../src/core/redaction.js";

const fake = "FAKE0SECRET0MARKER0DO0NOT0USE";

it.each([
  ["private_key_block", `prefix -----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END RSA PRIVATE KEY----- suffix`,
    "prefix [REDACTED:private_key_block] suffix"],
  ["private_key_block", `prefix -----BEGIN PRIVATE KEY-----\n${fake} suffix`, "prefix [REDACTED:private_key_block]"],
  ["jwt", `eyJ${fake}.eyJ${fake}.${fake}`, "[REDACTED:jwt]"],
  ["url_credentials", `https://fake-user:${fake}@example.invalid/path`, "https://[REDACTED:url_credentials]@example.invalid/path"],
  ["authorization_header", `Bearer ${fake}`, "Bearer [REDACTED:authorization_header]"],
  ["known_token", "AKIA" + "FAKE".repeat(4), "[REDACTED:known_token]"],
  ["known_token", "ghp_" + "F".repeat(36), "[REDACTED:known_token]"],
  ["known_token", "github_pat_" + fake, "[REDACTED:known_token]"],
  ["known_token", "sk_test_" + fake, "[REDACTED:known_token]"],
  ["known_token", "sk-ant-" + fake, "[REDACTED:known_token]"],
  ["known_token", "sk-proj-" + fake, "[REDACTED:known_token]"],
  ["known_token", "AIza" + (fake + "FAKEFAKE").slice(0, 35), "[REDACTED:known_token]"],
  ["known_token", "xoxb-" + fake + "---", "[REDACTED:known_token]"],
  ["secret_assignment", `PASSWORD='${fake}'`, "PASSWORD='[REDACTED:secret_assignment]'"],
  ["secret_assignment", `passphrase=${fake}`, "passphrase=[REDACTED:secret_assignment]"],
  ["secret_assignment", "password=----- next", "password=[REDACTED:secret_assignment] next"],
  ["secret_assignment", `api-key: ${fake}`, "api-key: [REDACTED:secret_assignment]"],
  ["secret_assignment", `const apiKey: string = "${fake}"`, 'const apiKey: string = "[REDACTED:secret_assignment]"'],
  ["secret_assignment", `val token: String = "${fake}"`, 'val token: String = "[REDACTED:secret_assignment]"'],
  ["secret_assignment", `var password string = "${fake}"`, 'var password string = "[REDACTED:secret_assignment]"'],
  ["secret_assignment", JSON.stringify({ access_token: fake }), '{"access_token":"[REDACTED:secret_assignment]"}'],
])("redacts %s and is idempotent", (rule, input, output) => {
  const result = defaultRedactor.redact(input);
  expect(result).toEqual({ text: output, rules: { [rule]: 1 } });
  expect(result.text).not.toContain(fake);
  expect(defaultRedactor.redact(result.text)).toEqual({ text: output, rules: {} });
  if (input.startsWith("{")) expect(JSON.parse(result.text)).toEqual({ access_token: "[REDACTED:secret_assignment]" });
});

it.each([
  ["(token: Token) => result", "(token: "],
  ["case 'token':\n f = result", "case 'token':\n "],
  ['SyntaxKind["LastTriviaToken"] = 6', 'SyntaxKind["LastTriviaToken"] = '],
  ["secret: number) => Buffer", "secret: "],
])("keeps the surrounding code when rescanning %s", (input, prefix) => {
  const { text } = defaultRedactor.redact(input);
  expect(text.startsWith(prefix)).toBe(true);
  expect(defaultRedactor.redact(text)).toEqual({ text, rules: {} });
});

it.each([
  `token: Map<sk-${fake}, x> = [REDACTED:secret_assignment]`,
  `\nvar password AKIA${fake} = "[REDACTED:secret_assignment]"`,
])("detects a residual secret in the type with a masked initializer %#", (text) => {
  expect(() => checkRedactedText(text)).toThrow("Residual evidence secret.");
  expect(hasCanonicalJsonSecrets(JSON.stringify([text]))).toBe(true);
});

it("applies both rules to a named authorization header", () => {
  const result = defaultRedactor.redact(`Authorization: Bearer ${fake}`);
  expect(result).toEqual({
    text: "Authorization: [REDACTED:secret_assignment] [REDACTED:authorization_header]",
    rules: { authorization_header: 1, secret_assignment: 1 },
  });
  expect(defaultRedactor.redact(result.text).rules).toEqual({});
});

it("redacts a named authorization header after an equals sign", () => {
  expect(defaultRedactor.redact(`Authorization=Bearer ${fake}`)).toEqual({
    text: "Authorization=[REDACTED:secret_assignment] [REDACTED:authorization_header]",
    rules: { authorization_header: 1, secret_assignment: 1 },
  });
});

it.each([
  "-----BEGIN PUBLIC KEY-----\nFAKE\n-----END PUBLIC KEY-----",
  "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----",
  "NODE_ENV=production", "eyJFAKE.eyJFAKE.FAKE", "https://example.invalid", "Bearer FAKE", "AKIAFAKE",
])("preserves %s", (text) => {
  expect(defaultRedactor.redact(text)).toEqual({ text, rules: {} });
});

it.each(["-----BEGIN ", "password=", "Bearer ", "eyJFAKE", "https://fake:"])(
  "bounds scanning time for 1 MiB of repeated %s", (prefix) => {
    const size = EVIDENCE_LIMITS.maxInputBytes;
    const input = prefix.repeat(Math.ceil(size / prefix.length)).slice(0, size);
    function measure() {
      const start = performance.now();
      defaultRedactor.redact(input);
      return performance.now() - start;
    }
    measure();
    expect(Math.min(measure(), measure(), measure())).toBeLessThan(2_000);
  },
);

it("is idempotent on 10000 seeded concatenations of rule fragments", () => {
  const fragments = [
    fake, "-", ".", ":", ",", "@", " ", "\n", '"', "'", "]",
    "https://fake-user:", `https://fake-user:${fake}@example.invalid`,
    "-----BEGIN PRIVATE KEY-----\n", "-----END PRIVATE KEY-----",
    "eyJ", `eyJ${fake}.eyJ${fake}.${fake}`, "Bearer ", "Token ",
    "password=", `token=${fake}`, `auth:"${fake}"`, "xoxb-" + fake + "--",
    "sk-" + fake, "[REDACTED:secret_assignment]",
  ];
  let state = 0xabad1dea;
  function next(limit: number) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  }
  for (let index = 0; index < 10000; index++) {
    // Preserve the original 5000 samples before widening the alphabet.
    if (index === 5000) fragments.push(
      "[REDACTED:authorization_header]", "[redacted:jwt]", "\u3000", "\u2028", "{", "}", ";",
      String.raw`\"secret\": \"`, String.raw`\\\"`, "Basic ", "https://a@x:", "@host/", "pwd=",
      "=>", ":=", "==", "!=", ":-", "?=",
    );
    const text = Array.from({ length: 1 + next(16) }, () => fragments[next(fragments.length)]).join("");
    const first = defaultRedactor.redact(text);
    expect(defaultRedactor.redact(first.text), `seeded sample ${index}: ${JSON.stringify(text)}`)
      .toEqual({ text: first.text, rules: {} });
  }
});
