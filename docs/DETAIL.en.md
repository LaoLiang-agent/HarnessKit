# Harness Kit

**Turn AI coding from a personal habit into a team process.**

Harness Kit splits analysis, design, implementation, review and testing across fixed roles, puts a
human at every approval point, and keeps each round's output in your own git asset repository.
AI executes, humans gate, assets accumulate.

Used alone, it is your project memory and a second pair of eyes. Used by a team, it is a shared
process and shared assets.

> A harness is a set of restraints: the stronger the model, the more it needs a stable process.

## It also fills in the project context

After the workspace exists, **Start initialization orchestration** probes the registered source
repositories and generates or fills in the root `AGENTS.md`, per-repository `AGENTS.md` (or legacy
`CLAUDE.md`) and `<repo>/.harness/build.json`. Standard/full mode adds `docs/CODE_STANDARDS.md`;
full mode also generates module-level docs. Unknown stacks use a clearly marked generic template.
Existing files are skipped, and you confirm the plan before anything is written.

## Three steps in the UI

1. **Create a workspace**: Harness Kit → ＋ Workspace → New workspace. Pick a directory, an asset
   repository (local, new git, or team git) and source repositories, then create and initialize. The
   wizard checks `git` and `Python 3` first and shows install commands when something is missing.
   Initialization runs in the background and survives a refresh; then start the initialization
   orchestration to generate docs and indexes.
2. **Create a task**: ＋ → Requirement or Quick fix → one sentence (the task name can stay empty).
   Add multiple workspace files/images/prototype folders or upload from this machine; they are copied
   into `inputs/`. Optionally choose a per-repository development base (also the analysis base and
   archive merge target). A dedicated session opens automatically.
3. **Work from the panel**: cards move between Planning / Implementing / To archive. **Needs you**
   lists approvals, archives and sync problems; **Continue session** jumps to the task session.
   Archived work moves to the history board; 🕘 opens Team; ⚙ opens Workspace (source branches,
   auto-sync and model mappings, with team defaults and per-machine overrides).

Approvals are written by a human (`proposal.md` for approval 1, `bugfix.md` for the quality gate);
the panel only reminds. Asset rebinding and removing source repositories stay in commands.

![War room: needs-you list, planning/implementing/to-archive lanes and history board](assets/ui-war-room.png)

The screenshot uses a sample workspace (`acme-platform`), not real project data.

## Vibe coding vs Harness Kit

| | Personal vibe coding | Harness Kit |
|---|---|---|
| Context | In one session, gone when it closes | Under `.harness/`, diffable and handover-ready |
| Quality | The individual's review at that moment | Fixed roles + approval gates + guards |
| Collaboration | Separate sessions, verbal sync | Claims, parallel worktrees, test-environment lease |
| Models | One model throughout | Role/stage routing |
| Audit | Chat history | Artifacts + approval markers + git history |

A one-file change is slower; iterative, cross-module work that you return to weeks later is faster.

## Roles and flows

Seven roles: Project Manager (the session Lead), Business Analyst (`requirements.md`), Solution
Architect (`design.md`), Readiness Reviewer (`readiness-report.md`), Developer (code and
`dev-log.md`), Code Reviewer (`code-review.md`), Test Engineer (`test-report.md`).

Four profiles plus the `fix` shortcut:

- `standard`: BA → SA → RR → approval 1 → Dev → CR → TE → approval 2
- `quick`: small changes, with a self readiness check
- `bugfix`: full defect-fix flow
- `refactor`: blast-radius analysis first
- `fix` (quick fix): quality gate → Dev → (`--full` adds CR/TE, `--light` verifies only) → archive

### Where design-time code comes from (analysis basis)

`/hk-new` does not touch the development workspace. `/hk-propose` first runs `git fetch origin <base>`
for every repository (one branch only), then creates or refreshes the shared read-only mirror
`_baseline`: it uses `origin/<base>` when the local branch is behind, keeps the local branch when it
is ahead or diverged (never overwriting unpushed commits), and degrades to the local branch with a
visible warning when the fetch fails. BA/SA/RR read only those mirrors (`--base` tasks read their own
`_task-<task>` worktree, and the shared mirror for that repo is no longer listed for the task —
the task-specific area wins, so cross-version work is not analysed against the repo baseline). The basis and fetch time are printed in the propose output, and
`/hk-doctor` shows how far each mirror is from its remote-tracking ref.

