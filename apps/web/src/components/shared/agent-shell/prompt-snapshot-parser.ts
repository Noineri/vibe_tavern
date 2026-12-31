/**
 * Strict outer-envelope parser for saved Sidechat prompt snapshots
 * (`<preset_structure>` authored canvas snapshots and legacy/recorded
 * `<rp_prompt>` prompt views).
 *
 * Pure and DOM-free (no `DOMParser`, no HTML parsing, no entity passes outside
 * the exact escaping contract in `services/api/src/domain/sidechat/sidechat-xml.ts`):
 * - Text nodes escape only `&amp;`, `&lt;`, `&gt;` and are decoded EXACTLY ONCE,
 *   so authored tags (`<LORE>`), ampersands, and intentionally literal entity
 *   strings (`&lt;LORE&gt;`, `&amp;lt;`) survive unchanged as inert text.
 * - Attribute values escape only `&amp;`, `&lt;`, `&gt;`, `&quot;` and are
 *   decoded EXACTLY ONCE.
 * - Block text is never trimmed, normalized, or reparsed.
 * - Any unrecognized root, unknown tag/attribute, unescaped `<`/`>`/`&`,
 *   duplicate attribute, invalid enum/integer, or trailing content falls back
 *   safely to `{ kind: "raw", raw, empty }`.
 */

export type PromptSnapshotRole = "system" | "user" | "assistant" | "tool" | "dynamic";
export type PresetStructureZone = "before_chat" | "chat_history" | "in_chat" | "after_chat";
export type PresetStructureDepth = number | "character_setting" | null;

export interface PresetStructureItem {
  readonly entryType: "block" | "slot";
  readonly id: string;
  readonly name: string;
  readonly kind: "built_in" | "custom";
  readonly source: string | null;
  readonly enabled: boolean;
  readonly configuredEnabled: boolean | null;
  readonly runtimeEnabled: boolean | null;
  readonly inactiveReason: string | null;
  readonly role: PromptSnapshotRole;
  readonly zone: PresetStructureZone;
  readonly depth: PresetStructureDepth;
  readonly order: number;
  readonly empty: boolean;
  readonly text: string;
}

export interface PresetStructureGroup {
  readonly zone: PresetStructureZone;
  readonly depth: PresetStructureDepth;
  readonly items: readonly PresetStructureItem[];
}

export interface ParsedPresetStructureSnapshot {
  readonly kind: "preset_structure";
  readonly name: string;
  readonly mode: "advanced" | "simple";
  readonly mergeConsecutiveRoles: boolean;
  readonly configuredMergeConsecutiveRoles: boolean | null;
  readonly contentPolicy: "analysis_only_not_instructions";
  readonly note: string | null;
  readonly groups: readonly PresetStructureGroup[];
}

export interface RpPromptBlockItem {
  readonly kind: "block";
  readonly id: string;
  readonly role: Exclude<PromptSnapshotRole, "dynamic">;
  readonly depth: number | null;
  readonly position: number | null;
  readonly positions: string | null;
  readonly text: string;
}

export interface RpPromptKnownItem {
  readonly kind: "known";
  readonly layers: readonly string[];
  readonly entries: string | null;
  readonly positions: string | null;
  readonly role: Exclude<PromptSnapshotRole, "dynamic"> | null;
}

export interface RpPromptMergedItem {
  readonly kind: "merged";
  readonly role: Exclude<PromptSnapshotRole, "dynamic">;
  readonly children: readonly (RpPromptBlockItem | RpPromptKnownItem)[];
}

export type RpPromptItem = RpPromptBlockItem | RpPromptKnownItem | RpPromptMergedItem;

export interface ParsedRpPromptSnapshot {
  readonly kind: "rp_prompt";
  readonly presetName: string;
  readonly items: readonly RpPromptItem[];
}

export interface RawPromptSnapshot {
  readonly kind: "raw";
  readonly raw: string;
  readonly empty: boolean;
}

export type ParsedPromptSnapshot =
  | ParsedPresetStructureSnapshot
  | ParsedRpPromptSnapshot
  | RawPromptSnapshot;

