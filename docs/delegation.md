# Delegating a unit of work

Orchestrate, swarm and cross-model share [one policy](../tools/delegate.mjs). The lead checks claims and permissions before handing off. It keeps the brief, reads returned evidence and records verification. A routing decision alone proves nothing about the result.

## Choose a route

Run `rb workers` to inspect connected subscriptions, or `rb workers --json` for the normalized inventory, active assignments and recent results. `--fresh` requests a new reading. A stale Codex session is a fallback when app-server is unavailable. Antigravity groups may have different limits. T3 identity and usage freshness are separate. A verified login can still have stale limits.

## Set your model policy

Routing can follow one JSON file you own: which model families may do which kind of work, at which efforts, and where a provider is restricted. Without the file, routing behaves as before.

```sh
rb workers config init      # copies examples/workers.json to ~/.config/reinstall-brain/workers.json
rb workers config validate  # checks it and names the field that is wrong
rb workers config           # shows what routing reads
```

The file lives at `$REINSTALL_BRAIN_CONFIG_DIR/workers.json` (default `~/.config/reinstall-brain/workers.json`); `REINSTALL_BRAIN_WORKERS_CONFIG` points at another path. It is read on every decision, so edits apply at once. Unknown keys are errors, so a typo cannot silently do nothing.

- `models`: one entry per family word in the model id (`opus`, `astra`, `neon`). A model not listed is never used. Each entry has a `tier` (`best`, `better`, `good`, `utility`) and the `work` it may serve: `tiny`, `mechanical`, `standard`, `backend`, `narrow-backend`, `design`, `strategy`. Optional `efforts` limits a model's efforts, and `ceiling` is the percentage of that model's own usage window at which it stops being offered (Fable's weekly allowance is read from its own window, not the account's).
- Hard work prefers higher tiers; `mechanical` and `tiny` prefer plainer ones. Models of equal tier go in the order they are listed, so list your first choice first. Capacity still counts: a model near its limit gives way to the next.
- `latest`: when true (the default), only the highest version of each family across all accounts and providers is offered (`gpt-6.3-astra` over `gpt-6.2-astra`). Set false to allow older versions.
- `efforts`: the efforts tried per work class, first preferred. `default` covers any class not named. Only low and medium can be automatic. High effort still needs a named unresolved problem, and anything above it needs your direction, whatever the file says.
- `providers`: `onlyModelPrefixes` restricts a provider to model ids with those prefixes. `{"antigravity":{"onlyModelPrefixes":["gemini"]}}` keeps Claude and GPT offered through Antigravity out of routing.

### Reading live capacity

`rb workers --json` separates provider `availability` from pool `quota.status`. A signed-in provider can be over its ceiling. The quota summary includes outstanding reservations and lists family restrictions in `quota.scoped`. It describes headroom before a new job. Use `rb workers explain -` with the host catalog for a specific assignment, including its estimate, effort and work restrictions.

On a cache hit Brain checks the last 256 KiB of the newest local Codex rollout for a newer rate-limit event. A hit triggers a fresh app-server read on demand. No listener runs between commands. If the event is absent or outside that tail, the usual one-minute cache applies. A rollout alone never establishes fresh capacity.

Claude weekly model limits apply only to the matching family. Set `models.<family>.ceiling` to cap a family below the shared threshold. A configured ceiling requires a fresh scoped reading with a future reset. Family resets trigger a refresh independently of shared windows.

Pins must satisfy the policy. Fable needs a fresh reading with a future reset. Strategy follows the same capacity scoring as other work across both shared and Fable windows. Both shared and Fable limits include pending work. With the example's 60% ceiling and a four-point estimate, a reading of 56% sends strategy to Astra.

Use `work: "narrow-backend"` when the brief specifies a single backend change, the approach and a pass/fail check. For example, reject an empty identifier with an agreed error code and check the response. Choosing a validation strategy across endpoints stays `backend`. The lead supplies this label. If no family lists `narrow-backend`, Brain uses the policy's existing `backend` rules. Once a family lists it, only families explicitly listed for that class qualify.

### Plan budgets

With a policy installed, Brain gives a larger plan more weight alongside work fit, usage and reset times. Each doubling adds four points to the score. No weight bypasses a quota ceiling. `rb workers` shows the weights and `rb workers explain -` shows how they apply. These are scheduling estimates, not guaranteed token counts or spending limits.

Brain reads the current Claude Max multiplier from the local account profile and the Codex plan from usage metadata. Claude Pro has weight 1, Max uses its multiplier, and Codex Plus, Pro Lite and Pro have weights 2, 10 and 20. Unknown tiers get no score adjustment. Changes apply when the provider refreshes its tier information.

Antigravity reports percentages without a plan name. Gemini starts at 4. Brain compares the median estimated work per weekly percentage point in the first three measurable batches with the latest three, bounded to weights 1–20. Concurrent workers count together. Failed batches, stale readings, resets and zero changes do not count. This needs six samples, can lag a plan change and may reflect workload mix or other use of the account. The history stays in the local worker ledger.

## Match T3 subscriptions

Run `rb workers sync` to inspect local instances and confirm any ambiguous matching aliases. Press Enter to leave a choice unmapped. Scripts can use `rb workers sync --json` for a noninteractive check, then `rb workers sync INSTANCE ACCOUNT` with one of the offered aliases. An account with a different login cannot be confirmed.

