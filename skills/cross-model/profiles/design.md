# Profile: design

Visual design work on a page, a product screen or a set of illustrations: reviewing what exists
(layout, type, colour, spacing, motion, illustration), proposing what to change, and making the
images. Claude, Codex and Antigravity/Gemini can review when the selected model can inspect the inputs.
Verify image generation separately. Use the shared routing procedure for each role and keep identity metadata out of judging inputs.

## Inputs (capture them once, share them with every participant)

1. **Stills and motion** with `scripts/capture.mjs` from a scratch folder that has Puppeteer
   (`npm i -D puppeteer`), against a local or preview URL, never the owner's shared browser:
   ```bash
   node <skill>/scripts/capture.mjs --url http://localhost:8080 --out <run>/inputs \
     --sections "main > section" --motion <run>/motion.json
   ```
   Stills are full pages at 390, 768, 1280 and 1920 plus one shot per section at 1280 and 390,
   all with reduced motion on so nothing is caught mid-animation. Motion: list every animation and
   scroll effect in `motion.json` (load sequences, scroll-driven effects, reveals, menus, toggles,
   sticky headers, media players) at a desktop and a phone width. Each gets a labelled frame strip
   (what the models judge), its timing data, and a WebM for people. Headless by default; `--headed`
   when a headless render differs (video, some GPU effects).
2. **Illustrations**: each one alone, plus a contact sheet of the set on the page's background, so
   cohesion can be judged at a glance.
3. **The facts a reviewer can't see**: colour and type tokens (from the CSS), the brand's essentials,
   the audience, what is still a placeholder, and every settled decision and rejected idea with its
   reason. A review that re-proposes what the owner already turned down wastes the owner's time.

## The brief (template)

```markdown
# Design review: <what>

## Audience and goal
<who will look at this, what they should come away believing, what would impress them>

## Inputs
<paths: stills, section shots, motion strips + timing, illustrations, contact sheet>
Read every image before writing anything.

## Brand and tokens
<colours, type, voice: short>

## Settled (do not reopen without a stated reason)
<decisions and rejected ideas, verbatim, each with why>

## Placeholders (don't critique)
<…>

## What to return
Your output must match the schema you were given. Rank findings by impact for the audience.
Every fix specific enough to build (values, CSS, layout, asset). Kinds: polish, structure, copy,
motion, illustration, accessibility, performance. Copy changes only as findings, never rewritten
wholesale. For motion, judge each effect from its strip and timing: polished or gimmick, timing
and easing, consistency, jank or layout shift, reduced motion. For illustrations: a cohesion
verdict, a style spec every image must follow, keep or redo for each, keep/refine/redraw for the
set, and a full image prompt for each redo.
```

Schema: `schemas/design-review.schema.json` (pass it with `--schema`). Participants may drive a
browser themselves (`--allow-bash` for Claude) to look closer or try a variant, in a scratch copy
only.

## Roles for `team`

| Role | Does | Usually |
|---|---|---|
| reviewer | the review above | the model with the best design judgement (Claude in late 2026) |
| illustrator | draws each redo from its prompt and the style spec | OpenAI (it has the image model) |
| judge | checks each image against the spec, rejects or sends back with notes | the reviewer's model, or a second reviewer |
| builder | implements picked changes | the lead session itself, not a participant |

Order: reviewer → (owner picks) → illustrator ⇄ judge (at most two rounds per image) → owner picks →
builder.

## Making images

- The illustrator is an OpenAI participant asked for images with `$imagegen` in its prompt, run with
  `--sandbox write --collect-images <run>/illustrator/raw`. Images land under
  `~/.codex/generated_images/`; `--collect-images` copies the new ones out. One image per run keeps
  the mapping from prompt to file plain.
- **Ask for dark ink on plain off-white paper, never "transparent background".** Built-in image
  generation drops transparency whenever a reference image is attached, and some models reject it.
  Make the transparency locally:
  ```bash
  python3 <skill>/scripts/ink.py raw.png final.png --ink '#1f4d4a' --trim
  python3 <skill>/scripts/ink.py --check final.png
  ```
  `ink.py` turns the paper clear and the line work into one ink colour, keeping its darkness as
  alpha, so hatching survives on any background. Tune `--black`/`--white` when faint lines vanish
  or the paper leaves a haze.
- Reference images (the strongest existing illustrations) keep a set consistent: attach two or
  three with `--image`.
- Image generation uses a ChatGPT plan's limits 3-5x faster than text; a batch of 30 can take more
  than one 5-hour window. With an API key instead (`codex login --with-api-key`) it bills per image.

## After

- Each participant's review stays in its folder. The lead merges what the owner picks into one
  ranked list, each item naming which participant raised it.
- The owner's verdict on a `compete` run (which review helped more, and why) goes in the brain as
  an insight tagged `cross-model` and `design`.
