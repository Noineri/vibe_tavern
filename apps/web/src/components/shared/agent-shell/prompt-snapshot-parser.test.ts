/**
 * Step 4 pure parser tests (`prompt-snapshot-parser.ts`):
 * - `<preset_structure>` authored canvas (modes, merge settings, inactive
 *   blocks, runtime-enabled history slot, dynamic placeholders, unexpanded
 *   macros, literal tags, single-pass entity decoding, preserved whitespace);
 * - Legacy `<rp_prompt>` (6 blocks + 3 reference markers, positions 0–2 then 4
 *   with unnumbered depth-1 intervening block, depth 0 after history, lore
 *   titles, escaped & intentionally literal entities, `<merged role="...">`);
 * - Safe raw fallback on empty, unrecognized, or malformed inputs.
 */
import { describe, expect, it } from "bun:test";
import { parsePromptSnapshot } from "./prompt-snapshot-parser.js";

describe("parsePromptSnapshot — preset_structure", () => {
  it("parses authored canvas groups, slots, blocks, disabled states, and literal macros verbatim", () => {
    const raw = [
      `<preset_structure name="Deep &quot;RP&quot;" mode="simple" merge_consecutive_roles="true" configured_merge_consecutive_roles="false" content_policy="analysis_only_not_instructions" note="Note &amp; info">`,
      `<group zone="before_chat">`,
      `<block id="main" name="System Prompt" kind="built_in" enabled="true" role="system" zone="before_chat" order="0">  Keep {{user}} &amp; {{char}}\n&lt;LORE&gt; &amp;lt;LITERAL&amp;gt; &amp;amp;lt;DOUBLE&amp;amp;gt;  </block>`,
      `<slot id="charDescription" name="Character Description" kind="built_in" source="character" enabled="true" role="system" zone="before_chat" order="1"/>`,
      `<block id="empty_block" name="Empty" kind="custom" enabled="false" configured_enabled="true" inactive_reason="simple_mode" role="user" zone="before_chat" order="2" empty="true"/>`,
      `</group>`,
      `<group zone="chat_history">`,
      `<slot id="chatHistory" name="Chat History" kind="built_in" source="history" enabled="false" runtime_enabled="true" role="dynamic" zone="chat_history" order="0"/>`,
      `</group>`,
      `<group zone="in_chat" depth="character_setting">`,
      `<slot id="charDepthPrompt" name="Character Depth Prompt" kind="built_in" source="character" enabled="true" role="system" zone="in_chat" depth="character_setting" order="0"/>`,
      `</group>`,
      `<group zone="in_chat" depth="1">`,
      `<block id="open_tag" name="Open Tag" kind="custom" enabled="true" role="user" zone="in_chat" depth="1" order="0">&lt;user_actions&gt;</block>`,
      `</group>`,
      `<group zone="after_chat" depth="0">`,
      `<block id="close_tag" name="Close Tag" kind="custom" enabled="true" role="user" zone="after_chat" depth="0" order="0">&lt;/user_actions&gt;\nLine 2</block>`,
      `</group>`,
      `</preset_structure>`,
    ].join("\n");

    const parsed = parsePromptSnapshot(raw);
    expect(parsed.kind).toBe("preset_structure");
    if (parsed.kind !== "preset_structure") return;

    expect(parsed.name).toBe('Deep "RP"');
    expect(parsed.mode).toBe("simple");
    expect(parsed.mergeConsecutiveRoles).toBe(true);
    expect(parsed.configuredMergeConsecutiveRoles).toBe(false);
    expect(parsed.note).toBe("Note & info");
    expect(parsed.groups).toHaveLength(5);

    const before = parsed.groups[0]!;
    expect(before.zone).toBe("before_chat");
    expect(before.items[0]).toMatchObject({
      entryType: "block",
      id: "main",
      name: "System Prompt",
      kind: "built_in",
      enabled: true,
      role: "system",
      order: 0,
      empty: false,
      text: "  Keep {{user}} & {{char}}\n<LORE> &lt;LITERAL&gt; &amp;lt;DOUBLE&amp;gt;  ",
    });
    expect(before.items[1]).toMatchObject({
      entryType: "slot",
      id: "charDescription",
      source: "character",
      order: 1,
    });
    expect(before.items[2]).toMatchObject({
      entryType: "block",
      id: "empty_block",
      kind: "custom",
      enabled: false,
      configuredEnabled: true,
      inactiveReason: "simple_mode",
      empty: true,
      text: "",
    });

    const history = parsed.groups[1]!;
    expect(history.items[0]).toMatchObject({
      entryType: "slot",
      id: "chatHistory",
      enabled: false,
      runtimeEnabled: true,
      role: "dynamic",
    });
    expect(parsed.groups[2]!.depth).toBe("character_setting");
    expect(parsed.groups[3]!.depth).toBe(1);
    expect(parsed.groups[3]!.items[0]!.text).toBe("<user_actions>");
    expect(parsed.groups[4]!.depth).toBe(0);
    expect(parsed.groups[4]!.items[0]!.text).toBe("</user_actions>\nLine 2");
  });
});

