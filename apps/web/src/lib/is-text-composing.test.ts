import { afterAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { API, ScriptKind } from "typescript/async";
import type { Node, SourceFile } from "typescript/ast";
import { SyntaxKind } from "typescript/ast";
import * as tsIs from "typescript/ast/is";

import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const { isTextComposing } = await import("./is-text-composing.js");

/** ZH-22: the shared IME rule, in one place. The four text primitives that
 *  forward a caller's `onKeyDown` gate every keydown on this predicate; their
 *  tests prove the delivery through React's synthetic events, this file pins
 *  the predicate's own truth table on real `KeyboardEvent`s. ZH-24 adds the
 *  sweep at the bottom: the whole tree stays honest about composing keys. */
describe("isTextComposing", () => {
  it("is true for both composition signals — the isComposing flag and the keyCode 229 placeholder", () => {
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: true }) })).toBe(true);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", keyCode: 229 }) })).toBe(true);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 }) })).toBe(true);
  });

  it("is false for the same key once the composition has ended", () => {
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: false, keyCode: 13 }) })).toBe(false);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "a" }) })).toBe(false);
  });
});

// ─── The ZH-24 sweep ─────────────────────────────────────────────────────────
//
// Every non-test .tsx under apps/web/src is parsed with the TypeScript
// compiler's own parser (typescript/async — the repo's devDependency; the
// ASYNC client speaks JSON-RPC over ordinary stdio pipes and runs under
// `bun test` on every platform, where the sync client reads libuv handles
// off the spawned compiler's streams that Bun on Linux does not provide;
// the AST is walked, never matched with a regex over source text), and
// every JSX
// element whose `onKeyDown` handler compares a key with "Enter" or "Tab"
// must either reference `isTextComposing` or be a non-text element named in
// the NON_TEXT_ALLOWLIST below, each entry with its reason.
//
// Three classes of element:
//  • a raw `<input>`/`<textarea>` — a text element: its own Enter/Tab key
//    action ALWAYS carries the guard; a text element is never allowlisted.
//  • any other intrinsic element (div, span, …) — judged only against the
//    allowlist: Enter/Space row or checkbox activation is not text entry,
//    and an entry must name the element and say why it is safe.
//  • a component tag (TextInput, AutoTextarea, InlineRenameInput,
//    SearchInput, ChipInput, NumberInput, …) — NOT judged at the call site:
//    the guard lives inside the primitive, whose own raw element this sweep
//    does judge, and a primitive runs no caller keydown while a composition
//    is in progress (ZH-22).
//
// Syntactic reach: a handler is analysed where it is attached — an inline
// arrow/function, a same-file `function`/`const` the attribute names (every
// same-named declaration is analysed — the sweep prefers a false positive
// that a human reviews over a silent miss), or an object-literal
// `onKeyDown:` property of a props object the file spreads onto elements.
// A handler that reaches an element through a runtime value (a prop spread
// into `{...rest}`) is beyond a syntactic sweep; every handler that IS
// visible stays honest instead.

/** A keydown site the sweep found acting on Enter/Tab without the guard.
 *  `tags` is the element's tag (the union of the spread targets for a props
 *  object), `file`/`line` locate the `onKeyDown` itself. */
type KeydownSite = { file: string; line: number; tags: string[] };

