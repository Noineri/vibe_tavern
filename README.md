<div align="center">

<img src="apps/web/public/logo-256.png" width="160" alt="Vibe Tavern" />

# Vibe Tavern

**A local AI roleplay client built for good UX, long sessions, and mobile screens that don't feel like an afterthought**

**Windows** (installer and portable `.exe`) • **Linux** • **Docker** • **Android** (native ARM64 launcher)

![Release](https://www.shieldcn.dev/github/release/Noineri/vibe_tavern.svg?size=sm&theme=zinc)
![GitHub Downloads](https://shieldcn.dev/github/downloads/Noineri/vibe_tavern.svg?variant=secondary)
![GitHub Stars](https://www.shieldcn.dev/github/stars/Noineri/vibe_tavern.svg?variant=secondary&size=sm&theme=zinc)

[Русский](./README.ru.md) · [简体中文](./README.zh-cn.md) · **English**

---

![Vibe Tavern](./assets/main.png)

</div>

---

<a id="screenshots"></a>

<details>
<summary><h2>Screenshots</h2></summary>

<p align="center">
  <img src="assets/build.png" width="90%" alt="Build mode" />
</p>

<p align="center">
  <img src="assets/lorebooks.png" width="45%" alt="Lorebooks list" />
  &nbsp;&nbsp;
  <img src="assets/lorebooks2.png" width="45%" alt="Lorebook edit" />
</p>

<p align="center">
  <img src="assets/provider.png" width="45%" alt="Provider settings" />
  &nbsp;&nbsp;
  <img src="assets/persona.png" width="45%" alt="Persona manager" />
</p>

<p align="center">
  <img src="assets/memory.png" width="45%" alt="Memory manager" />
  &nbsp;&nbsp;
  <img src="assets/prompt_trace.png" width="45%" alt="Prompt trace" />
</p>

<p align="center">
  <img src="assets/scripts.png" width="45%" alt="Scripts" />
  &nbsp;&nbsp;
  <img src="assets/media_gallery.png" width="45%" alt="Media gallery" />
</p>

<p align="center">
  <img src="assets/dice.png" width="45%" alt="Dice system" />
  &nbsp;&nbsp;
  <img src="assets/coauthor.png" width="45%" alt="Co-author" />
</p>

<p align="center">
  <img src="assets/chat_addons.png" width="45%" alt="Chat Add-ons: the Objective Tracker" />
  &nbsp;&nbsp;
  <img src="assets/chat_addons2.png" width="45%" alt="A chat with the plan and scene trackers" />
</p>

</details>

---

## Installation

### On any platform with Bun (recommended)

Install [Bun](https://bun.com) **1.4.4 or newer** and run:

```bash
bun install -g vibe-tavern
```

Run Vibe Tavern with `vibe-tavern` command

For other installation methods see [Quick start](#quick-start)

---

## What is Vibe Tavern?

Vibe Tavern is a local AI roleplay client I am building around everyday comfort, long-running sessions, and mobile screens.

I wanted routine actions to stop requiring a trip through five menus, prompt assembly to stop happening inside a black box, and character creation to become something you can actually do inside the app instead of merely importing a finished card.

It is not only text roleplay, either. Mini-apps turn a chat into a scriptable game or guided scene, and a full voice stack covers synthesis, recognition, dictation, and narration.

You bring your own API keys, your data stays on your machine, and nearly everything important can be inspected, changed, or turned off.


> [!NOTE]
> The project in active development. Back up your data directory before updating.

---

## The short version

- **An interface made for daily use** — favorite models, personas, presets, response variants, and the context budget are available directly from chat.
- **Actual character authoring** — a structured form, a Markdown editor with pinned sections, character versions, card imports, and AI-assisted parsing of messy drafts.
- **Co-Author** — a dedicated chat where you can develop a character, load skills, and review model-proposed edits before anything is applied.
- **Prompts without the black box** — a simple mode, a visual canvas for advanced assembly, and an honest Prompt Trace of the final request.
- **Memory and game systems** — summaries, Objective Tracker, Scene Tracker, and dice rolls whose accepted results belong to a specific turn.
- **Lorebooks and JavaScript scripts** — from quick entry editing to conditional logic, random events, and persistent character state.
- **Mini-apps with an AI assistant** — scriptable games, tools, and guided scenes inside the chat, with dice checks, timers, and model-driven participants; an AI pair-programmer writes and revises app code as reviewable diffs.
- **Voice** — speech synthesis and recognition, dictation, voice messages, and narration with a narrator voice per profile.
- **Local runtime and mobile access** — one process, your providers, QR access over your network, and a purpose-built mobile UI.

---

## A chat you can use every day

Don't want to open provider settings every time you change models? Add the ones you use to favorites and switch directly from the chat header. Personas and prompt presets are one click away in the same place.

Responses stream together with reasoning when the selected model provides it. Reasoning blocks stay collapsed by default, so they do not get in the way of reading the actual reply.

Each response can have alternatives: smooth slides on desktop, swipes on mobile. Vibe Tavern remembers which model and preset created every variant.

The composer shows how much context is already occupied. Open the breakdown to see how much was taken by history, the character, lorebooks, summaries, and every other layer.

The generation queue lets you stack requests instead of waiting for each one manually.

---

## Characters and Co-Author

Characters can be edited through a plain text or a full Markdown editor.

The Markdown editor pins the card's canonical headings so they cannot be accidentally deleted or turned into prose that prompt assembly can no longer parse reliably.

Vibe Tavern imports SillyTavern V2/V3 PNG and JSON cards, as well as Markdown. If your “card” is actually a pile of notes, prose fragments, and old dialogue, the AI assistant can try to identify the fields and show you exactly how it sorted them. If the result is weird, change the prompt target, model, or temperature and run the parse again.

Character versions let you maintain independent takes on the same card: base, more aggressive, romantic, or anything else. Each version is a complete snapshot you can switch without manually cloning the character.

Co-Author turns character editing into its own working chat. You can iteratively discuss the concept, personality, scenario, voice, and greetings; load relevant skills with templates and references; then receive proposed changes through tools. Nothing is applied silently: you see the diff first and can accept the full result or only the pieces you want.

---

## Prompts are the heart of the project

The Prompt Manager starts in simple mode: write a system prompt, choose the settings you care about, and play.

For people who want more control, advanced mode provides a visual canvas. Drag layers into an exact order, including injections at a specific history depth, while seeing character content, lorebooks, summaries, and custom prompts in the same place.

Prompt Trace does not show a pretty diagram of what the app intended to build. It shows the actual result: which layers entered the request, their final order, why a lore entry activated, and how many tokens every source consumed.

System prompt, jailbreak, prefill, author's note, summary prompt, tools prompt, and custom depth injections are all configurable. Prompt presets can be imported and exported in a SillyTavern-compatible format.

Macros such as `{{user}}`, `{{char}}`, `{{if}}`, `{{setvar}}`, `{{roll}}`, and nested blocks are handled by a real parser rather than a pile of regular-expression replacements.

The Service tab makes all 35 built-in AI prompts editable — the summarizer, impersonation, the lore and image helpers, co-author, the regex assistant, and the rest. Service prompt profiles switch the whole set at once; summaries, assistant modes, and co-author resolve through the active profile.

Generation control sits next to it: per-profile text-completion mode, a generation-format library with SillyTavern template import and live preview, a sampler-set library with TextGen import (adaptive-p, banned strings, and llama-server samplers included), plus continue generation and per-send prefill directly in the composer.

---

## Regexes

A SillyTavern-compatible find/replace engine runs live at four hooks: user input, AI output, reasoning, and world info. The Regex Presets tab in the Prompt Manager holds the rules, with a live test pane next to the editor.

Preset profiles bind rules to characters and lorebooks, and `regex_scripts` from SillyTavern cards import directly — arriving disabled until you review them. When a pattern refuses to cooperate, the regex AI assistant can draft it from a plain-language description.

---

## Memory is the brain

Choose how many recent messages the model receives, create multiple manual or AI-generated summaries, and decide separately which summaries enter context.

Automatic compaction generates summaries in the background through a model you choose and can exclude messages that have already been summarized. The interface shows how much context the full history would have consumed and how much was recovered.

Utility models do not have to match the main model. Give the heavy RP call to your favorite model and let a faster, cheaper one handle summaries and trackers.

---

## Chat Add-Ons

The Dice System — fully functional tests right in the chat. Rules are defined by dice scripts: they determine the available tests, the roll formula, modifiers, and who can roll — your character, a character, or both.
Before sending a message, select a test and roll the dice: the result will be attached to the message, appear next to it in the history, and will be transmitted to the model along with your text. Strict tests pre-record success, failure, and mandatory consequences; narrative tests only transmit the rolled results to the model and leave the interpretation to it.
In normal mode, a reroll replaces the previous result, and in immersive mode, additional attempts are governed by script rules: you can keep the best or worst result, override the result, or select a manual attempt. A built-in Fate Die template is available for a quick start, and you can create your own systems in the script editor.

Objective Tracker stores what the character is trying to achieve in this particular chat. A secondary model checks progress in parallel with the main RP call, and current objectives return to context so the character does not forget what it was doing in the first place.

Scene Tracker maintains structured scene state: location, participants, objects, appearance, and the other details models tend to trip over during long play. State belongs to the exact response variant that produced it and is updated by a background model without delaying the character's reply.

---

## Voice

Text-to-speech covers 14 engines: browser-side Kokoro on WebGPU with no server round-trips, edge-tts, and direct cloud APIs — OpenAI-compatible, SiliconFlow, Cartesia, Inworld, LMNT, MiniMax, Volcengine, Deepgram, Azure, Amazon Polly, Google Cloud, xAI Grok Voice, and Mistral Voxtral. Each profile has its own editor with live voice and model discovery, and several engines support cloning a voice from your own audio samples right in the app.

Speech-to-text works with cloud providers, local servers — whisper.cpp, Speaches, Whisperfile, LocalAI, vLLM, and NVIDIA Riva, each with a full setup guide — and an in-browser Whisper lane on WebGPU.

The mic in the chat input takes dictation in append, replace, or auto-send modes, and voice messages record, transcribe, and play back as bubbles.

Narration gives the conversation a voice of its own: a narrator voice per profile with role-aware dual-voice synthesis, text modes (everything, skip the asterisks, or quoted speech only), and an AI mode that annotates the text before synthesis. Segments are cached so re-narrating never re-pays for audio, a per-chat playlist plays through with transport and volume controls, and finished narration lands in a library you can replay or reveal on disk.

---

## Lorebooks

By default, the entry editor shows only what you need to get started quickly: keys and content. Full mode reveals advanced activation settings, position, depth, probability, sticky windows, cooldown, delay, recursion, and the rest of the machinery.

Entries sharing an insertion position can be reordered by dragging. Activated entries appear in Prompt Trace together with the reason each one fired.

If the blank page wins, the built-in AI assistant can write the entry and generate primary or secondary keys separately.

The engine supports AND/OR/NOT logic, probability, delay, cooldown, priority eviction, and recursive scanning where one activated piece of lore helps discover another.

Inclusion groups work the SillyTavern way: entries in a group compete by score, one winner fires per recursion pass, sticky winners keep their seat, and cooldown hands the spotlight to the next candidate. Entries expose the full set of group flags, including the tri-state controls.

Lorebooks can belong to characters, personas, or the global scope. Import and export are compatible with SillyTavern's format.

---

## JavaScript scripts

Vibe Tavern includes a JS script editor with a sandbox and a Janitor AI-compatible API. Scripts can inspect current context state, react to keywords, and add their own layers to the prompt.

The easiest way to think about them is as extremely advanced lorebook entries: when a condition appears, logic runs, state changes, or additional context is attached.

That is useful for random events, trackers, cycles, hidden mechanics, and rolls that remain fixed instead of changing on every regeneration.

You can start from built-in templates, import compatible scripts, or ask the AI assistant to write a foundation from a plain-language description.

---

## Mini-apps

Mini-apps are scriptable scenes that live inside the chat: games, tools, and guided interactions with their own rules and visualization. Dice checks, timers, and persistent state are built in, seats can be driven by the model or bound to real characters, and each app chooses where its roleplay context comes from.

Apps are written in the authoring editor in the Build section and tried immediately in the live playground, with setup forms rendered straight from the app's own schema. Finished apps export and import as `.vtapp.json` files.

Realtime mini-apps go further: rounds run frame-side in the browser kernel with zero server round-trips. Catch/Breakout and a playable Tetris ship built-in.

When a session ends, you can restart with the same settings or change them without leaving the sandbox.

The AI assistant is a pair-programmer for mini-apps: it works in sessions, follows @-mentions with pinned context, watches its own context meter with auto-compaction, and proposes changes as reviewable inline diffs. Assistant profiles carry their own system prompt, skills, tools, and turn budget.

---

## Providers and personas

Provider setup starts with three things: choose a protocol, paste the key, and test the connection. OpenAI-compatible profiles cover OpenRouter, DeepSeek, Groq, xAI, Mistral, and other compatible services; Anthropic, Google, Ollama, and llama.cpp are supported separately. NovelAI is supported natively for text (Kayra, Erato, and the OpenAI-compatible route for Xialong) and as an image-generation backend.

The main settings contain model selection, response size, context, and reasoning controls. Temperature, top-p, stop sequences, and other samplers stay in an advanced section where they do not bother people who do not need them.

Different models in one profile can have different sampler overlays. Favorite models stay pinned for quick switching from chat.

The provider tab counts tokens exactly through backend tokenize endpoints where the provider offers them, auto-detects the model's context size, and includes a one-click preset for LM Studio. Google Interactions is supported as a native provider type, and each chat can pick its own secondary model for summaries.

Personas live in a master–detail modal with explicit activation — you always see which persona is speaking into the chat. Each persona has a name, description, pronouns, and avatar. A vision model can optionally describe the avatar's appearance and inject that description as its own prompt layer. Personas can also have their own lorebooks.

---

## Themes, images, and mobile access

The interface includes six built-in themes: Milk Coffee, Coffee, Mystic Dawn, Mystic Night, Light Lava, and Dark Lava. The set covers light, dark, restrained, and more decorative looks, all switchable from interface settings. The complete interface is available in English, Russian, and Simplified Chinese ([简体中文](./README.zh-cn.md)).

Images can be attached to chat. A vision model describes them for the main model, while the lightbox lets you inspect the original, zoom in, and edit the description when needed.

For phone access, open Mobile Access and scan the QR code. Vibe Tavern runs from the same process over your LAN or Tailscale/VPN, while remote API access is protected by a token.

The mobile version is not the desktop UI shrunk until it becomes a punishment. Small screens get their own bottom sheets, panels, carousels, and touch gestures.

The native Android launcher runs Vibe Tavern locally on supported ARM64 phones and opens the interface in the system browser. See the [Android setup guide](docs/android-setup.md) — [in Russian](docs/android-setup-ru.md), [in Simplified Chinese](docs/android-setup-zh-cn.md).

---

## Quick start

### Windows

Download the installer from [Releases](https://github.com/Noineri/vibe_tavern/releases), run it, and install Vibe Tavern like a regular application.

If you do not want an installation, download the portable archive, extract it, and run `Vibe Tavern.exe`.

### Linux

Download the `.tar.gz` archive from [Releases](https://github.com/Noineri/vibe_tavern/releases), extract it, and run `./vibe-tavern`.

### Docker

```bash
docker compose up -d
```

### Android

Download the native ARM64 launcher APK from [Releases](https://github.com/Noineri/vibe_tavern/releases). See the [Android setup guide](docs/android-setup.md) for installation, operation, updates, and legacy migration — also [in Russian](docs/android-setup-ru.md) and [in Simplified Chinese](docs/android-setup-zh-cn.md).

### Run from source

You need Git and Bun. The exact supported Bun version is pinned in the Dockerfile.

```bash
git clone https://github.com/Noineri/vibe_tavern
cd vibe_tavern
bun install --frozen-lockfile
bun run dev
```

Open the address printed by the application after startup.

---

## Data and backups

Characters, chats, settings, and assets are stored locally:

 - `AppData\Local\VibeTavern` (Windows)
 - `~/.local/share/vibe-tavern` (Linux).

Where that folder is depends on how Vibe Tavern was installed: the ZIP and a portable installation keep it beside the program (`data\`, so the whole folder travels together); the installer's normal variant and npm keep it in the per-user locations above.
**Settings → Data** changes the folder at run time:
- **Move to another folder** — the library is copied to the folder you choose, the switch happens at the next start, and the old folder stays in place until you remove it yourself.
- **Connect another library** — what the folder holds is previewed first; after the restart its chats open on their own, without mixing in the previous collection.
- **Portable copy** — a self-contained copy with the program, to run from a USB drive or another computer; from its first start it is independent of the original.

Before a copy the app checks that the target has enough room, and refuses a folder that is already occupied.
If the folder is on a drive that is not connected, Vibe Tavern does not start on an empty library: it shows a recovery screen that names the missing folder and offers to retry, find the folder, return to the previous library, or start over.
Make a backup under **Settings → Data** before you move your library or update from an earlier version.

To move an install to another machine, or to keep a copy before a risky change, use the app's own backup instead of copying that folder by hand.
**Settings → Data → Create a backup** saves one `.vtbackup` file with the whole install: characters, chats, personas, lorebooks, scripts, presets, and media.
API keys and prompt traces stay out of the file unless you tick them.
A file with API keys holds them in plain text — keep it somewhere safe.
What never travels: this device's provider logins and its mobile access token, the logs, and the model caches the app can download again.

**Settings → Data → Restore** brings a `.vtbackup` file (or a zip of an old data folder) back, in one of two ways:

- **Replace** — the install returns to the state of the backup; what you did after it is not deleted, it moves into the `backups` folder inside the data folder.
  **Settings → Data** shows how much space those earlier installs take and lets you remove the ones you no longer need.
- **Merge** — everything that exists only in the backup is added, identical items stay as they are, and for the items that exist on both sides and differ you make one choice for all: keep the current one, take the backup's, or keep both.
  **Keep both** imports compatible card edits as inactive versions of the same character, leaving the current version active; differences outside the versioned fields may still require a separate character.
  **Keep both** can import each divergent continuation as a new branch at the last verified common message on its own branch, whether it is the main history or an existing fork.
  The current branch stays active, matching ancestors and siblings are not copied again, and incoming descendants follow their imported parent.
  Re-importing an archive does not add another copy of an already imported continuation just because a different branch changed.
  Changing the selected preset or persona, or changing automatic summary settings, does not make a second chat; the current choices stay active.
  Missing swipes on a verified shared assistant message are appended without changing its current answer or the order of its existing swipes.
  When later turns diverge after different responses, each continuation keeps the response it followed.
  If the shared tree cannot be verified or settings or other data cannot safely be combined, **Keep both** keeps separate chats instead.

A replace is prepared while the app runs and applied at the next start, so once you confirm it the app closes by itself.
On Android and in a Docker container with the shipped restart policy it comes back by itself, and the page you confirmed the restore on reloads when the server is ready.
On a computer, start Vibe Tavern again by hand.
A merge applies right away: the interface is blocked while it runs, nothing is restarted, and the page comes back by itself with the result.
The app also saves a copy of the database, themes, skills, and character and persona avatars (thumbnails and originals) once a day at startup and keeps the last few.
These copies include API keys, but not other media or prompt traces.
Restoring one leaves other media in place; automatic copies from older versions restore only what their archive label lists.
Nothing is cleaned up automatically.
If a start has to be refused — a restore could not be completed or undone — Vibe Tavern opens a recovery screen instead, which offers the backups already in the `backups` folder.
When the restore's note is damaged and Vibe Tavern cannot tell whether the replacement of the data began, the same screen also offers to start anyway — after a confirmation — and the Data section then asks you to check your data.
The replace you prepared and its result are shown on the same **Settings → Data** page after the restart; a merge's result is shown there as soon as it lands.

---

## For developers

Vibe Tavern is a single-process Bun monolith: a React SPA, Hono API, and SQLite database run as one application without a separate database server.

Local setup, repository structure, and contribution rules live in [`CONTRIBUTING.md`](./CONTRIBUTING.md). Deeper documentation is available under [`docs/architecture/`](docs/architecture/).

---

## License

[AGPL-3.0](LICENSE)

---

<div align="center">

**[Download](https://github.com/Noineri/vibe_tavern/releases)** ·
**[Report a bug](https://github.com/Noineri/vibe_tavern/issues)** ·
**[Discuss](https://github.com/Noineri/vibe_tavern/discussions)**

Built by AI agents on pure vibes ✨

</div>
