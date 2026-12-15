---
name: ci
description: Improve how work gets done. Review recurring friction and successful shortcuts across a hub or one project, diagnose a current process mid-session, or investigate a named workflow. Use for continuous improvement, not build pipeline troubleshooting.
argument-hint: "[topic or process]"
---

# Continuous improvement

Choose the scope from the request. Keep this usable with no IDE, extra toolkit or transcript access.
Read the project's brain guide and honor its policies. Use file links when presenting records.

- **Fresh session, no argument.** Run `reinstall-brain ci list --json`. A hub includes its own
  records and local spokes. Report missing sources. Surface up to three well-supported improvements,
  ordered by likely benefit and effort. Give a concrete example or source for each. Zero is fine.
- **Mid-session, no argument.** Remember the task, last confirmed result, active owners and next
  action. Identify where the person intervened, an approach failed, or a useful shortcut worked.
  Check similar records. Give the best change for next time and return to the task at the saved step.
- **Named topic.** Start with `reinstall-brain ci search "topic" --json`. Search related terms
  separately. Trace one representative case, test alternate explanations and show how to verify
  the proposed change. For tool capabilities, check the installed version and current primary docs.

## Evidence and judgment

Use `reinstall-brain ci stats --json` for counts. Compare actual examples, not just totals.
Read available relevant transcript excerpts on demand in the original project. If unavailable,
say what evidence is missing and use records, handoffs, commits and checks. Never invent incidents
or attribute an observation to a model unless verified. Keep private material in its source repo.
Do not commit transcripts, secrets, sensitive examples, private conversation links or machine paths.

Ask first whether the step can disappear, then whether existing capabilities cover it. In T3,
consider a button for repeated commands or a workflow for branching sequences. Give a portable
alternative and describe the benefit. Never create an automation or change configuration on the
strength of an observation alone. Separate estimates from evidence. Skip already solved items
and dismissed ideas unless new facts change the judgment.

## Quiet capture and follow-through

In the originating repo search locally before writing. Capture only reusable corrections,
repeated friction, opportunities and successful shortcuts. Use a short shared topic key and a
stable, opaque event identifier unique to the incident, such as a hash of the run and step.
Reuse it across retries, worktrees and related reports. The author follows project conventions.

```sh
reinstall-brain ci search "preview" --local --json
reinstall-brain ci observe "Reuse the preview server" --key preview-reuse --event run42-step3 \
  --kind success --evidence "Reusing the listener avoided a second build." --author "agent (for owner)"
reinstall-brain ci set ID proposed --reason "Repeated on two independent runs" --author "agent (for owner)"
```

Supply known details only. See `reinstall-brain ci --help` for environment, model, skill and
execution fields. Give counts only when observed, including real zeroes. Use one event per run
outcome for routing. Preserve the CLI's printed file path for the normal project commit.
A status change needs an explanation. Use observing, proposed, accepted, implemented or dismissed.
Reopen explicitly only with new evidence. An accepted change may become a linked task by agreement.
Record the outcome and proof after implementation. Keep unrelated work moving.