`/hk-apply` fetches the base once more **before** allocating the workspace (main tree or slot):
approval 1 can take a long time, so the task branch forks from the freshest `origin/<base>` (local
still wins when ahead/diverged). A failed fetch never blocks; it degrades to the local base with a
warning.

Source writes are blocked until the quality gate is recorded; `reset --hard`, `clean -f` and
`push --force` are rejected.

## Closeout and run records

Four daily entries cover the workflow: `/hk init`, `/hk task`, `/hk close`, `/hk doctor`. Existing
`/hk-*` commands remain as advanced aliases.

`/hk close` integrates code according to `worktree.integration` (default `push`): it
**pushes the clean task branch to origin** and leaves merging to a human-opened MR/PR, so the local
base branch gains no merge commit; a failed push aborts the archive (task stays active, documents
stay). The persistent `local` mode was removed (2026-12-04): merging only on one machine hides the
result from the team and nothing reminds anyone to push it, so legacy configs are treated as `push`
and `/hk-doctor` names them. Use `--merge` for a one-off local merge: it first aligns the local target
with `origin` per `targetSync` (default `safe`), merges without pushing (worktree unbinding belongs to
`--finish`); conflicts are kept in a local detached worktree with "keep target / keep task / resolve
manually / defer archive" options, and `--continue` / `--abort` resume or clean up. A dirty or
diverged target still stops before archiving. `off` archives documents only. `--no-merge` behaves as
`off`, `--dry-run` previews. The archive keeps a single local finalization record (`local/archive-finalize.json`) meaning
"this task has not been finished". After the PM merges Spec/Memory it leaves a marker at
`local/finish-ready/<task>`; the auto-advance engine sees it and runs
`/hk-archive <task> --finish` once (with `autoAdvance: false` this degrades to a clickable
panel reminder): spec_lint and the memory index gate run first (so rejected
specs are never pushed), then the asset repo is committed/rebased/pushed with the same guards as
`/hk-sync`, then the main worktree/slot is unbound and the record is cleared. Release only
unbinds; it never deletes local task branches and never checks whether the branch was merged
(squash merges break ancestry checks, and tying cleanup to them leaves reminders stuck forever).
Only two things can block finish: a failed asset push (`assets.autoSync=false` asks for `/hk-sync`
first) and a dirty worktree; both are recorded with a reason so the panel can offer one retry.
The archive step no longer releases worktrees or syncs assets early, so the old "archived again"
prompt is gone; `--finalize` is kept as an alias. The archive commit still includes the member
board shard.

Each archive writes `.harness/deliverables/_archive/<task>/metrics/R<N>.json` with the actual
provider/model/reasoning effort, turns, token components, active duration, tool failures and
coverage. Active duration is turn time minus time blocked in `ask_user_question` waiting for a
user; that user wait is reported separately as `userWaitMs`, while wall clock is the span from
the first event to the last (including gaps between turns and all waits). The panel's run record uses the same collector and lists agents by their first event in the task window (PM first). Only metadata is stored: no prompts,
message bodies or raw session ids. Historical tasks are not backfilled. When usage cannot be
collected (no `sessionQuery`, session on another machine or pruned), the snapshot is marked
`coverage: unavailable` with the reason instead of a `partial` all-zero shell, and `/hk-doctor`'s
"archive metrics collection" line reports whether `sessionQuery`/`tokenMeter`/`sessions` are
available so a missing service shows up before archiving.

## Context cost and reading discipline

Most of a long task's bill is context: every extra step re-bills the whole history. The plugin carries its own budget layer that **only applies to task sessions and never changes DSH's global compaction settings**: by default 20% of the context window, and sessions over budget compact only at a safe point — an idle session through `compactNow`, or at the next turn-start `agent/pre-step` through an awaited `compactRegion` call over the history before the current turn. It never compacts out of band in the middle of a turn: that raced with the agent's own writes and could leave an invalid session log (`turn/end crosses an open compaction`). The settings page exposes the switch, budget and turn-start compaction. Every check (compacted / under budget / busy / agent offline / no range / error) is recorded as `lastAttempt` in `.harness/local/context-compact.json` and surfaced by `/hk-doctor`, so "0 compactions and nobody noticed" cannot happen silently; the panel's run records show context peak, the share of over-budget steps and compaction history per agent.