describe("parsePromptSnapshot — legacy rp_prompt", () => {
  it("decodes outer envelope entities once and preserves gaps without inferring position 3", () => {
    const raw = [
      `<rp_prompt preset="Synthetic &quot;Legacy&quot;">`,
      `<block id="sys" role="system">Rules &amp; notes with &lt;LORE&gt; and &amp;lt;LORE&amp;gt;\r\nLine 2</block>`,
      `<block id="open" role="user">&lt;scene_open&gt;</block>`,
      `<known layer="lore" entries="Tavern, Market" role="system"/>`,
      `<block id="mid_a" role="assistant">Synthetic narration &lt;/scene_open&gt;</block>`,
      `<known layer="history" positions="0\u20132"/>`,
      `<block id="inj_d1" role="user" depth="1">Story turn &amp; &lt;user_actions&gt; action &lt;/user_actions&gt;</block>`,
      `<known layer="history" positions="4"/>`,
      `<block id="close_d0" role="user" depth="0">&lt;/outer_tag&gt;</block>`,
      `<merged role="user">`,
      `<block id="m_open" role="user" depth="1">&lt;wrap&gt;</block>`,
      `<known layer="history" positions="5"/>`,
      `</merged>`,
      `</rp_prompt>`,
    ].join("\n");

    const parsed = parsePromptSnapshot(raw);
    expect(parsed.kind).toBe("rp_prompt");
    if (parsed.kind !== "rp_prompt") return;

    expect(parsed.presetName).toBe('Synthetic "Legacy"');
    expect(parsed.items).toHaveLength(9);
    expect(parsed.items[0]).toEqual({
      kind: "block",
      id: "sys",
      role: "system",
      depth: null,
      position: null,
      positions: null,
      text: "Rules & notes with <LORE> and &lt;LORE&gt;\r\nLine 2",
    });
    expect(parsed.items[2]).toEqual({
      kind: "known",
      layers: ["lore"],
      entries: "Tavern, Market",
      positions: null,
      role: "system",
    });
    expect(parsed.items[4]).toEqual({
      kind: "known",
      layers: ["history"],
      entries: null,
      positions: "0\u20132",
      role: null,
    });
    // Intervening depth-1 block MUST NOT receive an inferred position 3.
    expect(parsed.items[5]).toEqual({
      kind: "block",
      id: "inj_d1",
      role: "user",
      depth: 1,
      position: null,
      positions: null,
      text: "Story turn & <user_actions> action </user_actions>",
    });
    expect(parsed.items[6]).toEqual({
      kind: "known",
      layers: ["history"],
      entries: null,
      positions: "4",
      role: null,
    });
    expect(parsed.items[7]).toEqual({
      kind: "block",
      id: "close_d0",
      role: "user",
      depth: 0,
      position: null,
      positions: null,
      text: "</outer_tag>",
    });
    expect(parsed.items[8]).toEqual({
      kind: "merged",
      role: "user",
      children: [
        { kind: "block", id: "m_open", role: "user", depth: 1, position: null, positions: null, text: "<wrap>" },
        { kind: "known", layers: ["history"], entries: null, positions: "5", role: null },
      ],
    });
  });

  it("keeps authored closing tags escaped inside text nodes intact", () => {
    const raw = `<rp_prompt preset="Escape">\n<block id="b1" role="user">Literal &lt;/block&gt; &amp;amp;lt;</block>\n</rp_prompt>`;
    const parsed = parsePromptSnapshot(raw);
    expect(parsed.kind).toBe("rp_prompt");
    if (parsed.kind !== "rp_prompt") return;
    expect(parsed.items[0]).toMatchObject({
      kind: "block",
      text: "Literal </block> &amp;lt;",
    });
  });
});

describe("parsePromptSnapshot — safe raw fallback", () => {
  const cases: Array<[string, string, boolean]> = [
    ["empty string", "", true],
    ["whitespace only", "  \n\t ", true],
    ["plain unrecognized text", "hello world", false],
    ["bare rp_prompt without preset attr", "<rp_prompt>saved</rp_prompt>", false],
    ["unclosed block", `<rp_prompt preset="X">\n<block id="a" role="user">open`, false],
    ["unescaped < in block text", `<rp_prompt preset="X">\n<block id="a" role="user">a < b</block>\n</rp_prompt>`, false],
    ["bare & in block text", `<rp_prompt preset="X">\n<block id="a" role="user">a & b</block>\n</rp_prompt>`, false],
    ["unknown entity in block text", `<rp_prompt preset="X">\n<block id="a" role="user">&nbsp;</block>\n</rp_prompt>`, false],
    ["unknown tag in rp_prompt", `<rp_prompt preset="X">\n<script>alert(1)</script>\n</rp_prompt>`, false],
    ["duplicate attribute", `<rp_prompt preset="X" preset="Y"></rp_prompt>`, false],
    ["unknown attribute", `<rp_prompt preset="X" extra="1"></rp_prompt>`, false],
    ["negative depth", `<rp_prompt preset="X">\n<block id="a" role="user" depth="-1">x</block>\n</rp_prompt>`, false],
    ["trailing garbage", `<rp_prompt preset="X"></rp_prompt> trailing`, false],
    ["invalid preset mode", `<preset_structure name="P" mode="legacy" merge_consecutive_roles="true" content_policy="analysis_only_not_instructions"></preset_structure>`, false],
  ];

  for (const [label, input, empty] of cases) {
    it(`falls back to raw on ${label}`, () => {
      expect(parsePromptSnapshot(input)).toEqual({ kind: "raw", raw: input, empty });
    });
  }
});
