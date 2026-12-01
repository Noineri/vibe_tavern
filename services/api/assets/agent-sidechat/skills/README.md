# Sidechat skills root

This directory is the built-in skill root for the `sidechat-ooc` agent kind (SIDECHAT_PLAN SC-5), shared by the OOC and Director profiles.
Skills live in `<skill-id>/SKILL.md` directories: character analysis, continuity checking, and language study.
The model receives a metadata-only catalog and loads the relevant skill with `read_skill_file`; the user can also pin a skill through the `@` picker.
User skills under `<dataDir>/agent-sidechat/skills` override built-ins with the same id.

This README doubles as the root's asset locator: the skills-root resolver climbs from this file's resolved path to the containing `skills/` directory (the same candidate ladder every prompt asset uses — the pattern `agent-script/skills/README.md` established).
The root is findable from source, the executable's adjacent assets, and `out/` independently of individual skill manifests.
