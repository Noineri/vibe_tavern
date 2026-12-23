import type { CoauthorTrackerTemplateOutput } from "@vibe-tavern/api-contracts";
import type { SceneTrackerSchemaNode, TrackerTemplate } from "@vibe-tavern/domain";
import { DEFAULT_SCENE_TRACKER_CONFIG } from "@vibe-tavern/domain";
import { Checkbox } from "../shared/Checkbox.js";
import { SCENE_TONE_FILL } from "../shared/scene-tone.js";
import { TrackerTemplatePromptBlocks } from "../shared/tracker-template-schema-preview.js";
import { describeTrackerTemplate } from "../../hooks/describe-tracker-template.js";
import type { TFunc } from "../../i18n/context.js";
import type { TDynamic } from "../../i18n/locale-helpers.js";

export interface CoauthorTrackerTemplateReviewLabels {
  title: string;
  defaults: string;
  current: string;
  noCurrent: string;
  scene: (count: number) => string;
  objectives: (mode: string, count: number) => string;
  settings: Record<string, string>;
  types: Record<SceneTrackerSchemaNode["$type"], string>;
  enabled: string;
  disabled: string;
}

interface CoauthorTrackerTemplateReviewProps {
  template: CoauthorTrackerTemplateOutput["trackerTemplate"];
  summary: string;
  currentTemplate: TrackerTemplate | null;
  selected: boolean;
  applying: boolean;
  onToggle: () => void;
  labels: CoauthorTrackerTemplateReviewLabels;
  t: TFunc;
}

/**
 * The review's ONE labels list, built from `t` — the ONE derivation the
 * form renders (`CoauthorCharacterForm` passes it straight through; the
 * review consumes it). Moved verbatim out of the form's JSX for the
 * file-size cap — same t/tDynamic reads, same keys.
 */
export function coauthorTrackerReviewLabels(t: TFunc, tDynamic: TDynamic): CoauthorTrackerTemplateReviewLabels {
  return {
    title: t("coauthor.tracker_template.review.title"),
    defaults: t("coauthor.tracker_template.review.defaults"),
    current: t("coauthor.tracker_template.review.current"),
    noCurrent: t("coauthor.tracker_template.review.none"),
    scene: (count) => tDynamic("coauthor.tracker_template.review.scene", { count, n: count }),
    objectives: (mode, count) => tDynamic("coauthor.tracker_template.review.objectives", { mode, count, n: count }),
    settings: {
      autoMode: t("coauthor.tracker_template.review.auto_mode"),
      contextWindow: t("coauthor.tracker_template.review.context_window"),
      continuityLastN: t("coauthor.tracker_template.review.continuity"),
      injectionDepth: t("coauthor.tracker_template.review.injection_depth"),
      injectLastN: t("coauthor.tracker_template.review.scene_memory"),
      promptFormat: t("coauthor.tracker_template.review.prompt_format"),
      generatePrompt: t("coauthor.tracker_template.review.generate_prompt"),
      injectPrompt: t("coauthor.tracker_template.review.inject_prompt"),
      rulesPrompt: t("coauthor.tracker_template.review.rules_prompt"),
    },
    types: {
      string: t("coauthor.tracker_template.review.type_string"),
      number: t("coauthor.tracker_template.review.type_number"),
      boolean: t("coauthor.tracker_template.review.type_boolean"),
      object: t("coauthor.tracker_template.review.type_object"),
      array: t("coauthor.tracker_template.review.type_array"),
    },
    enabled: t("enabled"),
    disabled: t("disabled"),
  };
}

const SCENE_DIFF_SETTING_KEYS = [
  "autoMode",
  "contextWindow",
  "continuityLastN",
  "injectionDepth",
  "injectLastN",
  "promptFormat",
] as const;

function settingValue(value: string | number | boolean, labels: CoauthorTrackerTemplateReviewLabels): string {
  if (value === true) return labels.enabled;
  if (value === false) return labels.disabled;
  return String(value || "—");
}

/**
 * Proposed-tone marker for one scene row (R7): a filled dot in the node's
 * `tone` (the same token maps the render variants use), or — for a string node
 * with a value→tone map — the same dot shape in a neutral outline plus a muted
 * "value-based color" label, so the two cases read differently before Apply.
 * The dot is decorative (aria-hidden); a node without tones renders nothing.
 */