/** Paths are relative to apps/web/src (the walked root). */
const NON_TEXT_ALLOWLIST: readonly { file: string; tags: readonly string[]; reason: string }[] = [
  {
    file: "components/layout/sections/SidebarFooter.tsx",
    tags: ["div"],
    reason: "Footer launcher row (role=button): Enter and Space activate the focused row itself — the element contains no text field.",
  },
  {
    file: "components/shared/Checkbox.tsx",
    tags: ["div", "span"],
    reason: "Checkbox (role=checkbox; the onKeyDown lives in the sharedProps object spread onto the span and div variants): Enter and Space toggle the focused control, not text.",
  },
  {
    file: "components/coauthor/CoauthorSidebarFlyout.tsx",
    tags: ["div"],
    reason: "Flyout chat row (role=button): Enter/Space switch to the chat — the row contains no text field; the search field is a sibling behind SearchInput's own guard.",
  },
  {
    file: "components/layout/sections/SidebarFlyout.tsx",
    tags: ["div"],
    reason: "Flyout chat row (role=button): Enter/Space switch to the chat — the row contains no text field; the branch-rename input lives in a sibling subtree (InlineRenameInput, guarded).",
  },
  {
    file: "components/layout/sections/BuildCharacterSwitcher.tsx",
    tags: ["div"],
    reason: "Character tab row (role=button): Enter/Space pick the tab — the row contains no text field; the search row is a guarded SearchInput sibling.",
  },
  {
    file: "components/chat/scroll-rail.tsx",
    tags: ["div"],
    reason: "Chat scroll rail (role=scrollbar): Enter jumps to the focused rail position — the rail is not a text element.",
  },
  {
    file: "components/shared/pane-width-handle.tsx",
    tags: ["div"],
    reason: "Pane width handle (role=separator): Enter resets the pane's width and the arrows resize it — the handle is not a text element.",
  },
];

function isTextTag(tag: string): boolean {
  return tag === "input" || tag === "textarea";
}

/** JSX intrinsic tags are lower-case; components are upper-case or member
 *  expressions (BaseSlider.Thumb). */
function isIntrinsicTag(tag: string): boolean {
  return /^[a-z]/.test(tag);
}

/** `e.key`, `event.key`, `e.nativeEvent.key` — any property access whose
 *  property is named `key`. */
function isKeyAccess(node: Node): boolean {
  return tsIs.isPropertyAccessExpression(node) && node.name.text === "key";
}

function isEnterOrTabLiteral(node: Node): boolean {
  return tsIs.isStringLiteral(node) && (node.text === "Enter" || node.text === "Tab");
}

/** True when the handler body compares a key with Enter/Tab: a binary
 *  comparison (`e.key === "Enter"`, either operand order), a
 *  `switch (e.key) { case "Tab": }` clause, or the
 *  `["Enter", " "].includes(e.key)` form (scroll-rail). */
function comparesEnterOrTab(body: Node): boolean {
  let compares = false;
  const visit = (node: Node): void => {
    if (compares) return;
    if (
      tsIs.isBinaryExpression(node) &&
      (node.operatorToken.kind === SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === SyntaxKind.ExclamationEqualsToken) &&
      ((isEnterOrTabLiteral(node.left) && isKeyAccess(node.right)) ||
        (isEnterOrTabLiteral(node.right) && isKeyAccess(node.left)))
    ) {
      compares = true;
      return;
    }
    if (tsIs.isCaseClause(node) && isEnterOrTabLiteral(node.expression)) {
      const block = node.parent;
      const switchStatement = block.parent;
      if (tsIs.isCaseBlock(block) && tsIs.isSwitchStatement(switchStatement) && isKeyAccess(switchStatement.expression)) {
        compares = true;
        return;
      }
    }
    if (
      tsIs.isCallExpression(node) &&
      tsIs.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "includes" &&
      isKeyAccess(node.arguments[0] ?? node) &&
      tsIs.isArrayLiteralExpression(node.expression.expression) &&
      node.expression.expression.elements.some((element) => isEnterOrTabLiteral(element))
    ) {
      compares = true;
      return;
    }
    node.forEachChild(visit);
  };
  body.forEachChild(visit);
  return compares;
}

/** True when the handler body references the shared predicate — the guard is
 *  the handler's own first line, so the identifier anywhere in the body
 *  counts. Comments are trivia to the parser and never count. */
function referencesImeGuard(body: Node): boolean {
  let guarded = false;
  const visit = (node: Node): void => {
    if (guarded) return;
    if (tsIs.isIdentifier(node) && node.text === "isTextComposing") {
      guarded = true;
      return;
    }
    node.forEachChild(visit);
  };
  body.forEachChild(visit);
  return guarded;
}

/** Every `function X(…) {…}` and `const X = …` in the file, by name — an
 *  element may name its handler across nested scopes (a component's inner
 *  function), and a name used twice is analysed at each declaration. */
