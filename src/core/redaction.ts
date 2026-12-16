/// <reference lib="es2024.string" />

import { redactionRuleSchema, type RedactionResult, type RedactionRule, type Redactor } from "./evidence.js";

const secretKeyword = /passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth/i;
const placeholder = new RegExp(String.raw`\[REDACTED:(?:${redactionRuleSchema.options.join("|")})\]`, "g");
const secretPlaceholder = "[REDACTED:secret_assignment]";

// Only enter a variable-length matcher at the start of its alphabet. A failed
// scheme/key consumes at most one run of lookahead, a JWT at most three. In
// particular '-' inside a base64url run never starts another JWT probe.
const candidate = /-----BEGIN |(?<![A-Za-z0-9_.-])[A-Za-z0-9_.+-]|(?<=_)[A-Za-z0-9.+-]|(?<=[.-])(?:eyJ|sk|rk|gh|AKIA|ASIA|xox|AIza)|(?:Bearer|Basic|Token)[ \t]/gi;
const keyPart = /[A-Za-z0-9_.-]/;
const keyRun = /[A-Za-z0-9_.-]+/y;
const bracketStart = /(?<=\[(?::|\\{0,7}["'])?)/y;
const goVar = /(?<=\bvar[ \t]{1,32})/y;
const separator = assignmentSeparator(3, /\s/, /[ \t]/);
const privateHeader = /-----BEGIN (?=[A-Z0-9 ]{1,64}-----)([A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?)-----/g;
const scheme = /[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\//y;
const authority = /[^\s/?#]*/y;
const auth = /(?:Bearer|Basic|Token)[ \t]+/iy;
const jwt = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/;
const jwtContinuation = /\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/y;
const known = /(?:AKIA|ASIA)[A-Z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/;
const hyphenated = /xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35,}/;
const tokenPattern = new RegExp(
  "(?<![A-Za-z0-9_-])(?:(" + jwt.source + ")|" + hyphenated.source + ")|(?<![A-Za-z0-9_])(?:" + known.source + ")",
);
const tokenAt = new RegExp(tokenPattern.source, "y");
// JSON.stringify escapes these five whitespace characters. Other spaces
// (including U+2028) remain literal and are covered by \s.
const encodedSeparator = assignmentSeparator(7, /(?:\s|\\(?:[nrtf]|u000b))/, /(?:[ \t]|\\t)/);
const encodedGoVar = /(?<=(?:\b|\\[nrtf])var(?:[ \t]|\\t){1,32})/y;
const encodedWord = /(?:[^\s\\]|\\(?![nrtf]|u000b).)+/y;
const encodedAuthority = /(?:[^\s/?#\\]|\\(?![nrtf]|u000b).)*/y;
const encodedAuthMinimum = /(?:[^\\]|\\(?:u....|[^u])){8}/y;
const tabSeparatedPassword = /\\t[^\s\\/?#:@]+@[^\s\\/?#]/y;
const unquoted = /\S+/y;
const openingQuote = /\\{0,7}["']/y;
const rendered = new RegExp(placeholder.source, "y");

function assignmentSeparator(slashes: number, whitespace: RegExp, horizontal: RegExp): RegExp {
  const space = whitespace.source;
  const gap = horizontal.source;
  const identifier = String.raw`[A-Za-z_]\w{0,127}`;
  // Bound each member and the number of alternatives on a failed initializer.
  const member = String.raw`[&*]{0,2}(?:'\w{1,32}${gap}{1,32})?[A-Za-z_][\w.]{0,127}(?:[<\[][^\r\n=<>\[\]]{0,128}[>\]])?\??`;
  const type = String.raw`${member}(?:${gap}{0,32}\|${gap}{0,32}${member}){0,2}`;
  // An attached '=' can be part of the secret (e.g. base64 padding).
  // Only treat it as a typed initializer if a quoted value follows.
  const initializer = String.raw`(?:${gap}+=(?![=>]|${space}*$)|=(?=${gap}*\\{0,${slashes}}["']))`;
  const operator = String.raw`(?:!=|[?+|&]{0,2}=|:(?:${gap}*(${type})${initializer})?|(${identifier})${gap}*=(?![=>]))`;
  // Skip at most one standalone operator or list opener. Punctuation
  // attached to the value still belongs to the secret. Bound the skip
  // because '-' can start the next key in a run such as ':-:-'.
  return new RegExp(String.raw`(?:\\{0,${slashes}}["'])?(\])?${space}*${operator}${space}*(?:[=>:!\[{|-]{1,4}(?:${space}+|$))?`, "y");
}

function matches(pattern: RegExp, text: string, start: number): boolean {
  pattern.lastIndex = start;
  return pattern.test(text);
}

function isPlaceholder(text: string, start: number, end: number): boolean {
  return matches(rendered, text, start) && rendered.lastIndex === end;
}

// With k preceding backslashes on the opener, a delimiter has k modulo
// 2*(k+1) backslashes. For example, at one JSON escape level 1 closes
// and 3 embeds a quote. Count in UTF-16 units, excluding the closing delimiter.
function quotedEnd(text: string, start: number, width: number): number {
  const quote = text[start - 1];
  let slashes = 0;
  for (let i = start; i < text.length; i++) {
    if (i - start > 4096 + width - 1) throw new Error("Quoted evidence value exceeds the redaction limit.");
    if (text[i] === quote && slashes % (2 * width) === width - 1) return i - width + 1;
    slashes = text[i] === "\\" ? slashes + 1 : 0;
  }
  if (text.length - start > 4096) throw new Error("Quoted evidence value exceeds the redaction limit.");
  return text.length;
}

function counts() {
  const rules: Partial<Record<RedactionRule, number>> = {};
  function replace(rule: RedactionRule): string {
    rules[rule] = (rules[rule] ?? 0) + 1;
    return `[REDACTED:${rule}]`;
  }
  return { rules, replace };
}

type Replace = (rule: RedactionRule) => string;

// Without a replacement callback stop at the first match. In either mode
// the candidate cursor only advances. Lookahead never restarts inside a run.
function scan(text: string, replace: Replace): string;
function scan(text: string, replace: undefined, canonical?: boolean, typeOnly?: boolean): RedactionRule | undefined;
function scan(text: string, replace?: Replace, canonical = false, typeOnly = false): string | undefined {
  const parts: string[] = [];
  let copied = 0;
  let cursor = 0;
  let wordEnd = 0;
  const word = canonical ? encodedWord : unquoted;
  const delimiter = canonical ? encodedSeparator : separator;
  const declaration = canonical ? encodedGoVar : goVar;
  const urlAuthority = canonical ? encodedAuthority : authority;
  privateHeader.lastIndex = 0;
  let pem = privateHeader.exec(text);

  // Unquoted assignments and headers may contain another rule extending
  // past the space (e.g. a quoted assignment). Merge overlapping spans and
  // cache the word end so a chain of "password=" never rescans a suffix.
  function endOfWord(start: number): number {
    if (start >= wordEnd) wordEnd = matches(word, text, start) ? word.lastIndex : start;
    return wordEnd;
  }

  function mask(start: number, end: number, rule: RedactionRule) {
    // A one-word match may swallow the beginning of a multiline private
    // key. Keep a monotone header cursor so its body cannot be left behind.
    if (pem && pem.index < end) {
      const footer = "-----END " + pem[1] + "-----";
      const close = text.indexOf(footer, pem.index + pem[0].length);
      end = Math.max(end, close < 0 ? text.length : close + footer.length);
      privateHeader.lastIndex = end;
      pem = privateHeader.exec(text);
    }
    if (start >= copied) parts.push(text.slice(copied, start), replace!(rule));
    copied = Math.max(copied, end);
  }

  while (cursor < text.length) {
    candidate.lastIndex = cursor;
    const start = candidate.exec(text)?.index;
    if (start === undefined) break;
    const previous = text.charAt(start - 1);
    cursor = start + 1;
    if (pem?.index === start) {
      if (!replace) return "private_key_block";
      mask(start, start + 1, "private_key_block");
      cursor = copied;
      continue;
    }

    if (!/[A-Za-z0-9+.-]/.test(previous) && matches(scheme, text, start)) {
      const user = scheme.lastIndex;
      matches(urlAuthority, text, user);
      const limit = urlAuthority.lastIndex;
      // Still reject a custom redactor's split user:<TAB>password@host.
      if (canonical && text[limit - 1] === ":" && matches(tabSeparatedPassword, text, limit)) return "url_credentials";
      const host = text.slice(user, limit).lastIndexOf("@");
      if (host > 0 && text.slice(user, user + host).includes(":")) {
        cursor = user + host;
        if (!isPlaceholder(text, user, cursor)) {
          if (!replace) return "url_credentials";
          mask(user, cursor, "url_credentials");
        }
        continue;
      }
    }

    // Test the key first. In canonical JSON each 't' in a run of escaped
    // tabs could otherwise start a fresh scan of the remaining whitespace.
    if (!typeOnly && !keyPart.test(previous) && matches(keyRun, text, start)
      && secretKeyword.test(text.slice(start, keyRun.lastIndex))) {
      const keyEnd = keyRun.lastIndex;
      delimiter.lastIndex = keyEnd;
      const match = delimiter.exec(text);
      // A placeholder tail like 'secret_assignment]' isn't a bracketed key.
      // Only Go's 'var key Type =' may omit the type annotation's colon.
      if (match && (!match[1] || matches(bracketStart, text, start)) && (!match[3] || matches(declaration, text, start))) {
        const value = delimiter.lastIndex;
        // A token may itself contain a keyword and be followed by '='.
        // Never skip such a token when advancing over the assignment key.
        const token = tokenPattern.exec(text.slice(start, keyEnd));
        if (token) {
          const rule = token[1] ? "jwt" : "known_token";
          if (!replace) return rule;
          mask(start, keyEnd, rule);
        }
        // Only the type can carry a secret between the key and initializer.
        // Scan it once without nested assignments, before advancing to the value.
        const type = match[2] ?? match[3];
        if (type) {
          const rule = scan(type, undefined, canonical, true);
          if (rule) {
            if (!replace) return rule;
            const typeStart = keyEnd + match[0].indexOf(type);
            mask(typeStart, typeStart + type.length, rule);
          }
        }
        if (matches(openingQuote, text, value) && openingQuote.lastIndex - value <= (canonical ? 8 : 4)) {
          const body = openingQuote.lastIndex;
          const width = body - value;
          const end = quotedEnd(text, body, width);
          if (!isPlaceholder(text, body, end)) {
            if (!replace) return "secret_assignment";
            mask(body, end, "secret_assignment");
          }
          cursor = Math.max(copied, end + width);
          continue;
        }
        const end = endOfWord(value);
        cursor = value;
        if (end === value || isPlaceholder(text, value, end)) continue;
        if (!replace) return "secret_assignment";
        mask(value, end, "secret_assignment");
        continue;
      }
    }

    // Also recognize a scheme joined to the end of a masked word.
    if ((start < copied || !/[A-Za-z0-9._~+/-]/.test(previous)) && matches(auth, text, start)) {
      const value = auth.lastIndex;
      const end = endOfWord(value);
      if (end - value >= 8 && (!canonical || (matches(encodedAuthMinimum, text, value) && encodedAuthMinimum.lastIndex <= end))) {
        cursor = value;
        if (isPlaceholder(text, value, end)) continue;
        if (!replace) return "authorization_header";
        mask(value, end, "authorization_header");
        continue;
      }
    }

    if (start < copied) continue;
    tokenAt.lastIndex = start;
    const token = tokenAt.exec(text);
    if (token) {
      const rule = token[1] ? "jwt" : "known_token";
      if (!replace) return rule;
      // An adjacent JWT's header merges into the previous signature.
      let end = tokenAt.lastIndex;
      if (token[1]) {
        while (matches(jwtContinuation, text, end)) end = jwtContinuation.lastIndex;
      }
      mask(start, end, rule);
      cursor = copied;
    }
  }
  if (!replace) return undefined;
  return parts.length ? parts.join("") + text.slice(copied) : text;
}

function redactText(text: string, replace: Replace): string {
  const result = scan(text, replace);
  // Joining distant fragments (e.g. across a multiline PEM) can create
  // new syntax. Fail closed for that string, never feed it back into a loop.
  const residual = result === text ? undefined : scan(result, undefined);
  return residual ? replace(residual) : result;
}

export const defaultRedactor = Object.freeze<Redactor>({
  id: "default-v1",
  redact(text) {
    const { rules, replace } = counts();
    return { text: redactText(text, replace), rules };
  },
});

export function checkRedactedText(text: string): void {
  if (scan(text, undefined)) throw new Error("Residual evidence secret.");
}

export function hasCanonicalJsonSecrets(text: string): boolean {
  // Only JSON string interiors are candidates. Never join adjacent leaves.
  for (const [encoded] of text.matchAll(/"(?:\\.|[^"\\])*"/g)) {
    if (scan(encoded.slice(1, -1), undefined, true)) return true;
  }
  return false;
}

// A source-lines array can carry one PEM across several strings. After
// closing a block, look for another header in the remainder of this leaf.
function pendingFooter(text: string, footer?: string): string | undefined {
  privateHeader.lastIndex = 0;
  for (;;) {
    if (!footer) {
      const header = privateHeader.exec(text);
      if (!header) return undefined;
      footer = "-----END " + header[1] + "-----";
    }
    const close = text.indexOf(footer, privateHeader.lastIndex);
    if (close < 0) return footer;
    privateHeader.lastIndex = close + footer.length;
    footer = undefined;
  }
}

/** Redact the value returned by JSON.parse and serialize without extra whitespace. */
export function redactJson(input: unknown, detectOnly = false): RedactionResult {
  const { rules, replace } = counts();
  const maxDepth = 128;

  function redactString(text: string): string {
    if (!text.isWellFormed()) throw new Error("Malformed decoded evidence string.");
    if (detectOnly) {
      checkRedactedText(text);
      return text;
    }
    return redactText(text, replace);
  }

  function visit(value: unknown, depth: number): unknown {
    if (depth > maxDepth) throw new Error("JSON evidence exceeds the redaction depth limit.");
    if (typeof value === "string") return redactString(value);
    if (Array.isArray(value)) {
      let footer: string | undefined;
      return value.map((child) => {
        if (typeof child !== "string" || detectOnly) return visit(child, depth + 1);
        const continuation = footer !== undefined;
        footer = pendingFooter(child, footer);
        if (!continuation) return visit(child, depth + 1);
        if (!child.isWellFormed()) throw new Error("Malformed decoded evidence string.");
        return replace("private_key_block");
      });
    }
    if (value === null || typeof value !== "object") return value;
    const output: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      const safeKey = redactString(key);
      if (Object.hasOwn(output, safeKey)) throw new Error("Redacted evidence keys collide.");
      const secret = secretKeyword.test(key.replace(placeholder, "")) || secretKeyword.test(safeKey.replace(placeholder, ""));
      if (secret && child !== secretPlaceholder) {
        if (detectOnly) throw new Error("Residual evidence secret.");
        output[safeKey] = replace("secret_assignment");
      } else {
        output[safeKey] = visit(child, depth + 1);
      }
    }
    return output;
  }

  return { text: JSON.stringify(visit(input, 0)), rules };
}
