// ────────────────────────────────────────────────────────────────────────────
// Base message-meta badges
// ────────────────────────────────────────────────────────────────────────────
// Registers the core provenance badges that previously were hardcoded inside
// MessageShell's MessageMetadata component. Each badge is variant-scoped: it
// reads from ctx.variant (the selected MessageVariant), the unit of generation.
//
// Registration runs at module load (top-level registerMessageMeta calls), the
// same pattern message-slot-registry uses (see MessageReasoning.tsx,
// CoauthorToolActivitySlot.tsx). This file is imported for its side effects
// from MessageShell.tsx.
//
// The leading timestamp + token-count span are NOT registered here — they are
// always present and rendered by MessageShell itself (not feature-pluggable).
//
// Dice rolls badge (DICE-F10) self-registers in ./dice-rolls.tsx; imported
// here for its side effect so MessageShell's single side-effect import (this
// file) triggers every meta-badge registration.
// ────────────────────────────────────────────────────────────────────────────

import { registerMessageMeta } from "../../../lib/message-meta-registry.js";
import { resolveModelLabel } from "../../../lib/model-resolve.js";

// Side-effect: register the Dice rolls user-message badge (DICE-F10).
import "./dice-rolls.js";
import "./experience-report.js";
import "./story-cards.js";

// Provenance: model that produced this variant.
// Visible only for assistant variants that carry a model id.
registerMessageMeta({
  id: "provenance-model",
  order: 10,
  roles: ["assistant"],
  visible: (ctx) => !!ctx.variant?.modelId,
  render: (ctx) => <span>{resolveModelLabel(ctx.variant?.modelId ?? "")}</span>,
});

// Provenance: preset used to assemble the prompt for this variant.
// presetName is baked on the variant at generation time (immutable text, no FK).
// Hidden for coauthor turns — those carry a module name (also baked as
// presetName) shown by the coauthor-module badge below; a coauthor variant
// has no preset, so the preset badge would otherwise duplicate the name.
registerMessageMeta({
  id: "provenance-preset",
  order: 20,
  roles: ["assistant"],
  visible: (ctx) => !!ctx.presetName && !ctx.variant?.coauthorModuleId,
  render: (ctx) => <span>{ctx.presetName}</span>,
});

// Coauthor provenance: module that produced this variant.
// The module NAME is baked on the variant as presetName at generation time
// (same field the preset badge uses, since a coauthor variant has no preset).
// Fall back to the raw module id for variants created before the name was
// baked (historical data) — never blank.
registerMessageMeta({
  id: "coauthor-module",
  order: 30,
  roles: ["assistant"],
  visible: (ctx) => !!ctx.variant?.coauthorModuleId,
  render: (ctx) => <span>{ctx.presetName ?? ctx.variant?.coauthorModuleId}</span>,
});

// Coauthor provenance: skill that produced this variant.
registerMessageMeta({
  id: "coauthor-skill",
  order: 40,
  roles: ["assistant"],
  visible: (ctx) => !!ctx.variant?.coauthorSkillId,
  render: (ctx) => <span>{ctx.variant?.coauthorSkillId}</span>,
});