function collectNamedHandlers(sourceFile: SourceFile): Map<string, Node[]> {
  const byName = new Map<string, Node[]>();
  const visit = (node: Node): void => {
    if (tsIs.isFunctionDeclaration(node) && node.body && node.name) {
      const list = byName.get(node.name.text) ?? [];
      list.push(node);
      byName.set(node.name.text, list);
    }
    if (tsIs.isVariableDeclaration(node) && tsIs.isIdentifier(node.name)) {
      const list = byName.get(node.name.text) ?? [];
      list.push(node);
      byName.set(node.name.text, list);
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return byName;
}

/** The bodies of the handlers an `onKeyDown` value denotes: the function
 *  expression itself, or every same-file declaration the identifier names
 *  (a plain function, a const arrow, a `useCallback(arrow, …)` const). */
function handlerBodiesOf(initializer: Node | undefined, byName: Map<string, Node[]>): Node[] {
  let value = initializer;
  if (value && tsIs.isJsxExpression(value)) value = value.expression;
  if (!value) return [];
  if (tsIs.isArrowFunction(value) || tsIs.isFunctionExpression(value)) return value.body ? [value.body] : [];
  if (!tsIs.isIdentifier(value)) return [];
  const bodies: Node[] = [];
  for (const declaration of byName.get(value.text) ?? []) {
    if (tsIs.isFunctionDeclaration(declaration) && declaration.body) {
      bodies.push(declaration.body);
      continue;
    }
    if (!tsIs.isVariableDeclaration(declaration)) continue;
    const init = declaration.initializer;
    if (!init) continue;
    if (tsIs.isArrowFunction(init) || tsIs.isFunctionExpression(init)) {
      if (init.body) bodies.push(init.body);
      continue;
    }
    // `const X = useCallback((e) => {…}, […])` — the arrow is the argument.
    if (tsIs.isCallExpression(init)) {
      const callee = init.expression;
      const calleeName = tsIs.isIdentifier(callee)
        ? callee.text
        : tsIs.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      const first = init.arguments[0];
      if (calleeName === "useCallback" && first && (tsIs.isArrowFunction(first) || tsIs.isFunctionExpression(first)) && first.body) {
        bodies.push(first.body);
      }
    }
  }
  return bodies;
}

/** For an object-literal `onKeyDown:` property held by a `const NAME = {…}`:
 *  the tags of the intrinsic elements the file spreads NAME onto. Undefined
 *  when the object is not const-held or reaches no intrinsic element (it
 *  feeds a component's prop — the component's own raw element is judged). */
function spreadTargetTags(property: Node, sourceFile: SourceFile): string[] | undefined {
  const objectLiteral = property.parent;
  const declaration = objectLiteral.parent;
  if (!tsIs.isVariableDeclaration(declaration) || !tsIs.isIdentifier(declaration.name)) return undefined;
  const name = declaration.name.text;
  const tags: string[] = [];
  const visit = (node: Node): void => {
    if (tsIs.isJsxSpreadAttribute(node) && tsIs.isIdentifier(node.expression) && node.expression.text === name) {
      // The native AST materializes the JsxAttributes list between an
      // attribute and its element, so the element is the grandparent. A
      // parser shape change is a red run, never a silent skip.
      const element = node.parent.parent;
      if (!tsIs.isJsxSelfClosingElement(element) && !tsIs.isJsxOpeningElement(element)) {
        throw new Error(`ZH-24 sweep: a spread attribute's element is no longer its grandparent (kind ${element.kind})`);
      }
      const tagName = element.tagName;
      if (tsIs.isIdentifier(tagName) && isIntrinsicTag(tagName.text) && !tags.includes(tagName.text)) tags.push(tagName.text);
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return tags.length > 0 ? tags : undefined;
}

/** Every Enter/Tab-comparing `onKeyDown` in the parsed file that does not
 *  reference the guard: JSX attributes on intrinsic elements, and
 *  object-literal properties spread onto intrinsic elements. */
function analyzeSource(path: string, sourceFile: SourceFile): KeydownSite[] {
  const byName = collectNamedHandlers(sourceFile);
  const found: KeydownSite[] = [];
  const lineOf = (node: Node): number => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const visit = (node: Node): void => {
    if (tsIs.isJsxSelfClosingElement(node) || tsIs.isJsxOpeningElement(node)) {
      const tagName = node.tagName;
      if (tsIs.isIdentifier(tagName) && isIntrinsicTag(tagName.text)) {
        for (const attribute of node.attributes.properties) {
          if (!tsIs.isJsxAttribute(attribute) || !tsIs.isIdentifier(attribute.name) || attribute.name.text !== "onKeyDown") continue;
          for (const body of handlerBodiesOf(attribute.initializer, byName)) {
            if (comparesEnterOrTab(body) && !referencesImeGuard(body)) {
              found.push({ file: path, line: lineOf(attribute), tags: [tagName.text] });
            }
          }
        }
      }
    }
    if (tsIs.isPropertyAssignment(node) && tsIs.isIdentifier(node.name) && node.name.text === "onKeyDown") {
      const tags = spreadTargetTags(node, sourceFile);
      if (tags) {
        for (const body of handlerBodiesOf(node.initializer, byName)) {
          if (comparesEnterOrTab(body) && !referencesImeGuard(body)) {
            found.push({ file: path, line: lineOf(node), tags });
          }
        }
      }
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  const seen = new Set<string>();
  return found.filter((site) => {
    const key = `${site.file}:${site.line}:${site.tags.join("+")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

let parserApi: API | undefined;

/** The TypeScript compiler's parser, once per test process — the ASYNC
 *  client: it talks JSON-RPC over ordinary stdio pipes to the spawned
 *  compiler, needing no libuv handle on the child's streams, so it starts
 *  under `bun test` on every platform (the sync client's `_handle.fd`
 *  probe of the child streams is Windows-only under Bun). */
function parser(): API {
  parserApi ??= new API();
  return parserApi;
}

afterAll(async () => {
  // The async client holds a spawned compiler process for the worker's
  // lifetime — released so the pool's next file inherits no child.
  await parserApi?.close();
  parserApi = undefined;
});

/** Parse each { path, content } entry and collect its unguarded sites. The
 *  entries may be the real tree or a scratch copy — the caller decides. */
async function analyzeEntries(entries: readonly { path: string; content: string }[]): Promise<KeydownSite[]> {
  const api = parser();
  const sites: KeydownSite[] = [];
  for (const entry of entries) {
    const retained = await api.createSourceFile(entry.path, entry.content, { scriptKind: ScriptKind.TSX });
    sites.push(...analyzeSource(entry.path, retained.sourceFile));
    await retained.dispose();
  }
  return sites;
}

let cachedTreeSites: KeydownSite[] | undefined;

/** The sweep over the real tree, parsed once and shared by the tests. */
async function realTreeSites(): Promise<KeydownSite[]> {
  cachedTreeSites ??= await (async () => {
    const root = join(import.meta.dir, "..");
    const paths = (await Array.fromAsync(new Bun.Glob("**/*.tsx").scan({ cwd: root })))
      .filter((path) => !path.endsWith(".test.tsx"))
      .map((path) => path.replaceAll("\\", "/"))
      .sort();
    const entries: { path: string; content: string }[] = [];
    for (const path of paths) entries.push({ path, content: await Bun.file(join(root, path)).text() });
    return analyzeEntries(entries);
  })();
  return cachedTreeSites;
}

describe("the ZH-24 sweep: Enter/Tab keydown sites and the IME guard", () => {
  it("no raw <input>/<textarea> with its own Enter/Tab key action skips the IME guard", async () => {
    const textSites = (await realTreeSites()).filter((site) => site.tags.some(isTextTag));
    expect(textSites).toEqual([]);
  });

  it("every non-text Enter/Tab keydown site is allowlisted with a reason, and no allowlist entry is stale", async () => {
    const sites = await realTreeSites();
    const problems: string[] = [];
    const usedEntries = new Set<number>();
    NON_TEXT_ALLOWLIST.forEach((entry, index) => {
      const matched = sites.some(
        (site) => site.file === entry.file && site.tags.every((tag) => entry.tags.includes(tag)),
      );
      if (!matched) problems.push(`stale allowlist entry: ${entry.file} (${entry.tags.join("/")}) — the site it names is gone`);
      if (matched) usedEntries.add(index);
    });
    for (const site of sites) {
      if (site.tags.some(isTextTag)) continue;
      const covered = usedEntries.size > 0 && NON_TEXT_ALLOWLIST.some(
        (entry) => entry.file === site.file && site.tags.every((tag) => entry.tags.includes(tag)),
      );
      if (!covered) {
        problems.push(
          `${site.file}:${site.line} — <${site.tags.join("/")}> acts on Enter/Tab without isTextComposing: guard it or add an allowlist entry with its reason`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it("is red when the predicate is removed from one site — the sweep has teeth (ZH-24 self-check)", async () => {
    // The ZH-24 self-check: a scratch copy with the guard removed from ONE
    // site must fail the sweep. The copy is made in memory by splicing the
    // guard out of the real file's text — the real tree is never edited —
    // and only the FIRST site's guard is removed; the other two stay.
    const realPath = join(import.meta.dir, "../components/chat/message-slots/objective-zone.tsx");
    const original = await Bun.file(realPath).text();
    const guard = "if (isTextComposing(e)) return;";
    expect(original.indexOf(guard)).toBeGreaterThanOrEqual(0);
    const spliced = original.replace(guard, "");
    const sites = await analyzeEntries([{ path: "components/chat/message-slots/objective-zone.tsx", content: spliced }]);
    expect(sites).toEqual([
      { file: "components/chat/message-slots/objective-zone.tsx", line: expect.any(Number), tags: ["input"] },
    ]);
  });

  it("the detector's semantics — what counts as an Enter/Tab keydown site", async () => {
    const entry = (path: string, content: string): { path: string; content: string } => ({ path, content });
    const sites = await analyzeEntries([
      entry("unguarded-input.tsx", 'export const A = () => <input onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />;'),
      entry("guarded-input.tsx", 'export const B = () => <input onKeyDown={(e) => { if (isTextComposing(e)) return; if (e.key === "Enter") e.preventDefault(); }} />;'),
      entry("unguarded-textarea-case.tsx", 'export const C = () => <textarea onKeyDown={(e) => { switch (e.key) { case "Tab": e.preventDefault(); break; default: break; } }} />;'),
      entry("reversed-operands.tsx", 'export const D = () => <input onKeyDown={(e) => { if ("Tab" === e.key) e.preventDefault(); }} />;'),
      entry("unguarded-div.tsx", 'export const E = () => <div role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.preventDefault(); }} />;'),
      entry("component-call-site.tsx", 'export const F = () => <TextInput onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />;'),
      entry("includes-form.tsx", 'export const G = () => <input onKeyDown={(e) => { if (["Enter", " "].includes(e.key)) e.preventDefault(); }} />;'),
      entry(
        "props-object-spread.tsx",
        'const sharedProps = { onKeyDown: (e) => { if (e.key === "Enter") pick(); } };\nexport const H = () => <div><span {...sharedProps} /><div {...sharedProps} /></div>;',
      ),
      entry("escape-only.tsx", 'export const I = () => <div onKeyDown={(e) => { if (e.key === "Escape") close(); }} />;'),
      entry(
        "identifier-handler.tsx",
        'function pick(e) { if (e.key === "Tab") go(); }\nexport const J = () => <input onKeyDown={pick} />;',
      ),
      entry(
        "usecallback-handler.tsx",
        'const h = useCallback((e) => { if (e.key === "Enter") go(); }, []);\nexport const K = () => <input onKeyDown={h} />;',
      ),
    ]);
    expect(sites.map((site) => `${site.file}:${site.tags.join("/")}`).sort()).toEqual([
      "identifier-handler.tsx:input",
      "includes-form.tsx:input",
      "props-object-spread.tsx:span/div",
      "reversed-operands.tsx:input",
      "unguarded-div.tsx:div",
      "unguarded-input.tsx:input",
      "unguarded-textarea-case.tsx:textarea",
      "usecallback-handler.tsx:input",
    ]);
  });
});
