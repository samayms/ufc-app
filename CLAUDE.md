@AGENTS.md

## Claude Code only

`mechanic` and `implementer` work in their own worktrees. After merging one, list
its worktree for the owner to remove. Cherry-picked commits look unmerged to
cleanup tools, so these do not disappear on their own.

## Calling Codex

Only for an independent review, or when the owner asks. Always name the model
and effort, and close stdin or it can hang at startup:

```bash
codex exec -m gpt-6.2-sol -c model_reasoning_effort="high" -s read-only "<task>" < /dev/null
```

For work that edits files, use `-s workspace-write`, with `gpt-6-luna` for
repetitive edits. Codex has no network access in either mode.