function ToneMarker({ node, t }: { node: SceneTrackerSchemaNode; t: TFunc }) {
  if (node.$type === "string" && node.toneBy && Object.keys(node.toneBy).length > 0) {
    return (
      <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap text-t4">
        <span aria-hidden="true" className="tracker-template-tone-dot inline-block h-1.5 w-1.5 rounded-full border border-t3" />
        {t("tracker_template_value_based_color")}
      </span>
    );
  }
  if (!node.tone) return null;
  return (
    <span aria-hidden="true" className={`tracker-template-tone-dot ml-auto inline-block h-1.5 w-1.5 shrink-0 rounded-full ${SCENE_TONE_FILL[node.tone]}`} />
  );
}

export function CoauthorTrackerTemplateReview({
  template,
  summary,
  currentTemplate,
  selected,
  applying,
  onToggle,
  labels,
  t,
}: CoauthorTrackerTemplateReviewProps) {
  const scene = template.scene;
  const objective = template.objective;
  const objectiveItems = objective?.state.mode === "route"
    ? objective.state.tasks
    : (objective?.state.shortTermGoals ?? []);

  return (
    <div className="mx-3 rounded-lg border border-border bg-s2 px-4 py-3">
      <div className="flex items-center gap-2.5">
        <Checkbox checked={selected} disabled={applying} onChange={onToggle} />
        <span className="font-ui text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{labels.title}</span>
      </div>
      <p className="mt-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">{summary}</p>

      {scene && (
        <>
          <div className="mt-2.5 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t3">
            {labels.scene(Object.keys(scene.config.schema).length)}
          </div>
          <div className="mt-1">
            {Object.entries(scene.config.schema).map(([key, node]) => (
              <div key={key} className="flex gap-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed">
                <code className="min-w-24 font-mono text-t2">{key}</code>
                <span className="text-t3">
                  {labels.types[node.$type]}{node.label ? ` — ${node.label}` : ""}
                </span>
                <ToneMarker node={node} t={t} />
              </div>
            ))}
          </div>
          {SCENE_DIFF_SETTING_KEYS.some((key) => scene.config[key] !== DEFAULT_SCENE_TRACKER_CONFIG[key]) && (
            <>
              <div className="mt-2.5 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t3">
                {labels.defaults}
              </div>
              <div className="mt-1">
                {SCENE_DIFF_SETTING_KEYS.map((key) => {
                  const value = scene.config[key];
                  const defaultValue = DEFAULT_SCENE_TRACKER_CONFIG[key];
                  if (value === defaultValue) return null;
                  return (
                    <div key={key} className="flex gap-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed">
                      <span className="min-w-24 text-t2">{labels.settings[key]}</span>
                      <span className="text-t3">
                        {settingValue(value, labels)} ({t("coauthor.tracker_template.review.was", { value: settingValue(defaultValue, labels) })})
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          <TrackerTemplatePromptBlocks prompts={[
            { label: t("tracker_template_prompt_scene_generate"), value: scene.config.generatePrompt },
            { label: t("tracker_template_prompt_scene_rules"), value: scene.config.rulesPrompt },
            { label: t("tracker_template_prompt_scene_inject"), value: scene.config.injectPrompt },
          ]} />
        </>
      )}

      {objective && (
        <>
          <div className="mt-2.5 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t3">
            {labels.objectives(
              t(objective.state.mode === "route" ? "character_tracker_template_mode_route" : "character_tracker_template_mode_goals"),
              objectiveItems.length,
            )}
          </div>
          <div className="mt-1 flex flex-col gap-0.5">
            {objectiveItems.map((item) => (
              <div key={item.id} className="flex gap-1.5 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t2">
                <span className="text-t3">•</span>
                <span>{item.description}</span>
              </div>
            ))}
          </div>
          {objective.state.mode === "goals" && objective.state.longTermGoal && (
            <div className="mt-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed">
              <div className="font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t3">
                {t("tracker_template_long_term_goal")}
              </div>
              <div className="text-t2">{objective.state.longTermGoal.description}</div>
            </div>
          )}
          <TrackerTemplatePromptBlocks prompts={[
            { label: t("tracker_template_prompt_objective_generate"), value: objective.state.generatePrompt },
            { label: t("tracker_template_prompt_objective_check"), value: objective.state.checkPrompt },
            { label: t("tracker_template_prompt_objective_inject"), value: objective.state.injectPrompt },
          ]} />
        </>
      )}

      <div className="mt-3 border-t border-border pt-2.5 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
        {labels.current}: {currentTemplate ? describeTrackerTemplate(currentTemplate, t) : labels.noCurrent}
      </div>
    </div>
  );
}