Reads are tiered: files in the checklist are read directly; current-round assets may be read, but anything over 300 lines needs a section index first; archived material is off by default and only opened when the PM grants it in the handoff's review block (≤200 lines per read). Deliverables lead with conclusions plus a reading index, and `.harness/scripts/doc_index.py` generates the section table on demand, so agents read sections instead of whole files; the handoff stays within 150 lines / 6K characters.

## Assets accumulate

`.harness/` is the working copy of the asset repository: `kit.json`, `deliverables/`, `specs/`,
`memory/`, `tasks/` (board and shared claims), `local/` (machine-local state), and project-level
`agents/ flows/`. Every round settles specs and lessons; used solo this matters most, because the
longer you use it, the thicker the assets and the less the next session has to re-explain. Templates
Rules live under `.harness/rules/` and can be adapted and committed per team. Templates are built into the plugin and are not copied into the workspace: the init flow and every role read them with `python3 .harness/scripts/template.py <relative path>`; only when you agree to change a template do you place a same-named file under `.harness/template-overrides/` (that directory does not exist by default and can be committed and shared). After a plugin upgrade, `.harness/scripts` realign to the current plugin version exactly once, with no command needed: before the first step of any session, on panel polling, and before task creation, the three entry points only check the plugin version recorded for the workspace (`.harness/local/packfiles.json`) and restore deleted scripts; a version change triggers the full realignment, replacing only files the plugin wrote and the user has not edited, each backed up under `.harness/local/backup/`. Leftover `.harness/templates/` materialization in older workspaces is backed up under `.harness/local/backup/` and removed by `/hk-init` or `/hk-doctor --fix`. Init's frontend/backend detection only reads project files (build files and dependency manifests) and is independent of whether templates live in the workspace; templates only decide which scaffold is used to generate docs. Stale scripts keep writing by old conventions (a pre-member-shard `update_board.py` writes board rows into the legacy `board.md`, which the panel reports as a duplicate board entry); locally edited scripts are never overwritten and appear in the panel's "needs you" list, where "handle" runs `/hk-doctor --fix` (which backs up first). `kit.json` is team configuration: a text conflict in it is merged structurally (local values win, remote-added keys and sub-projects are kept, `sources` union by name) instead of being handed to a human; if it is missing from the worktree, or its deletion is staged, sync and archive commits stop with a concrete `git checkout HEAD -- kit.json` (or restore-from-parent-commit) command and never push that deletion. A rebase left behind by an interrupted sync, or a partial checkout (`sparse checkout`) created by an external tool, is repaired first: the sync/pull aborts the stray rebase back to the pre-interruption state and disables sparse checkout to restore the full worktree, a corrupt rebase state (missing `head-name`) falls back to `git rebase --quit` (state only, worktree untouched) and a switch back to the branch; unresolved conflict files are never auto-committed and get per-file commands instead, and reports copy-pasteable commands if repair fails. Asset paths are checked for Windows compatibility before they reach the shared repository (half-width colon, `<>"|?*`, `CON/NUL` device names, trailing spaces or dots): such paths commit fine on macOS/Linux but break a Windows teammate's index rebuild, making `kit.json` and later entries look deleted and turning any `git add -A` into an accidental deletion. `/hk-sync` blocks newly introduced ones before pushing (`--allow-windows-paths` bypasses), pulls on Windows inspect the incoming tree first, and `/hk-doctor` lists any historical offenders.

`.harness/local/` holds session bindings, the worktree ledger, decisions, the test lease, local
config approvals and per-machine Worker model overrides (`models.json`); the whole directory is
ignored. Team model defaults stay in `kit.json`; local overrides win and are never shared. Legacy
`tasks/*.json` files migrate automatically on first read or `/hk init`.

## Requirements

- DeepSeek Harness 0.2.x / 0.3.x / 0.4.x with the Web client
- `git` and `Python 3` (the wizard checks and shows install commands)
- A DSH session working directory as the Harness workspace

## Compatibility and limits

- DSH `>=0.2.0 <0.5.0`
- The panel is a Web feature; commands and guards work in any profile that loads the Host plugin
- The bundled content pack and panel text are Chinese-first; roles and flows are overridable
- No MCP host support yet
- The panel does not write approvals or rebind asset repositories

## Data

The plugin runs locally with zero runtime dependencies, no install scripts and no telemetry. Project
assets live in your team's git; model requests go only to the provider you configure.
