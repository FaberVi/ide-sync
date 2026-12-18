import * as vscode from "vscode";
import { getSyncConfiguration } from "./ide-config.js";
import { getLogger } from "./diagnostics.js";

export const DEFAULT_EXCLUDE_JSON_KEYS = ["python.defaultInterpreterPath"];

/**
 * Machine-local keys stripped only for one specific sync key. Unlike the
 * user-configurable global list, these never leak into arbitrary JSON files:
 * a generic key name like "shell" is legitimate content elsewhere.
 */
const MACHINE_LOCAL_JSON_KEYS_BY_SYNC_KEY: Record<string, readonly string[]> = {
  "devin-agent/config.json": ["shell"],
  // Antigravity agent config: enabled-plugin map mirrors the local (unsynced)
  // plugins/ folder, and the remote-control hostname is per-machine. Policy
  // keys under userSettings (auto-execution etc.) are portable user intent.
  // Nested entries use "/" separators, e.g. "userSettings/remoteControlHostname";
  // plain entries stay top-level (a dotted key like python.* is one literal key).
  "dot-gemini/config.json": ["plugins", "userSettings/remoteControlHostname"],
};

export function readExcludeJsonKeys(): string[] {
  const raw = getSyncConfiguration().get("excludeJsonKeys");
  if (!Array.isArray(raw)) {
    return [...DEFAULT_EXCLUDE_JSON_KEYS];
  }
  return raw.filter((key): key is string => typeof key === "string" && key.length > 0);
}

/**
 * A key to strip: a plain string is one literal top-level key (never
 * split on "/"); a string array is an explicit nested path. Scoped
 * machine-local keys are always passed as segment arrays so a literal
 * slash-containing top-level key can never shadow the nested value.
 */
export type ExcludeJsonKeyPath = string | readonly string[];

export function excludeJsonKeysForSyncKey(syncKey: string): ExcludeJsonKeyPath[] {
  const base = readExcludeJsonKeys();
  const scoped = MACHINE_LOCAL_JSON_KEYS_BY_SYNC_KEY[syncKey];
  if (!scoped) {
    return base;
  }
  // Multi-segment scoped paths are always included: a user literal key with
  // the same slash-joined text must never shadow the nested machine-local
  // path. Single-segment scoped keys dedupe against literal user keys.
  const scopedPaths = scoped
    .filter((key) => key.includes("/") || !base.includes(key))
    .map((key) => key.split("/"));
  return [...base, ...scopedPaths];
}

export function stripExcludedJsonKeys(
  buf: Buffer,
  keys: readonly ExcludeJsonKeyPath[]
): Buffer {
  if (keys.length === 0) {
    return buf;
  }
  const text = buf.toString("utf8");
  const obj = parseJsonObject(text);
  if (!obj) {
    // JSONC (comments/trailing commas) fails strict JSON.parse: falling
    // back to verbatim would sync machine-local keys (e.g. Antigravity's
    // plugins map) to every other machine. Excise the properties
    // textually instead, preserving comments and formatting elsewhere.
    const stripped = stripJsoncKeys(text, keys);
    if (
      stripped === text &&
      scanJsoncObjectProps(text, skipJsoncWs(text, 0)) === undefined
    ) {
      warnUnscannableJsoncOnce();
    }
    return stripped === text ? buf : Buffer.from(stripped, "utf8");
  }
  let changed = false;
  const next: Record<string, unknown> = { ...obj };
  for (const key of keys) {
    const segments = Array.isArray(key) ? [...key] : [key];
    if (deleteKeyAtPath(next, segments)) {
      changed = true;
    }
  }
  if (!changed) {
    return buf;
  }
  return Buffer.from(stringifyJson(next, text), "utf8");
}

