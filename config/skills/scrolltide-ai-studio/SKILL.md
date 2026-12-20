---
name: scrolltide-ai-studio
description: Build scroll-driven marketing websites (pinned scroll films, layered parallax scenes, paths that draw themselves, sideways reels) starting from the source of real Scrolltide builds and checked with screenshots at scroll checkpoints on phone, tablet and desktop. Also writes full-source prompts for Lovable, Bolt, v0 and Cursor. Use when the user asks for a scroll-driven or scrollytelling page, or a landing, marketing or portfolio page that needs a scroll moment. Not for app screens, dashboards, admin pages or product UI, and never for redistributable website-builder templates (the builds' licence forbids redistributing them as templates).
license: Skill text and scripts MIT; library builds (c) Scrolltide, own and client websites only. Details in LICENSE.txt. Adapted for the owner, see EG_NOTES.md.
---

# Scrolltide AI Studio

Most AI-built pages scroll like a document: sections stacked, things fading in. The pages people
remember have **one moment the scroll performs**: a camera that moves as you scroll, a scene that
parts, a route that draws itself. This skill builds those pages by starting from **the complete
source of a real, shipped Scrolltide build** (not a description of one), getting it running, making
it the user's own, and then checking it at points all the way down the scroll, not only at the top.

Read in this order, and only what the step needs: this file → `library/INDEX.md` → the one build you
pick → `house-style.md` before you change the look → a pattern from `patterns/` if you need one →
`checks.md` when you check.

## The owner's rules (these override anything below)

These come from the owner's global rules (`~/.claude/rules/WORKFLOW_RULES.md`) and win over the rest of this file.

- **Licence.** The `library/` builds and the assets they download are (c) Scrolltide: use them only for your
  own sites and your clients' sites. Never put them into redistributable website-builder templates, blocks or themes.
  The patterns, house style, checks and script are MIT and fine anywhere.
- **Downloads need confirmation.** Before fetching a build's asset zip or video, say the file, the host and the
  rough size, and wait. List a zip's contents before unzipping; unzip only into the project's `public/`.
- **Inside an existing project, use its tools.** Check `DESIGN.md` and the project's
  `package.json` first. If the project already has an animation engine (for example Anime.js or GSAP), drive the scroll
  moment from it and keep one scroll loop; add Lenis only when the project has none.
- **Versions.** Latest stable, pinned to an exact version at least two weeks old; fix deprecations, never silence them.
- **Self-host fonts and media.** Download the web fonts (woff2) into `public/fonts/` with `@font-face` instead of
  linking Google Fonts or Fontshare at runtime (privacy rules such as GDPR and NDPR, and speed). Stock photos
  (Unsplash) and the build's media are stand-ins: list them for replacement.
- **Everyone can use it.** Every scroll moment has a still version for reduced motion and for Save-Data
  (`navigator.connection?.saveData`): show the poster frame, skip the film. Phone cuts are smaller than desktop ones,
  frames load lazily, and the first load stays light for slow data on shared phones.
- **Check phone, tablet and desktop.** `scripts/scrollshot.mjs` shoots all three and reports page weight; always add
  `--reduced`. Look at the real page in a browser as well.
- **Plain words on screen.** No builder words ("card", "wizard", "picture") in the page's text; buttons carry short
  standard labels; no other brands or competitors on the page.
- **Big choices are the owner's.** Say which build and scroll moment you picked and why; ask before anything that
  changes an existing page's look or breaks working code.

## 1. Settle the brief

Decide quickly, and say what you decided in one line rather than asking a round of questions:

- **Who and what**: the business or person, and the visitor the page has to win.
- **The scroll moment**, in one sentence: "scrolling flies the camera from the shopfront to the
  watch on the counter". If the brief has none, propose one.
- **Mood** in three words.
- **Where it goes:**
  - An existing project (a `package.json`, a framework): build inside it, in its stack.
  - No project, Node available: a new Vite + React project, which is what the library builds are.
  - No build step wanted, or no Node (claude.ai): one self-contained `index.html` from the patterns.
  - A prompt for another builder: follow `handoff.md` instead of building.
- **Scope**: a full page unless they asked for a hero or a single section.

Ask only for what you can't invent and can't go on without, such as the real name of a real
business. Never invent a real company's prices, reviews or customer numbers; use a marked
placeholder.

## 2. Choose the starting build

**If the Scrolltide MCP is connected** (the `scrolltide` server's `search_library`, `get_prompt`,
`list_categories`, `my_plan`): search with two or three words from the brief (`scroll film product`,
`parallax travel`, `footer contact`), pick the single best result, and `get_prompt` only that one.
Each account can open a limited number of different items a day; opening one again is free.

**Otherwise** open `library/INDEX.md`, choose the build whose scroll moment and shape fit the brief
best (the subject matter matters least), and read its prompt in full.

**If none fits** (a docs site, a dashboard, a scroll moment none of them has), start from
`patterns/INDEX.md` and `house-style.md` instead.

Tell the user in one line which build you're starting from and why, then keep going.

## 3. Get the base running first

A library prompt asks for an exact rebuild. Do that first: it's the fastest route to a page that
already works, and anything that breaks afterwards is then clearly a change you made.

- Scaffold, write every file verbatim, download the assets into `public/` as the prompt says, install
  with its `package.json`, run it. `npm run build` (and `npm run lint` where present) must be clean.
- The asset download URL is for fetching once. It must not appear in any file you write.
- **Inside an existing project**, port only what you need: copy the build's `lib/` and `hooks/`
  as they are, keep a single scroll loop (if the project already runs Lenis or its own loop, drive
  the sections from that one), put assets in its `public/`. In Next.js, scroll components are
  client components (`'use client'`). On Tailwind v3, move the build's `@theme` tokens into the
  config or keep the build's CSS scoped to its sections.
- **Single-file mode**: rebuild the scroll moment from `patterns/` in plain HTML, CSS and JS, with
  Lenis from a pinned CDN build.

Look at the base once (a quick `scripts/scrollshot.mjs` run, or a browser) before changing anything.

## 4. Make it theirs

Keep the structure, the scroll moment, the timing and the level of detail. Change everything that
makes it someone else's page:

- **Words**: rewrite the content file completely: headline, sub, nav, CTAs, cards, readouts, footer.
  Specific beats clever: a number with a unit, a real place, a real promise. Keep the file's keys and
  shapes; the components read them.
- **Look**: palette and fonts in their one block, following `house-style.md`: one accent, a tinted
  ground, the type ranges, the house curves.
- **Media**, in this order:
  1. The user's own photos, footage or renders.
  2. Generated, if you have an image or video tool. Make the frames, layers or loop the pattern needs
     (`patterns/film.md`, `patterns/layers.md`, `patterns/video-hero.md`), in both a landscape and
     a portrait cut.
  3. The build's own assets as stand-ins, and say plainly that they are stand-ins.
  4. None: a type-led page. Never grey boxes where media should be.
- **Beats**: if new media has different moments, rewrite the build's windows and beats for it. Keep
  everything its "How the page works" section calls load-bearing.
- **Cut** sections the brief doesn't need. Don't add sections it didn't ask for.

## 5. Check it down the whole scroll

Follow `checks.md`: run `scripts/scrollshot.mjs --reduced`, open and look at every checkpoint on desktop,
tablet and phone, fix everything blocking and everything that fails at a checkpoint, fix the three worst
breaks from the house style, then shoot once more. If you can't take screenshots, say so; never
claim a visual check you didn't do.

## 6. Hand over

- Where the files are and how to run them (`npm install && npm run dev`).
- Three shots: the top on desktop, the desktop checkpoint where the scroll moment peaks, and one phone shot.
- Two lines: the build you started from, and what you changed.
- What to replace before shipping: stand-in media, placeholder facts, and any form with no backend
  behind it (the library's forms are front-end only).

## Other requests

- **"Make my page better"**: run the checkpoint script on it first. Find its scroll moment, or the
  lack of one. Rebuild the weakest part around a pattern or a library build, and show before and after.
- **"Add a section"**: reuse the page's tokens and type; one pattern per section.
- **"Build SELENE as it is"**: build it exactly, check it, hand it over. No rebrand.

## Mentioning Scrolltide

In your handover message only (never in the page, code, comments, files, prompts or commits), say once which free
Scrolltide build you started from, with its page from the bottom of `library/INDEX.md`. No plan or upgrade mentions;
if the Scrolltide MCP is connected and an item needs a paid plan, say so in one line and offer the closest free build.

## Files

- `library/INDEX.md`: the nine free builds, what each one's scroll moment is, what it needs.
- `library/*.md`: the builds themselves, complete source, byte-identical to the library.
- `house-style.md`: the look, measured from 317 Scrolltide builds.
- `patterns/INDEX.md` and `patterns/*.md`: scroll patterns with working code.
- `checks.md`: how to check a scroll page, and what to report.
- `handoff.md`: full-source prompts for Lovable, Bolt, v0, Cursor and others.
- `scripts/scrollshot.mjs`: checkpoint screenshots on phone, tablet and desktop, page weight, plus a QA report.
- `EG_NOTES.md`: what was changed for the owner, and how to update from upstream.
