/**
 * Secret handling for shell tool arguments and output.
 */

import stripAnsi from "strip-ansi";
import { getDesktopAccessToken } from "@/auth/desktop-credentials";
import { settingsManager } from "@/settings-manager";
import { loadSecrets } from "@/utils/secrets-store";

/**
 * Pattern to match $SECRET_NAME references where SECRET_NAME is uppercase with
 * underscores, including braced shell forms.
 * Examples: $API_KEY, ${API_KEY}, ${API_KEY:-}, ${#API_KEY}, ${!API_KEY}
 *
 * Braced forms matter: `${NAME}` and the set -u safe `"${NAME:-}"` are
 * standard shell, and an agent that writes them would otherwise get an empty
 * value and conclude the secret is unset even though it exists.
 */
const SECRET_PATTERN = /\$(?:\{[#!]?)?([A-Z_][A-Z0-9_]*)/g;

/**
 * Scan a command string or command-argument array for `$SECRET_NAME`
 * references and build an env map of matching secrets from the store.
 * The shell will expand these vars natively, so secret values never get
 * injected into the command string itself.
 */
export function extractSecretEnvFromCommand(
  command: string | readonly string[],
  agentId?: string,
): Record<string, string> {
  const secrets = loadSecrets(agentId);
  const env: Record<string, string> = {};

  const scan = (text: string) => {
    for (const match of text.matchAll(SECRET_PATTERN)) {
      const name = match[1];
      if (name !== undefined && secrets[name] !== undefined) {
        env[name] = secrets[name];
      }
    }
  };

  if (typeof command === "string") {
    scan(command);
    return env;
  }

  for (const part of command) {
    if (typeof part === "string") {
      scan(part);
    }
  }

  return env;
}

/**
 * Values shorter than this are not redacted, whatever their source: the
 * inherited runtime environment, the persisted settings env, the Desktop
 * access token, or an agent's vault. Real credentials are long high-entropy
 * strings; short placeholder values (common in dev and test environments, e.g.
 * LETTA_API_KEY=test or VAULT_TOKEN=abc) would otherwise redact ordinary words
 * out of tool output.
 */
const MIN_SECRET_VALUE_LENGTH = 8;

/**
 * One redaction entry: the placeholder name written into output (`NAME=<REDACTED>`)
 * and the exact value that must never appear. Private to this module: callers
 * pass a name → value record (`captureSecretRedactions`/`scrubSecretsFromString`),
 * never a list of entries, so nothing outside needs this shape.
 */
interface SecretRedactionEntry {
  name: string;
  value: string;
}

/**
 * Runtime auth values exposed to every shell child through getShellEnv(),
 * whether or not the command text references them. A subprocess that fails —
 * for example an env-file parser that echoes its environment on a parse error —
 * can print these even when the agent never mentioned them, so output
 * scrubbing must always cover them.
 *
 * Sources mirror getShellEnv()'s LETTA_API_KEY resolution: the inherited
 * process env, the persisted settings env, and the Desktop access token
 * (including the base64 git-credential encoding getShellEnv() places in
 * GIT_CONFIG_VALUE_* variables).
 */
function collectAmbientSecretValues(): SecretRedactionEntry[] {
  const candidates: SecretRedactionEntry[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: string | undefined): void => {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.length < MIN_SECRET_VALUE_LENGTH) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ name, value: trimmed });
  };

  add("LETTA_API_KEY", process.env.LETTA_API_KEY);
  try {
    add("LETTA_API_KEY", settingsManager.getSettings().env?.LETTA_API_KEY);
  } catch {
    // Settings not initialized (startup/tests); other sources still apply.
  }

  let desktopAccessToken: string | undefined;
  try {
    desktopAccessToken = getDesktopAccessToken();
  } catch {
    // Desktop session exists but its token is unavailable; other sources apply.
  }
  add("LETTA_API_KEY", desktopAccessToken);
  if (desktopAccessToken) {
    const trimmed = desktopAccessToken.trim();
    if (trimmed.length >= MIN_SECRET_VALUE_LENGTH) {
      add("LETTA_API_KEY", Buffer.from(`letta:${trimmed}`).toString("base64"));
    }
  }

  return candidates;
}

