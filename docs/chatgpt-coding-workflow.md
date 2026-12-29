# ChatGPT Coding Workflow

Kontrol brings a Codex-style coding-agent loop to ChatGPT and other MCP hosts:
inspect the repo, follow local instructions, make scoped edits, run
verification, and show the user what changed.

## Open One Workspace

ChatGPT should call `open_workspace` once for a project folder:

```json
{
  "path": "~/work/my-project"
}
```

The result includes a `workspaceId`. All later file, search, edit, show-changes,
and shell calls should reuse that same `workspaceId`.

Do not reopen the same folder unless:

- the `workspaceId` is rejected as unknown
- the user switches to another folder
- the user switches between checkout and worktree mode
- the user explicitly asks to reopen

## Checkout Mode

Checkout mode is the default. Kontrol opens the actual directory:

```json
{
  "path": "~/work/my-project"
}
```

Use this when the user wants ChatGPT to work in the current checkout.

## Worktree Mode

Use worktree mode for isolated parallel work:

```json
{
  "path": "~/work/my-project",
  "mode": "worktree"
}
```

Managed worktrees are created under:

```text
~/.kontrol/worktrees
```

Worktree mode requires a Git repository with at least one commit. It starts from
`HEAD` unless `baseRef` is provided.

Uncommitted source checkout changes are not copied into the managed worktree.
Kontrol reports when the source checkout was dirty so the model can decide how
to proceed with the user.

## Project Instructions

When a workspace opens, Kontrol loads root-level instruction files:

- `AGENTS.md`
- `AGENTS.MD`
- `CLAUDE.md`
- `CLAUDE.MD`

Nested instruction files are returned as `availableAgentsFiles`. The model
should read the relevant nested file before working under that directory.

This keeps instructions explicit and inspectable instead of silently injecting
new context during later tool calls.

## Skills

Skills are enabled by default for coding-agent workflows.

Kontrol discovers standard Agent Skills from:

- `~/.agents/skills`
- project `.agents/skills`
- `~/.kontrol/skills`

It also keeps compatibility with:

- `KONTROL_AGENT_DIR/skills`, defaulting to `~/.codex/skills`
- additional paths from `KONTROL_SKILL_PATHS`

Legacy project paths such as `.pi/skills` can be added through `KONTROL_SKILL_PATHS` when needed.

When `open_workspace` returns matching skills, the model should read the
advertised `SKILL.md` before following that skill.

Skill paths may be outside the workspace. Kontrol only permits reading:

- advertised `SKILL.md` files
- files under a skill directory after that skill's `SKILL.md` has been read

Set `KONTROL_SKILLS=0` to hide skills from workspace output.

## Tool Names

Kontrol exposes these tool names:

- `open_workspace`
- `read`
- `write`
- `edit`
- `bash`

By default, Kontrol also runs in `KONTROL_TOOL_MODE=minimal`, so dedicated
`grep`, `glob`, and `ls` tools are hidden. Use `bash` with command-line tools
such as `rg`, `find`, and `ls` for search and directory inspection.

Use `KONTROL_TOOL_MODE=full` to restore dedicated search and directory tools.

The experimental Codex-style surface is enabled with
`KONTROL_TOOL_MODE=codex`. It exposes:

- `open_workspace`
- `read`
- `apply_patch`
- `exec_command`
- `write_stdin`

Review and code-edit requests are handled directly through the opened workspace
by the WebUI model. ACP delegation is optional bounded assistance: discover
agents first, dispatch only a currently healthy dispatchable worker, and use the
direct workspace as the fallback when assistance is unavailable. The WebUI
remains the reviewer and approval authority. Ordinary non-Git directories are
valid checkout workspaces; managed worktrees are the Git-only mode.

In this mode, the structured read-only tools `read`, `grep`, `glob`, and `ls`
remain available for inspection. `exec_command` returns a process session ID
when a command is still running after its yield window. Use `write_stdin` to
poll it, send input, resize a PTY, or send Ctrl-C. Set `tty: true` only for
commands that need a terminal.

## Direct, Delegated, and Review-Bound Work

Ordinary inspection, review and edits stay in the opened workspace. Do not
start a supervised mission for a normal review. If you choose bounded optional
ACP assistance, discover currently dispatchable worker peers first; use
direct workspace work when no suitable worker is available. The host remains
responsible for verification.

- `agent_completion` observes the worker's terminal result; worker completion
  does not grant reviewer approval.
- `reviewer_approval_required` (including the WebUI alias) requires a reviewer
  to approve the exact submission, review epoch and snapshot. Supervised
  missions are review-bound; workers cannot approve their own results.

## Paginate Read-Only Inspection

For `read`, pass the returned `nextOffset` as `offset`. If returned, pass
`nextColumn` as `column` too: a byte-bounded page can stop within an oversized
line. `returnedLines` counts completed source lines, not advisory instructions
or a partial line. Compare `contentSha256` on each page and restart from the
first page if it changes. In an automated cloud reviewer view, redaction is
applied before paging, so coordinates refer to the projected text. The hash
still describes the complete original snapshot, not the rendered page.
For bounded `grep`, `glob`, and `ls`, narrow the scope when output is truncated.

## Show Changes

By default, `KONTROL_WIDGETS=changes`.

In that mode, Kontrol attaches widget UI to `open_workspace` and exposes the
aggregate `show_changes` tool. Use `KONTROL_WIDGETS=full` when routine file,
edit, and shell tools should also expose widget cards, or `KONTROL_WIDGETS=off`
to disable widget UI.

## Shell Use

The shell tool is for commands that belong in a terminal:

- tests
- builds
- git inspection
- package scripts
- environment checks

File writes should go through the edit/write tools rather than shell
redirection, heredocs, `tee`, `sed -i`, or generated scripts.