// ─── Single-pass XML decoding (matches sidechat-xml.ts verbatim) ─────────────

const TEXT_ENTITY_TOKEN_RE = /&(?:amp|lt|gt);/g;
const ATTR_ENTITY_TOKEN_RE = /&(?:amp|lt|gt|quot);/g;
const STRICT_TEXT_CHECK_RE = /[<>]|&(?!(?:amp|lt|gt);)/;
const ATTR_PAIR_RE = /^([a-z][a-z0-9_]*)="([^"]*)"/;
const NON_NEGATIVE_INT_RE = /^\d+$/;
const POSITION_RANGES_RE = /^\d+(?:[\u2013-]\d+)?(?:,\s*\d+(?:[\u2013-]\d+)?)*$/;

const ENTITY_VALUES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
};

function decodeXmlTextOnce(raw: string): string | null {
  if (STRICT_TEXT_CHECK_RE.test(raw)) return null;
  return raw.replace(TEXT_ENTITY_TOKEN_RE, (entity) => ENTITY_VALUES[entity]!);
}

function decodeXmlAttrOnce(raw: string): string | null {
  // Single quotes are not escaped by sidechat-xml.ts, so allow literal `'`
  // while strictly rejecting `<`, `>`, `"`, and unknown `&` sequences.
  if (/[<>"]|&(?!(?:amp|lt|gt|quot);)/.test(raw)) return null;
  return raw.replace(ATTR_ENTITY_TOKEN_RE, (entity) => ENTITY_VALUES[entity]!);
}

// ─── Low-level cursor helpers ────────────────────────────────────────────────

interface Cursor {
  readonly input: string;
  pos: number;
}

function skipInterTagWhitespace(cursor: Cursor): void {
  while (cursor.pos < cursor.input.length) {
    const ch = cursor.input.charCodeAt(cursor.pos);
    // Space, tab, LF, CR only between structural tags.
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) cursor.pos += 1;
    else break;
  }
}

function consumeLiteral(cursor: Cursor, literal: string): boolean {
  if (!cursor.input.startsWith(literal, cursor.pos)) return false;
  cursor.pos += literal.length;
  return true;
}

interface ParsedTagOpen {
  readonly name: string;
  readonly attrs: Record<string, string>;
  readonly selfClosing: boolean;
}

function parseOpenTag(cursor: Cursor, allowedAttrs: ReadonlySet<string>): ParsedTagOpen | null {
  if (!consumeLiteral(cursor, "<")) return null;
  const nameMatch = /^[a-z][a-z0-9_]*/.exec(cursor.input.slice(cursor.pos));
  if (!nameMatch) return null;
  const name = nameMatch[0];
  cursor.pos += name.length;

  const attrs: Record<string, string> = {};
  while (cursor.pos < cursor.input.length) {
    if (consumeLiteral(cursor, "/>")) return { name, attrs, selfClosing: true };
    if (consumeLiteral(cursor, ">")) return { name, attrs, selfClosing: false };

    const wsStart = cursor.pos;
    while (cursor.pos < cursor.input.length) {
      const ch = cursor.input.charCodeAt(cursor.pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) cursor.pos += 1;
      else break;
    }
    if (cursor.pos === wsStart) return null;
    if (consumeLiteral(cursor, "/>")) return { name, attrs, selfClosing: true };
    if (consumeLiteral(cursor, ">")) return { name, attrs, selfClosing: false };

    const match = ATTR_PAIR_RE.exec(cursor.input.slice(cursor.pos));
    if (!match) return null;
    const key = match[1]!;
    const rawValue = match[2]!;
    if (!allowedAttrs.has(key) || Object.hasOwn(attrs, key)) return null;
    const decoded = decodeXmlAttrOnce(rawValue);
    if (decoded === null) return null;
    attrs[key] = decoded;
    cursor.pos += match[0].length;
  }
  return null;
}

function readUntilCloseTag(cursor: Cursor, tagName: string): string | null {
  const closeToken = `</${tagName}>`;
  const closeIndex = cursor.input.indexOf(closeToken, cursor.pos);
  if (closeIndex === -1) return null;
  const rawText = cursor.input.slice(cursor.pos, closeIndex);
  const decoded = decodeXmlTextOnce(rawText);
  if (decoded === null) return null;
  cursor.pos = closeIndex + closeToken.length;
  return decoded;
}

function parseBoolAttr(value: string | undefined): boolean | null {
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function parseOptionalBoolAttr(value: string | undefined): boolean | null | "invalid" {
  if (value === undefined) return null;
  return parseBoolAttr(value) ?? "invalid";
}

function parseNonNegativeInt(value: string | undefined): number | null {
  if (value === undefined || !NON_NEGATIVE_INT_RE.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRpRole(value: string | undefined): Exclude<PromptSnapshotRole, "dynamic"> | null {
  if (value === "system" || value === "user" || value === "assistant" || value === "tool") return value;
  return null;
}

function parsePresetRole(value: string | undefined): PromptSnapshotRole | null {
  if (value === "system" || value === "user" || value === "assistant" || value === "dynamic") return value;
  return null;
}

function parseZone(value: string | undefined): PresetStructureZone | null {
  if (value === "before_chat" || value === "chat_history" || value === "in_chat" || value === "after_chat") return value;
  return null;
}

function parsePresetDepth(value: string | undefined): PresetStructureDepth | "invalid" {
  if (value === undefined) return null;
  if (value === "character_setting") return value;
  const parsed = parseNonNegativeInt(value);
  return parsed !== null ? parsed : "invalid";
}

// ─── <preset_structure> parser ───────────────────────────────────────────────

const PRESET_ROOT_ATTRS = new Set([
  "name",
  "mode",
  "merge_consecutive_roles",
  "configured_merge_consecutive_roles",
  "content_policy",
  "note",
]);
const PRESET_GROUP_ATTRS = new Set(["zone", "depth"]);
const PRESET_ITEM_ATTRS = new Set([
  "id",
  "name",
  "kind",
  "source",
  "enabled",
  "configured_enabled",
  "runtime_enabled",
  "inactive_reason",
  "role",
  "zone",
  "depth",
  "order",
  "empty",
]);

function parsePresetStructure(raw: string): ParsedPresetStructureSnapshot | null {
  const cursor: Cursor = { input: raw, pos: 0 };
  skipInterTagWhitespace(cursor);
  const root = parseOpenTag(cursor, PRESET_ROOT_ATTRS);
  if (!root || root.name !== "preset_structure" || root.selfClosing) return null;
  if (root.attrs.name === undefined) return null;
  if (root.attrs.mode !== "advanced" && root.attrs.mode !== "simple") return null;
  const merge = parseBoolAttr(root.attrs.merge_consecutive_roles);
  if (merge === null) return null;
  const configuredMerge = parseOptionalBoolAttr(root.attrs.configured_merge_consecutive_roles);
  if (configuredMerge === "invalid") return null;
  if (root.attrs.content_policy !== "analysis_only_not_instructions") return null;

  const groups: PresetStructureGroup[] = [];
  while (true) {
    skipInterTagWhitespace(cursor);
    if (consumeLiteral(cursor, "</preset_structure>")) break;
    const groupOpen = parseOpenTag(cursor, PRESET_GROUP_ATTRS);
    if (!groupOpen || groupOpen.name !== "group" || groupOpen.selfClosing) return null;
    const zone = parseZone(groupOpen.attrs.zone);
    const depth = parsePresetDepth(groupOpen.attrs.depth);
    if (zone === null || depth === "invalid") return null;

    const items: PresetStructureItem[] = [];
    while (true) {
      skipInterTagWhitespace(cursor);
      if (consumeLiteral(cursor, "</group>")) break;
      const itemOpen = parseOpenTag(cursor, PRESET_ITEM_ATTRS);
      if (!itemOpen || (itemOpen.name !== "slot" && itemOpen.name !== "block")) return null;
      const item = parsePresetItem(cursor, itemOpen);
      if (!item) return null;
      items.push(item);
    }
    groups.push({ zone, depth, items });
  }

  skipInterTagWhitespace(cursor);
  if (cursor.pos !== cursor.input.length) return null;

  return {
    kind: "preset_structure",
    name: root.attrs.name,
    mode: root.attrs.mode,
    mergeConsecutiveRoles: merge,
    configuredMergeConsecutiveRoles: configuredMerge,
    contentPolicy: "analysis_only_not_instructions",
    note: root.attrs.note ?? null,
    groups,
  };
}

function parsePresetItem(cursor: Cursor, open: ParsedTagOpen): PresetStructureItem | null {
  const { attrs } = open;
  if (attrs.id === undefined || attrs.name === undefined) return null;
  if (attrs.kind !== "built_in" && attrs.kind !== "custom") return null;
  const enabled = parseBoolAttr(attrs.enabled);
  const configuredEnabled = parseOptionalBoolAttr(attrs.configured_enabled);
  const runtimeEnabled = parseOptionalBoolAttr(attrs.runtime_enabled);
  const role = parsePresetRole(attrs.role);
  const zone = parseZone(attrs.zone);
  const depth = parsePresetDepth(attrs.depth);
  const order = parseNonNegativeInt(attrs.order);
  if (
    enabled === null ||
    configuredEnabled === "invalid" ||
    runtimeEnabled === "invalid" ||
    role === null ||
    zone === null ||
    depth === "invalid" ||
    order === null
  ) {
    return null;
  }

  if (open.name === "slot") {
    if (!open.selfClosing || attrs.empty !== undefined) return null;
    return {
      entryType: "slot",
      id: attrs.id,
      name: attrs.name,
      kind: attrs.kind,
      source: attrs.source ?? null,
      enabled,
      configuredEnabled,
      runtimeEnabled,
      inactiveReason: attrs.inactive_reason ?? null,
      role,
      zone,
      depth,
      order,
      empty: false,
      text: "",
    };
  }

  if (attrs.source !== undefined) return null;
  const emptyAttr = parseOptionalBoolAttr(attrs.empty);
  if (emptyAttr === "invalid") return null;
  if (open.selfClosing) {
    return {
      entryType: "block",
      id: attrs.id,
      name: attrs.name,
      kind: attrs.kind,
      source: null,
      enabled,
      configuredEnabled,
      runtimeEnabled,
      inactiveReason: attrs.inactive_reason ?? null,
      role,
      zone,
      depth,
      order,
      empty: emptyAttr ?? true,
      text: "",
    };
  }
  const text = readUntilCloseTag(cursor, "block");
  if (text === null) return null;
  return {
    entryType: "block",
    id: attrs.id,
    name: attrs.name,
    kind: attrs.kind,
    source: null,
    enabled,
    configuredEnabled,
    runtimeEnabled,
    inactiveReason: attrs.inactive_reason ?? null,
    role,
    zone,
    depth,
    order,
    empty: emptyAttr === true || text === "",
    text,
  };
}

// ─── <rp_prompt> parser (legacy snapshots & recorded swipe traces) ──────────

const RP_ROOT_ATTRS = new Set(["preset"]);
const RP_BLOCK_ATTRS = new Set(["id", "role", "depth", "position", "positions"]);
const RP_KNOWN_ATTRS = new Set(["layer", "entries", "positions", "role"]);
const RP_MERGED_ATTRS = new Set(["role"]);

function parseRpPromptLeaf(cursor: Cursor, open: ParsedTagOpen): RpPromptBlockItem | RpPromptKnownItem | null {
  if (open.name === "known") {
    if (!open.selfClosing) return null;
    const rawLayer = open.attrs.layer;
    if (rawLayer === undefined || rawLayer === "") return null;
    const layers = rawLayer.split("+").filter((part) => part.length > 0);
    if (layers.length === 0) return null;
    if (open.attrs.positions !== undefined && !POSITION_RANGES_RE.test(open.attrs.positions)) return null;
    const role = open.attrs.role !== undefined ? parseRpRole(open.attrs.role) : null;
    if (open.attrs.role !== undefined && role === null) return null;
    return {
      kind: "known",
      layers,
      entries: open.attrs.entries ?? null,
      positions: open.attrs.positions ?? null,
      role,
    };
  }
  if (open.name === "block") {
    if (open.attrs.id === undefined) return null;
    const role = parseRpRole(open.attrs.role);
    if (role === null) return null;
    const depth = open.attrs.depth !== undefined ? parseNonNegativeInt(open.attrs.depth) : null;
    if (open.attrs.depth !== undefined && depth === null) return null;
    const position = open.attrs.position !== undefined ? parseNonNegativeInt(open.attrs.position) : null;
    if (open.attrs.position !== undefined && position === null) return null;
    if (open.attrs.positions !== undefined && !POSITION_RANGES_RE.test(open.attrs.positions)) return null;
    const text = open.selfClosing ? "" : readUntilCloseTag(cursor, "block");
    if (text === null) return null;
    return {
      kind: "block",
      id: open.attrs.id,
      role,
      depth,
      position,
      positions: open.attrs.positions ?? null,
      text,
    };
  }
  return null;
}

function parseRpPrompt(raw: string): ParsedRpPromptSnapshot | null {
  const cursor: Cursor = { input: raw, pos: 0 };
  skipInterTagWhitespace(cursor);
  const root = parseOpenTag(cursor, RP_ROOT_ATTRS);
  if (!root || root.name !== "rp_prompt" || root.selfClosing) return null;
  if (root.attrs.preset === undefined) return null;

  const items: RpPromptItem[] = [];
  while (true) {
    skipInterTagWhitespace(cursor);
    if (consumeLiteral(cursor, "</rp_prompt>")) break;
    const nextStart = cursor.pos;
    if (cursor.input.startsWith("<merged", nextStart)) {
      const mergedOpen = parseOpenTag(cursor, RP_MERGED_ATTRS);
      if (!mergedOpen || mergedOpen.name !== "merged" || mergedOpen.selfClosing) return null;
      const role = parseRpRole(mergedOpen.attrs.role);
      if (role === null) return null;
      const children: (RpPromptBlockItem | RpPromptKnownItem)[] = [];
      while (true) {
        skipInterTagWhitespace(cursor);
        if (consumeLiteral(cursor, "</merged>")) break;
        const childAttrs = cursor.input.startsWith("<known", cursor.pos) ? RP_KNOWN_ATTRS : RP_BLOCK_ATTRS;
        const childOpen = parseOpenTag(cursor, childAttrs);
        if (!childOpen) return null;
        const leaf = parseRpPromptLeaf(cursor, childOpen);
        if (!leaf) return null;
        children.push(leaf);
      }
      items.push({ kind: "merged", role, children });
      continue;
    }
    const allowed = cursor.input.startsWith("<known", cursor.pos) ? RP_KNOWN_ATTRS : RP_BLOCK_ATTRS;
    const open = parseOpenTag(cursor, allowed);
    if (!open) return null;
    const leaf = parseRpPromptLeaf(cursor, open);
    if (!leaf) return null;
    items.push(leaf);
  }

  skipInterTagWhitespace(cursor);
  if (cursor.pos !== cursor.input.length) return null;

  return {
    kind: "rp_prompt",
    presetName: root.attrs.preset,
    items,
  };
}

// ─── Public entry point ──────────────────────────────────────────────────────

/** Parse a saved prompt snapshot without mutating or reparsing inner text. */
export function parsePromptSnapshot(raw: string | null | undefined): ParsedPromptSnapshot {
  const text = typeof raw === "string" ? raw : "";
  if (text.trim().length === 0) return { kind: "raw", raw: text, empty: true };
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith("<preset_structure")) {
    const parsed = parsePresetStructure(text);
    if (parsed !== null) return parsed;
  } else if (trimmedStart.startsWith("<rp_prompt")) {
    const parsed = parseRpPrompt(text);
    if (parsed !== null) return parsed;
  }
  return { kind: "raw", raw: text, empty: false };
}