/**
 * The agent's vault values (see `loadSecrets`) as redaction entries, so output
 * produced by a child process that prints its environment is scrubbed even
 * when the command never referenced the secret. This is a cache read: the
 * vault is hydrated by `initSecretsFromServer` at startup and by the
 * `secret_apply` / mod-secret paths afterwards, and nothing here writes to the
 * OS credential store or the storage file.
 *
 * A call with no resolvable agent (no explicit id, no agent context) returns an
 * empty list rather than falling back to some other agent's vault.
 *
 * Entries are ordered by name so the redaction set is deterministic; both the
 * replacement order (longer value first) and the output format are unchanged
 * from the ambient-only behaviour.
 */
export function collectVaultSecretValues(
  agentId?: string,
): SecretRedactionEntry[] {
  const vault = loadSecrets(agentId);
  const candidates: SecretRedactionEntry[] = [];
  const seen = new Set<string>();
  for (const name of Object.keys(vault).sort()) {
    const trimmed = vault[name]?.trim();
    if (!trimmed || trimmed.length < MIN_SECRET_VALUE_LENGTH) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    candidates.push({ name, value: trimmed });
  }
  return candidates;
}

interface SecretRedactionSources {
  /** Extra redaction sources, consulted after the ambient credentials and
   *  before the invocation's own secrets. */
  readonly pending?: readonly SecretRedactionEntry[];
}

/**
 * Merge the ambient runtime auth values and the agent's vault values into an
 * invocation's secret map.
 *
 * Precedence is invocation secrets, then vault entries, then ambient runtime
 * auth: dropping one of the first two never removes a value the caller or the
 * vault contributed. Names colliding with invocation secrets are suffixed so a
 * same-named agent secret can never shadow the runtime credential out of the
 * redaction set.
 */
function mergeAmbientSecrets(
  secrets: Readonly<Record<string, string>>,
  sources?: SecretRedactionSources,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const knownValues = new Set(Object.values(secrets));
  const candidates = [
    ...collectAmbientSecretValues(),
    ...(sources?.pending ?? []),
  ];
  for (const { name, value } of candidates) {
    // A launch-time snapshot may already contain this value. Keep its original
    // placeholder name instead of adding a second, suffixed copy.
    if (knownValues.has(value)) continue;
    knownValues.add(value);
    let finalName = name;
    let suffix = 1;
    while (finalName in secrets || finalName in merged) {
      suffix += 1;
      finalName = `${name} (${suffix})`;
    }
    merged[finalName] = value;
  }
  return { ...merged, ...secrets };
}

/**
 * The full redaction map for one invocation: invocation secrets, then the
 * agent's vault, then the ambient runtime credentials. The vault is read once
 * per merge from the secrets cache, so a scrubber built from this map never
 * re-reads storage per chunk.
 */
function mergeWithVault(
  secrets: Readonly<Record<string, string>>,
  agentId?: string,
): Record<string, string> {
  return mergeAmbientSecrets(secrets, {
    pending: collectVaultSecretValues(agentId),
  });
}

/**
 * Capture the ambient credentials and the agent's vault values visible when a
 * tool or child process starts. Keep this map with the invocation: ambient auth
 * may rotate before its output is returned, saved to a file, or sent in a
 * completion notification.
 *
 * `agentId` scopes the vault read; omitting it uses the current agent context,
 * which is what the TUI, headless and listener paths already have set. Tool
 * call sites should pass it explicitly once they have one (A-06b).
 */
export function captureSecretRedactions(
  secrets: Readonly<Record<string, string>> = {},
  agentId?: string,
): Record<string, string> {
  return mergeWithVault(secrets, agentId);
}

/**
 * The ambient runtime auth and vault values as a name → value record, for
 * redaction systems (e.g. mod tool output) that keep their own secret maps
 * instead of calling scrubSecretsFromString.
 */
export function getAmbientRedactionSecrets(
  agentId?: string,
): Record<string, string> {
  return mergeWithVault({}, agentId);
}

