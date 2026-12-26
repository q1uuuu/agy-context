---
name: agy-task-loop
description: >-
  Project-scoped multi-agent task orchestration loop using agy-context's local
  SQLite DAG board (`orch_poll`, `orch_decompose`, `orch_update`, `orch_comment`,
  `orch_assign_subagent`) and zero-token `orch-watch.mjs` wakeup.
---

# Agy Task Loop (Multi-Agent Orchestrator)

Use this workflow for PRDs, cross-module features, or parallelizable work tracked on **Context Inspector → 编排看板** (`.agents/agy-orchestrator/tasks.sqlite`).

> Skip orchestration for single-file bugfixes, log/SQL queries, or quick Q&A — handle those directly in chat.

## 1. Clarify (`grill-me`) & Confirm Plan

Before calling `orch_decompose` or spawning subagents (unless the user explicitly opts out):
1. Call `orch_poll` to inspect board `mode`, active/pending tasks, and `productSummary`.
2. Run a concise `grill-me` (use `ask_question` with recommended options first), confirming only what is not already settled:
   - **Branch & isolation**: target Git branch and whether coding subagents use `Workspace: "branch"` or direct edits.
     - **Branch safety rule**: Prefer updating local `master`/`main` first (`git switch master && git pull --ff-only origin master` or `git pull`) and cutting the new branch from that local trunk (`git switch -c <new-branch> master`). Only if branching directly from a remote ref (`origin/*`), pass `--no-track`. Immediately verify via `git branch -vv` that upstream is NOT `origin/master`/`origin/main` (run `git branch --unset-upstream` if bound), and push new branches with `git push -u origin HEAD`.
   - **Subagent model**: which model coding subagents should use for development (e.g., `inherit` to match the coordinator, `Gemini Helium (High)` / `Gemini Hydrogen (High)` for faster/cost-efficient execution, `Gemini Carbon (High)` / `Gemini Neon (High)` for complex reasoning, or per-task tiering by complexity). Record the confirmed choice in each task's `modelHint` and pass it via `invoke_subagent(Model)`.
   - **Tests**: whether unit tests are needed (default to skipping test classes for small/low-risk changes).
   - **Ambiguities**: unresolved design, interaction, or acceptance gaps.
3. Present a crisp Plan with the proposed Epic and atomic tasks (`scope`, `modelHint`, `dependsOn`, `verificationCmd` / `acceptanceCriteria`, `size`, `isUi`) and wait for confirmation.

## 2. Decompose (`orch_decompose`)

Once approved, create the Epic and subtasks with the confirmed `planMd`:
- Each atomic task requires `verificationCmd` or `acceptanceCriteria` and non-overlapping `scope` prefixes (omit test paths when tests are skipped; tasks with empty `scope` are scheduled exclusively to prevent write collisions).
- Set `modelHint` on each task according to the confirmed subagent model selection, `size` (`small | medium | large`; `large` and `migration` run serially), and `dependsOn` (cycles are rejected automatically).
- Set `isUi: true` for UI tasks to auto-split into `[设计] -> [实现]` (downstream tasks can reference `<tempId>` for `[实现]`, or `<tempId>:design` to start in parallel once design completes). All `dependsOn` IDs are strictly validated against existing/batch tasks.
- Check `warnings` returned by `orch_decompose` (empty or overlapping `scope`) and refine if unintended.

## 3. Dispatch Subagents