Brain reads local T3 provider settings from `~/.t3/userdata` (override with `REINSTALL_BRAIN_T3_DIR`). It checks usage permission, the configured home and current subscription identity. For personal Antigravity OAuth it compares the profile and local CLI login when the host uses the shared login. A separate profile token, unsupported credential override or missing identity leaves capacity unknown. Brain stores aliases and opaque fingerprints in the local worker ledger. It never writes T3 settings or changes a login.

Startup warms these readings. Meter refreshes them every minute. Each local T3 preview and reservation checks the mapping again. A login or profile change invalidates the prior confirmation. Running assignments retain the account recorded at launch. Press `s` in meter for per-instance status. Mark a linked machine with `remote:true` so it cannot borrow local usage.

Open **Worker preferences** in `rb subs` or use these commands. Settings live under the user's Brain config directory, outside project repos. Installation and upgrades use the existing Brain setup. No migration or separate service is required.

```sh
rb workers preferences
rb workers preferences set '{"mode":"balanced","stacks":{"review":[{"provider":"claude","model":"sonnet","effort":"medium"}]}}'
rb workers preferences undo
rb workers preferences set '{"learning":false}'
```

Setting stacks replaces all explicit stacks. Use exact host model names. Add `pin:true` for a required choice or `disabled:true` to exclude one. Stack keys resolve from role:work to role, work, then default. Modes are balanced, quality, conserve and use-up. `preferences reset` restores defaults. The existing subscription ladder breaks ties between accounts.

Supply the complete permitted catalog with current sign-in, tools and isolation constraints. This preview makes no reservation.

```sh
rb workers explain '{"host":"standalone","lead":"codex","role":"review","work":"standard","catalog":[{"provider":"claude","account":"default","model":"sonnet","efforts":["low","medium"]},{"provider":"codex","account":"default","model":"example","efforts":["medium"]}]}'
```

Use `rb workers reserve -` with JSON on stdin for a real assignment. Include brain, ref and owner for attribution. T3 accepts the host's `capabilities` object instead of catalog, and discovers local mappings automatically. A locally checked instance takes precedence over caller-supplied account hints. An unmapped instance has unknown capacity. Never pass tokens, prompts or full provider logs. For project restrictions pass allowedProviders, requiredTools and allowed adapters. Only list authenticated standalone routes. Use pin for explicit choices and previous with failure infrastructure for exact resumes.

The result contains the chosen adapter, reason and alternatives. Start only a returned worker. Record the reservation ID privately, then use:

```sh
rb workers start ID '{"handle":"host-handle"}'
rb workers renew ID
rb workers finish ID '{"state":"completed","served":{"provider":"claude","model":"sonnet","effort":"medium"},"verified":true,"interventions":0,"rework":0}'
```

Use the observed values only. Finish confirmed cancelled, failed or unstarted attempts with those states. A quota failure refreshes usage. Check host evidence for an uncertain worker before renewing or finishing it. A served mismatch suspends the affected pool. Correct the binding and use `rb workers resume POOL` only after confirming it. Missing or stale quota is penalized. A known ceiling blocks dispatch. The default estimates are one percentage point for mechanical work, four for design and strategy, and two otherwise. An observed increase can reduce outstanding estimates once per pool. They are approximate when other sessions consume the same quota.

Press `s` in meter for live details, or use `rb meter plan:001 --once --detail`. Unscoped views aggregate workers. The registry retains the last 500 terminal receipts. Use `rb workers --json` to inspect failures and suspended pools.

Set `native:true` only when the host can serve the selected model and effort natively. Mark other candidates `native:false`. Supply `adapters` to restrict available paths, or `allowed:false` when delegation is unavailable. Set `isolated`, `background` or `userSettings` when the assignment requires them. Host instructions always win.

- Inline work stays with the lead. A blocked assignment returns a reason. Continue independent items.
- Native work uses the lead's own host tool with the chosen pair and a bounded brief.
- In T3, read orchestrator_capabilities according to host rules. Add the reported provider instance ID as `instanceId` and exact effort option key as `effortOption` per model. For delegate_task pass the returned args plus task and title. Let T3 manage isolation and cancellation. Follow its next instruction. Never substitute a CLI for an unavailable T3 delegate.
- Standalone CLI work uses [peer.mjs](../skills/cross-model/scripts/peer.mjs) with the chosen provider, model, effort, account and a fresh output folder. Use a separate checkout for isolated edits. Cancel by signalling just the peer process. Timeouts and cancellation fail the attempt. Keep logs and receipts private.

## Learn from evidence

Use the same event ID when updating or reimporting a result. Include the worker receipt's actual model and effort only when known. For a comparable attempt, record the acceptance outcome, actual intervention count and rework count. Use existing meter or task evidence and omit unavailable fields. Example for a known outcome:

```sh
reinstall-brain ci observe "Routine edits" --key edits --event run-a-unit-1 --kind success --evidence "Acceptance tests passed on first attempt" --author "agent (for owner)" --work mechanical --provider claude --model sonnet --effort low --verified true --interventions 0 --rework 0
```

Worker selection updates learned rankings on the first reservation of a new day with changed evidence. It compares the same role and work across providers. Repeated automatic selection has no weight of its own. Record deliberate or override only for real user choices. Verified results with intervention and rework counts, comparable elapsed time and attributable usage inform ranking. Recent evidence matters more. Three comparable outcomes per candidate or repeated deliberate choices can change a ranking. Pins remain fixed. The legacy route.mjs --ci command still accepts project CI evidence for within-provider model comparisons.