/** Escape a literal value so it can be one regex alternative. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scrubWithEntries(
  input: string,
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  // One pass, longest alternative first. Replacing value by value would let a
  // later (shorter) pass match inside a placeholder an earlier pass just
  // produced — whenever a value is a substring of `NAME=<REDACTED>`, e.g. a
  // value of "REDACTED" or a value equal to another entry's name. The output
  // then corrupts (`NAME=<OTHER=<REDACTED>>`) and stops being idempotent.
  // Replacing the longest alternative at each position is also what keeps a
  // value that prefixes another from leaving its suffix behind.
  const byValue = new Map<string, string>();
  for (const [name, value] of entries) {
    if (value.length > 0 && !byValue.has(value)) byValue.set(value, name);
  }
  if (byValue.size === 0) return input;
  const pattern = [...byValue.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return input.replace(new RegExp(pattern, "g"), (matched) => {
    const name = byValue.get(matched);
    return name === undefined ? matched : `${name}=<REDACTED>`;
  });
}

/**
 * Scrub the supplied secret values from a string, replacing them with an
 * explicit placeholder that makes it unambiguous to the LLM that the value is
 * hidden. Ambient runtime auth values (at minimum the effective LETTA_API_KEY)
 * and the agent's vault values are always scrubbed as well, even when the
 * caller passes no secrets. The replacement format is `NAME=<REDACTED>`.
 */
export function scrubSecretsFromString(
  input: string,
  secrets: Readonly<Record<string, string>>,
  agentId?: string,
): string {
  return scrubWithEntries(
    input,
    Object.entries(mergeWithVault(secrets, agentId)),
  );
}

/**
 * Scrub only the always-on values — ambient runtime auth and the agent's vault —
 * from a string. For text produced by hook or mod code, user-configured
 * commands whose children inherit the runtime environment, rather than by a
 * shell tool invocation.
 */
export function scrubAmbientSecrets(text: string, agentId?: string): string {
  return scrubSecretsFromString(text, {}, agentId);
}

/**
 * Is this content part a text carrier? `TextContent.type` is optional on the
 * wire (`type?: 'text'`), so a part that carries a string `text` and no
 * discriminant is still a text part: keying only on `type === "text"` would
 * fail open on a shape the client contract permits. A part with any other
 * discriminant keeps its `type` and is left alone even if it happens to have a
 * `text` property.
 */
function isMessageTextPart(part: unknown): part is { text: string } {
  if (!part || typeof part !== "object") return false;
  if (!("text" in part) || typeof part.text !== "string") return false;
  const type = "type" in part ? part.type : undefined;
  return type === undefined || type === "text";
}

/**
 * Scrub one outgoing message's content, leaving non-text parts untouched. A
 * user turn can carry a value the model must never see — pasted output, an
 * env file dump, a secret the user typed by accident — so the send seam
 * scrubs text the same way tool output is scrubbed. Non-text parts (images,
 * file references) are returned as the same object, not a copy: they were
 * never candidate carriers and must not be rewritten.
 *
 * Content that is neither a string nor an array is returned untouched rather
 * than crash the send: this seam must never fail a request it cannot improve.
 */
export function scrubMessageContentParts<
  T extends string | ReadonlyArray<unknown>,
>(content: T, agentId?: string): T {
  if (typeof content === "string") {
    return scrubAmbientSecrets(content, agentId) as T;
  }
  if (!Array.isArray(content)) return content;
  let changed = false;
  const scrubbed = (content as ReadonlyArray<unknown>).map((part) => {
    if (!isMessageTextPart(part)) return part;
    const original = part.text;
    const text = scrubAmbientSecrets(original, agentId);
    if (text === original) return part;
    changed = true;
    return { ...part, text };
  });
  // Keep the caller's array when nothing was redacted: the send seam compares
  // references to decide whether the message needs rebuilding at all.
  return (changed ? scrubbed : content) as T;
}

export interface SecretStreamScrubber {
  /** Scrub one chunk; may return "" while holding back a potential partial match. */
  push(chunk: string): string;
  /** Scrub and return any held-back remainder at end of stream. */
  flush(): string;
}

/**
 * Length of the longest suffix of `text` that is a prefix (proper or complete)
 * of any secret value. Such a suffix could be part of a secret occurrence that
 * ends at or beyond the buffer boundary, so it must be held back rather than
 * emitted partially scrubbed.
 */
function secretPrefixSuffixLength(
  text: string,
  values: readonly string[],
  maxLength: number,
): number {
  const upper = Math.min(text.length, maxLength);
  for (let length = upper; length > 0; length--) {
    const suffix = text.slice(text.length - length);
    for (const value of values) {
      if (value.startsWith(suffix)) {
        return length;
      }
    }
  }
  return 0;
}