export function restoreExcludedJsonKeys(
  remoteBuf: Buffer,
  localBuf: Buffer,
  keys: readonly ExcludeJsonKeyPath[]
): Buffer {
  const stripped = stripExcludedJsonKeys(remoteBuf, keys);
  if (keys.length === 0 || localBuf.length === 0) {
    return stripped;
  }
  // JSONC-tolerant reads: strip may have used textual excision, so the
  // remote can still be JSONC (comments preserved). Returning the
  // UNstripped remote here would re-apply the clone's machine-local keys
  // over the local file — always fall back to the stripped buffer.
  const remoteObj = parseJsonObjectLoose(stripped.toString("utf8"));
  if (!remoteObj) {
    return stripped;
  }
  const localObj = parseJsonObjectLoose(localBuf.toString("utf8"));
  if (!localObj) {
    return stripped;
  }
  const strippedText = stripped.toString("utf8");
  const toCopy: Array<{ segments: string[]; value: unknown }> = [];
  for (const key of keys) {
    const segments = Array.isArray(key) ? [...key] : [key];
    const localValue = getValueAtPath(localObj, segments);
    if (localValue.found) {
      toCopy.push({ segments, value: localValue.value });
    }
  }
  if (toCopy.length === 0) {
    return stripped;
  }
  // JSONC remote (strict parse fails but tolerant succeeds): reinject
  // textually into the stripped text so comments survive the merge —
  // symmetric with the textual strip. Any insert failure falls back to
  // the strict re-serialize path below.
  if (!parseJsonObject(strippedText)) {
    let out = strippedText;
    let ok = true;
    for (const entry of toCopy) {
      const next = insertJsoncValue(out, entry.segments, entry.value);
      if (next === undefined) {
        ok = false;
        break;
      }
      out = next;
    }
    if (ok) {
      return Buffer.from(out, "utf8");
    }
  }
  for (const entry of toCopy) {
    setValueAtPath(remoteObj, entry.segments, entry.value);
  }
  return Buffer.from(stringifyJson(remoteObj, remoteBuf.toString("utf8")), "utf8");
}

/**
 * Insert one property into JSONC text at the given path, preserving
 * everything else verbatim. Returns undefined when the parent object
 * cannot be located/created textually (caller falls back).
 */