Call `orch_poll` and inspect `zombies`, `epicsReadyToClose`, and `parallelBatch`:
- If `zombies` is non-empty, inspect whether the interrupted subagent can be resumed (`send_message`) or requeued/re-dispatched.
- For each task in `parallelBatch`:
  1. If `needsEscalation` is `true` (task exceeded `maxReviewRounds` without passing), stop retrying on the same subagent — report the repeated failure and ask the user whether to upgrade the model or have the coordinator take over.
  2. If `lastRejectComment` is present and an existing `subagentId` is still alive, prefer resuming that subagent via `send_message` with the rejection feedback (and move the task back to `in_progress`) rather than spawning a duplicate session.
  3. Otherwise launch via `invoke_subagent` using the confirmed workspace mode (`branch` for parallel edits, `inherit` for read-only work or direct edits) and the confirmed `Model` (matching the task's `modelHint`, or `'inherit'` if inheriting the coordinator's model). Inject `upstreamContext` (completed dependencies' scopes & walkthrough summaries) into the subagent brief, instruct it to stay strictly within `scope`, respect the test decision, run a lightweight self-check (e.g., compile, syntax check, or lint), and return a concise Markdown walkthrough.
  4. Immediately bind the session via `orch_assign_subagent({ taskId, subagentId, role, modelHint, worktreeBranch, startRunning: true })` so live telemetry appears on the board.

## 4. Coordinator Review & Acceptance

Every time a subagent finishes and returns (including after fix rounds), the coordinator **MUST** perform a full review — never move a task to `review`/`done` blindly on subagent reply:
1. Inspect the subagent's actual diff and modified files rather than relying only on the subagent's self-report. Verify all edited paths stay strictly within declared `scope` **before** integrating; for `Workspace: "branch"`, always integrate/merge the scoped changes **before** terminating/cleaning up the subagent (`manage_subagents`), as killing a subagent deletes its branched workspace.
2. Perform a focused **Code Review** covering correctness, regressions, edge cases, adherence to declared `scope` and test decisions, verification output, and code cleanliness (flag redundant or over-defensive bloat), then run final verification.
3. **If any issues are found, output concrete issues & actionable fix suggestions**:
   - Structure each finding with severity (`Blocking` / `Major` / `Minor`), exact file/location, concrete problem description, and an actionable fix suggestion.
   - Record the review issues & suggestions on the task board via `orch_comment({ taskId, kind: "review", verdict: "changes_requested", author: "coordinator", body: ... })`.
   - **Retry circuit-breaker**: if a task fails coordinator review for **2–3 consecutive rounds**, stop looping on the same subagent; present the unresolved issues & suggestions to the user and ask whether to upgrade the subagent model (e.g. Helium → Neon/Carbon) or let the coordinator fix it directly.
   - Otherwise, send the structured issues & fix suggestions to the subagent via `send_message` to fix and re-verify, then re-review when it returns. For blocking design/requirement issues, present the issues & suggestions directly to the user for confirmation before proceeding.
4. Once review passes and verification succeeds:
   - Optionally log a pass record via `orch_comment({ taskId, kind: "review", verdict: "pass", author: "coordinator", body: ... })` (recommended after multi-round fixes).
   - Call `orch_update`:
     - `status: "done"` (when all child tasks of an Epic reach `done`, the engine automatically closes the parent Epic and syncs linked `product.yaml` status)
     - `changedFiles`: list of modified relative file paths for automated `outOfScopeFiles` verification
     - `walkthroughMd`: summary of changes, verification output, and **Coordinator Review result** (pass conclusion, any issues caught & resolved during review, and non-blocking suggestions/caveats if any).
     - `followups`: optional `0–3` items only when genuinely valuable (omit or `[]` instead of padding).

## 5. Supervised Approval & Zero-Token Wait (`orch-watch.mjs`)

- Never poll `orch_poll` in a loop.
- In **`supervised` mode**, `orch_update(status: "done")` holds tasks in `review` with locked `scope` until the user approves or rejects on the dashboard.
- While waiting for user approval or rejection, run the installed plugin watcher script via `run_command`:
  - Windows (PowerShell): `node "$env:USERPROFILE\.gemini\config\plugins\agy-context\scripts\orch-watch.mjs" --workspace "<workspaceRoot>" --since-rev <version> --timeout 300`
  - macOS / Linux: `node "$HOME/.gemini/config/plugins/agy-context/scripts/orch-watch.mjs" --workspace "<workspaceRoot>" --since-rev <version> --timeout 300`
- Once woken:
  - If `{ "changed": false, "timeout": true }`, call `orch_poll` once, summarize pending `review` tasks for the user, and pause instead of re-spawning infinite watchers.
  - Otherwise call `orch_poll`: continue downstream tasks on approval, or read `lastRejectComment` and message/re-dispatch the subagent to fix on rejection.
