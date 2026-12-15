# Models and reasoning levels

Model names change every few months. This list is the starting point for the question in Step 1,
not the truth: **probe** a model before a real run.

## Reasoning levels

Use only levels supported by the selected model and host. The shared route accepts: `low`, `medium`, `high`, `xhigh`, `max`.

| Provider | CLI | Model flag | Reasoning flag |
|---|---|---|---|
| Antigravity | `agy --input-format stream-json --output-format stream-json` | `--model <id>` | `--effort <level>` |
| Anthropic | `claude -p` | `--model <id>` | `--effort <level>` |
| OpenAI | `codex exec` | `-m <id>` | `-c model_reasoning_effort=<level>` |

Higher levels think longer and use more of a plan's limits; give every participant in a `compete`
run the same level unless the point of the run is to compare levels.

## Known models (December 2026)

Claude models are given as aliases, which Claude Code resolves to the latest public version on the Anthropic API, so this list never needs a version bump. `peer.mjs` records `resolved_model` when known. Multiple entries in `usage_models` alone leave the primary model unknown. OpenAI names are still explicit ids.

| Provider | Model (Claude: alias) | Notes |
|---|---|---|
| Anthropic | `fable` | Strongest on design, front-end and vision leaderboards in late 2026 |
| Anthropic | `opus` | Strong generalist |
| Anthropic | `sonnet` | Faster, cheaper |
| Anthropic | `haiku` | Fastest; good as a cheap judge or extractor |
| OpenAI | `gpt-6.2-astra` | OpenAI's top model; on a ChatGPT sign-in, needs a plan whose Codex catalog includes it |
| OpenAI | `gpt-6.2-sol` | Cheaper, faster |
| OpenAI | `gpt-6-luna` | Small; the only Codex model on free and low plans |

Image generation has no model flag: an OpenAI participant asked for an image (`$imagegen` in its
prompt) uses the plan's image model (gpt-image-2 in late 2026). Claude has no image model.

## Headless leads

A lead needs permission to read the installed skill and run the local peer launcher.
Project skill links may resolve outside the workspace. For Antigravity, add the resolved
skill directory and Brain docs with session-only `--add-dir` flags when needed. Grant only
the commands required for the brief through session settings. A denied action can leave
an empty response even when the stream reports SUCCESS. Check the worker receipt,
exit status and actual output before reporting success. Keep these permissions local to
the test. Do not relax global settings or disable approval checks.

## Probe

In T3 inspect the host catalog. Never launch a CLI probe there. Standalone, list Gemini options with `agy models`. The peer uses the [headless stream protocol](https://antigravity.google/docs/cli/headless/) and checks the terminal result. Probe the selected effort when needed, using a fresh scratch directory per attempt:

```bash
node scripts/peer.mjs --provider openai --model gpt-6.2-astra --effort low \
  --prompt "Reply with exactly: ok" --out /tmp/probe-openai
node scripts/peer.mjs --provider anthropic --model fable --effort low \
  --prompt "Reply with exactly: ok" --out /tmp/probe-anthropic
```

Exit 0 and `ok` in `output.md` means the model is usable. Otherwise `run.json` and `log.txt` say why
(sign-in expired, model not in the account's catalog).

**Listing what an account can use:** Codex keeps the models its sign-in can see in
`~/.codex/models_cache.json` (refreshed on each run while signed in). Claude Code takes the aliases `fable`, `opus`, `sonnet`, `haiku` (use these; a full id pins a version).