function insertJsoncValue(
  text: string,
  segments: readonly string[],
  value: unknown
): string | undefined {
  const leaf = segments[segments.length - 1];
  if (leaf === undefined) {
    return undefined;
  }
  let parentStart = skipJsoncWs(text, 0);
  if (segments.length > 1) {
    const parentSpan = findJsoncPropSpan(text, segments.slice(0, -1));
    if (!parentSpan) {
      return undefined;
    }
    const colon = skipJsoncWs(text, scanJsoncString(text, parentSpan.keyStart));
    if (text[colon] !== ":") {
      return undefined;
    }
    parentStart = skipJsoncWs(text, colon + 1);
  }
  if (text[parentStart] !== "{") {
    return undefined;
  }
  const props = scanJsoncObjectProps(text, parentStart);
  if (!props) {
    return undefined;
  }
  if (props.some((prop) => prop.key === leaf)) {
    // Already present (strip should have removed it): leave text alone.
    return text;
  }
  const parentEnd = scanJsoncValue(text, parentStart);
  const closeIdx = parentEnd - 1;
  if (text[closeIdx] !== "}") {
    return undefined;
  }
  const last = props[props.length - 1];
  const needsComma = last !== undefined && last.commaAfterEnd === undefined;
  const insertion = `${needsComma ? "," : ""}${JSON.stringify(leaf)}:${JSON.stringify(value)}`;
  return text.slice(0, closeIdx) + insertion + text.slice(closeIdx);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const FORBIDDEN_KEY_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Delete a (possibly nested) key path from a freshly parsed object. */
function deleteKeyAtPath(obj: Record<string, unknown>, segments: string[]): boolean {
  const [head, ...rest] = segments;
  if (head === undefined || !Object.prototype.hasOwnProperty.call(obj, head)) {
    return false;
  }
  // A forbidden segment as the FINAL literal key is safe to delete (it
  // can only remove the own property JSON.parse created); traversing
  // THROUGH one is refused.
  if (rest.length > 0 && FORBIDDEN_KEY_SEGMENTS.has(head)) {
    return false;
  }
  if (rest.length === 0) {
    delete obj[head];
    return true;
  }
  const child = obj[head];
  return isPlainRecord(child) ? deleteKeyAtPath(child, rest) : false;
}

function getValueAtPath(
  obj: Record<string, unknown>,
  segments: string[]
): { found: true; value: unknown } | { found: false } {
  let current: unknown = obj;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const isFinal = index === segments.length - 1;
    if (
      !isPlainRecord(current) ||
      (!isFinal && FORBIDDEN_KEY_SEGMENTS.has(segment)) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function setValueAtPath(
  obj: Record<string, unknown>,
  segments: string[],
  value: unknown
): void {
  const [head, ...rest] = segments;
  // Traversal segments stay forbidden; a forbidden FINAL literal is
  // written as an own data property (defineProperty for __proto__, so
  // the prototype setter is never invoked) — symmetric with delete/get.
  if (
    head === undefined ||
    segments.some((s, idx) => FORBIDDEN_KEY_SEGMENTS.has(s) && idx < segments.length - 1)
  ) {
    return;
  }
  if (rest.length === 0) {
    if (head === "__proto__") {
      Object.defineProperty(obj, head, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      obj[head] = value;
    }
    return;
  }
  const child = obj[head];
  if (child !== undefined && !isPlainRecord(child)) {
    // Never clobber an existing non-object parent (array, string, number,
    // null) with {}: silently dropping its value is worse than skipping
    // this machine-local restore. Only a MISSING parent is created.
    return;
  }
  if (child === undefined) {
    obj[head] = {};
  }
  setValueAtPath(obj[head] as Record<string, unknown>, rest, value);
}

/**
 * Minimal JSONC scanner used only to excise named properties textually.
 * Understands strings (with escapes), nested objects/arrays, // and
 * block comments, and trailing commas. It never rewrites anything else,
 * so comments and formatting outside the removed spans survive intact.
 * Returns the input unchanged when the text does not scan as an object.
 */
type JsoncPropSpan = {
  key: string;
  keyStart: number;
  valueEnd: number;
  /** Index of the comma before this property, when it is not the first. */
  commaBefore?: number;
  /** Index just past the comma after this property, when present. */
  commaAfterEnd?: number;
};

function skipJsoncWs(text: string, i: number): number {
  for (;;) {
    if (text[i] === "\uFEFF") {
      i += 1;
      continue;
    }
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) {
      i += 1;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) {
        return text.length;
      }
      i = end + 2;
      continue;
    }
    return i;
  }
}

function scanJsoncString(text: string, i: number): number {
  // text[i] === '"'; returns index just past the closing quote.
  i += 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function scanJsoncValue(text: string, i: number): number {
  i = skipJsoncWs(text, i);
  const ch = text[i];
  if (ch === '"') {
    return scanJsoncString(text, i);
  }
  if (ch === "{" || ch === "[") {
    const close = ch === "{" ? "}" : "]";
    i += 1;
    for (;;) {
      i = skipJsoncWs(text, i);
      if (i >= text.length) {
        return text.length;
      }
      if (text[i] === close) {
        return i + 1;
      }
      if (ch === "{") {
        if (text[i] !== '"') {
          return i;
        }
        i = scanJsoncString(text, i);
        i = skipJsoncWs(text, i);
        if (text[i] !== ":") {
          return i;
        }
        i += 1;
      }
      i = scanJsoncValue(text, i);
      i = skipJsoncWs(text, i);
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === close) {
        return i + 1;
      }
      if (i >= text.length) {
        return text.length;
      }
      return i;
    }
  }
  // Literal/number: runs until a structural delimiter.
  while (i < text.length && !",}] \t\n\r".includes(text[i]!)) {
    i += 1;
  }
  return i;
}

function scanJsoncObjectProps(text: string, start: number): JsoncPropSpan[] | undefined {
  let i = skipJsoncWs(text, start);
  if (text[i] !== "{") {
    return undefined;
  }
  i += 1;
  const props: JsoncPropSpan[] = [];
  let pendingCommaBefore: number | undefined;
  for (;;) {
    i = skipJsoncWs(text, i);
    if (i >= text.length) {
      return undefined;
    }
    if (text[i] === "}") {
      return props;
    }
    if (text[i] !== '"') {
      return undefined;
    }
    const keyStart = i;
    const keyEnd = scanJsoncString(text, i);
    let key: string;
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    } catch {
      return undefined;
    }
    i = skipJsoncWs(text, keyEnd);
    if (text[i] !== ":") {
      return undefined;
    }
    i += 1;
    const valueStart = skipJsoncWs(text, i);
    const valueEnd = scanJsoncValue(text, valueStart);
    const span: JsoncPropSpan = { key, keyStart, valueEnd };
    if (pendingCommaBefore !== undefined) {
      span.commaBefore = pendingCommaBefore;
      pendingCommaBefore = undefined;
    }
    props.push(span);
    i = skipJsoncWs(text, valueEnd);
    if (text[i] === ",") {
      span.commaAfterEnd = i + 1;
      pendingCommaBefore = i;
      i += 1;
      continue;
    }
    if (text[i] === "}") {
      return props;
    }
    return undefined;
  }
}

function findJsoncPropSpan(
  text: string,
  segments: readonly string[]
): JsoncPropSpan | undefined {
  let cursor = skipJsoncWs(text, 0);
  for (let depth = 0; depth < segments.length; depth += 1) {
    const props = scanJsoncObjectProps(text, cursor);
    if (!props) {
      return undefined;
    }
    const span = props.find((prop) => prop.key === segments[depth]);
    if (!span) {
      return undefined;
    }
    if (depth === segments.length - 1) {
      return span;
    }
    // Recurse into the value: it begins right after the property's colon,
    // which sits right after the scanned key string (an indexOf search
    // could land on a ':' inside the key literal itself).
    const colon = skipJsoncWs(text, scanJsoncString(text, span.keyStart));
    if (text[colon] !== ":" || colon >= span.valueEnd) {
      return undefined;
    }
    cursor = skipJsoncWs(text, colon + 1);
    if (text[cursor] !== "{") {
      return undefined;
    }
  }
  return undefined;
}

function stripJsoncKeys(text: string, keys: readonly ExcludeJsonKeyPath[]): string {
  let out = text;
  for (const key of keys) {
    const segments = Array.isArray(key) ? [...key] : [key];
    // Forbidden segments are refused only as TRAVERSAL segments: a
    // literal final "__proto__"/"constructor" key excises textually just
    // like the strict path deletes it.
    if (segments.some((s, idx) => FORBIDDEN_KEY_SEGMENTS.has(s) && idx < segments.length - 1)) {
      continue;
    }
    // Per-key snapshot: if THIS key's excisions break the scan, roll back
    // only this key (earlier keys stay stripped) instead of abandoning
    // the whole strip and re-publishing the untouched input.
    const snapshot = out;
    // One excision per rescan: positions shift after every removal.
    for (;;) {
      const span = findJsoncPropSpan(out, segments);
      if (!span) {
        break;
      }
      if (span.commaBefore !== undefined) {
        out = out.slice(0, span.commaBefore) + out.slice(span.valueEnd);
      } else if (span.commaAfterEnd !== undefined) {
        out = out.slice(0, span.keyStart) + out.slice(span.commaAfterEnd);
      } else {
        out = out.slice(0, span.keyStart) + out.slice(span.valueEnd);
      }
    }
    if (out !== snapshot && scanJsoncObjectProps(out, skipJsoncWs(out, 0)) === undefined) {
      out = snapshot;
    }
  }
  return out;
}

/**
 * Strict parse, then a JSONC-tolerant parse (comments and trailing
 * commas removed outside strings) for VALUE reads only: restore copies
 * values out of the tolerant parse into the strict output object, so a
 * comment-preserving textual merge is never needed.
 */
let warnedUnscannableJsonc = false;

/** One-time warning: an unscannable JSONC file syncs verbatim (keys not stripped). */
function warnUnscannableJsoncOnce(): void {
  if (warnedUnscannableJsonc) {
    return;
  }
  warnedUnscannableJsonc = true;
  try {
    getLogger().appendLine(
      `[${new Date().toISOString()}] A JSONC settings file could not be scanned, so its excluded keys were NOT stripped before sync. Check the file for malformed JSONC syntax.`
    );
  } catch {
    // Logging must never break key stripping.
  }
}

function parseJsonObjectLoose(text: string): Record<string, unknown> | undefined {
  const strict = parseJsonObject(text);
  if (strict) {
    return strict;
  }
  let cleaned = "";
  let i = 0;
  let depth = 0;
  let rootClosed = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\uFEFF") {
      i += 1;
      continue;
    }
    if (ch === '"') {
      const end = scanJsoncString(text, i);
      cleaned += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl === -1) {
        // Unterminated line comment to EOF: only acceptable trailing
        // after a complete root value; mid-document means truncated.
        if (rootClosed) {
          break;
        }
        return undefined;
      }
      i = nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) {
        if (rootClosed) {
          break;
        }
        return undefined;
      }
      cleaned += " ";
      i = end + 2;
      continue;
    }
    if (ch === ",") {
      const next = skipJsoncWs(text, i + 1);
      if (text[next] === "}" || text[next] === "]") {
        i += 1;
        continue;
      }
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        rootClosed = true;
      }
    }
    cleaned += ch;
    i += 1;
  }
  return parseJsonObject(cleaned);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function detectIndent(text: string): number | string {
  const match = text.match(/\n([ \t]+)"/);
  if (!match) {
    return 4;
  }
  const ws = match[1]!;
  if (/^\t+$/.test(ws)) {
    return ws;
  }
  if (/^ +$/.test(ws)) {
    return ws.length <= 10 ? ws.length : 10;
  }
  return 4;
}

function stringifyJson(obj: Record<string, unknown>, sourceText: string): string {
  const body = JSON.stringify(obj, null, detectIndent(sourceText));
  return sourceText.endsWith("\n") ? `${body}\n` : body;
}