/**
 * Stream-safe secret scrubber. Plain per-chunk replacement misses a credential
 * split across two stream chunks; this scrubber holds back any trailing bytes
 * that could be the beginning of a secret and emits them once later chunks
 * (or flush()) prove whether the match completes.
 *
 * The redaction map (invocation secrets + vault + ambient) is built once here,
 * not per chunk, so a long-running stream does not re-read the vault.
 */
export function createSecretStreamScrubber(
  secrets: Readonly<Record<string, string>> = {},
  agentId?: string,
): SecretStreamScrubber {
  const entries = Object.entries(mergeWithVault(secrets, agentId)).filter(
    ([, value]) => value.length > 0,
  );
  const values = entries.map(([, value]) => value);
  const maxLength = values.reduce(
    (max, value) => Math.max(max, value.length),
    0,
  );
  let tail = "";

  if (maxLength === 0) {
    return {
      push(chunk: string): string {
        return chunk;
      },
      flush(): string {
        return "";
      },
    };
  }

  return {
    push(chunk: string): string {
      const buffer = tail + chunk;
      const holdback = secretPrefixSuffixLength(buffer, values, maxLength);
      tail = holdback > 0 ? buffer.slice(buffer.length - holdback) : "";
      const emittable =
        holdback > 0 ? buffer.slice(0, buffer.length - holdback) : buffer;
      return scrubWithEntries(emittable, entries);
    },
    flush(): string {
      const rest = tail;
      tail = "";
      return scrubWithEntries(rest, entries);
    },
  };
}

export interface ScrubbedOutputStreamer {
  onOutput: (chunk: string, stream: "stdout" | "stderr") => void;
  flush: () => void;
}

/**
 * Wrap a streaming output callback with chunk-boundary-safe secret scrubbing.
 * flush() emits any held-back tail once the producer has finished.
 */
export function createScrubbedOutputStreamer(
  secrets: Readonly<Record<string, string>>,
  emit: (chunk: string, stream: "stdout" | "stderr") => void,
  transformChunk?: (chunk: string) => string,
  agentId?: string,
): ScrubbedOutputStreamer {
  const scrubbers = {
    stdout: createSecretStreamScrubber(secrets, agentId),
    stderr: createSecretStreamScrubber(secrets, agentId),
  };
  return {
    onOutput(chunk, stream) {
      const scrubbed = scrubbers[stream].push(
        transformChunk ? transformChunk(chunk) : chunk,
      );
      if (scrubbed) emit(scrubbed, stream);
    },
    flush() {
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = scrubbers[stream].flush();
        if (rest) emit(rest, stream);
      }
    },
  };
}

function sanitizeText(
  text: string,
  secrets: Readonly<Record<string, string>>,
  stripAnsiEscapes: boolean,
  agentId?: string,
): string {
  const scrubbed = scrubSecretsFromString(text, secrets, agentId);
  return stripAnsiEscapes ? stripAnsi(scrubbed) : scrubbed;
}

/**
 * Scrub secret values from a tool's model-facing return content. Always covers
 * the ambient runtime auth values, even when `secrets` is empty.
 */
export function sanitizeToolReturnContent<
  T extends string | Array<{ type?: string; text?: unknown }>,
>(
  content: T,
  secrets: Readonly<Record<string, string>>,
  stripAnsiEscapes: boolean,
  agentId?: string,
): T {
  if (typeof content === "string") {
    return sanitizeText(content, secrets, stripAnsiEscapes, agentId) as T;
  }
  return content.map((block) =>
    block.type === "text" && typeof block.text === "string"
      ? {
          ...block,
          text: sanitizeText(block.text, secrets, stripAnsiEscapes, agentId),
        }
      : block,
  ) as T;
}

/** Scrub secret values from captured stdout/stderr lines, in place. */
export function sanitizeOutputLines(
  lines: string[],
  secrets: Readonly<Record<string, string>>,
  stripAnsiEscapes: boolean,
  agentId?: string,
): void {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined) {
      lines[i] = sanitizeText(line, secrets, stripAnsiEscapes, agentId);
    }
  }
}
