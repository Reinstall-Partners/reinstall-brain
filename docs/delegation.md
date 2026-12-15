# Delegating a unit of work

Orchestrate, swarm and cross-model share [one policy](../tools/delegate.mjs). The lead checks claims and permissions before handing off. It keeps the brief, reads returned evidence and records verification. A routing decision alone proves nothing about the result.

## Choose a route

Use the local skill path. This example only selects a route. Replace the sample catalog with the current host's offered combinations, in preference order.

```sh
reinstall-brain ci stats --json | node ~/.reinstall-brain/skills/swarm/route.mjs '{"host":"standalone","lead":"codex","provider":"claude","work":"standard","catalog":[{"provider":"claude","model":"sonnet","efforts":["low","medium"]}]}' --ci
```

Omit the pipe and `--ci` to skip historical evidence. Work classes are tiny, mechanical, standard and design. Use `pin` for an explicit provider, account alias, model or effort. Set `highReason` to the unresolved problem for high and supply `ownerEffort` for explicit higher levels. Record unknown served values as null. Set `failure:"infrastructure"` with the previous pair to preserve an interrupted assignment. Never substitute for a missing named participant.

Use `reinstall-brain sub ladder` and current usage readings for account order and capacity. Mark known exhausted entries `capacity:false`, disabled providers `enabled:false` and signed-out accounts `authenticated:false`. Omit unavailable combinations. Never pass credentials. An absent measurement does not establish success. Antigravity CLI supports only its current default account here.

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

The optional recommendation compares the same work class, provider and effort among available models. At least two models need three complete, distinct outcomes each. A unique best fraction of verified outcomes without intervention or rework informs selection. Ties and sparse evidence retain defaults. The result includes counts. Explicit pins, named models and infrastructure resumes bypass learning.
