# Workbench TODO

The Canvas checklist tracks work in progress. Other sections record deferred ideas, not features scheduled for implementation.

## Generative Canvas

Work one feature at a time: implement and verify it, then pause for review before starting the next. Do not automatically commit or deploy.

- [x] Document canvas: create, edit, save, reopen, and download Markdown documents.
- [x] AI document editing in the preview, with history and unsaved-edit protection.
- [x] Unified canvas layout and navigation: one focused artifact beside chat, with related work in a header popover instead of switching tool tabs.
- [x] Project files in the preview: chat links, focused editing, AI collaboration, and version recovery for Workbench writes.
- [x] Interactive HTML and visualizations: verified with a tool-enabled direct API in an isolated test.
- [x] Diagrams: visual Excalidraw and Mermaid source/preview, verified with a tool-enabled direct API in an isolated test.
- [x] Spreadsheets and slides: editable Canvas items with XLSX/PPTX import and export.
- [x] Questions and forms: edit questions, save one answer set, export JSON.
- [ ] Images.
  - [x] Open and upload workspace images; crop and annotate into a new PNG copy.
  - [ ] Verify image generation and editing through the configured Hermes provider, including workspace access and opening results.

Completed items are in the development preview, not deployed. Canvas context includes the open Canvas item, project files, and wiki notes; other workspaces provide only their name. Hermes Gateway editing requires the updated Workbench MCP server and has not been verified; file changes made outside Workbench tools do not create Workbench history.

## User-Added Tools

- [ ] Add a way to create and configure user-defined tools.
- [ ] Support adding web tools as well as other custom tools.
- [ ] Allow editing and removing user-added tools.
- [ ] Keep the Workbench's built-in tools read-only and protected from user deletion.

Distinguish built-in tools from user-added tools in the interface. Work out how custom tools are registered with the relevant agent or browser execution path, including permissions and any required credentials.

## Desktop workflow backlog

Goal: answer **what changed, who changed it, and what should I review next** without leaving the conversation. Suggested order, not a release commitment.

### What to borrow

| Reference | Useful pattern | Workbench gap |
| --- | --- | --- |
| [Kilo Desktop](https://kilo.ai/desktop) and [Git workflow](https://kilo.ai/docs/desktop/features/git) | Edit counts in chat, always-visible change tracker, file-to-diff navigation | Projects refreshes the tree, but the change list lives in Source Control. The editor's buffer comparison is not a Git diff. |
| [OpenCode Desktop](https://opencode.ai/desktop) | Parallel session tabs, line comments and browser beside chat | We have Jobs, chat and Run app. Carry the selected change through feedback and verification. |
| [Hermes Desktop](https://hermesagent.com/desktop) and [workspace guide](https://hermesagent.com/docs/user-guide/desktop) | Pinned chats grouped by agent, scoped capabilities, separate machine and inference readiness | Make it clear which session can resume, which tools it can use and where they run. |
| [Kilo source](https://github.com/Kilo-Org/kilo-desktop/tree/main/packages) | Separate Git client and pane layout packages | Share repository state between existing views; don't build another Git screen or replace Canvas. |

### First: see changes as they happen

- [x] **Show one live change count (v0.2.28).** Projects header and Source Control badge share local status. Refresh after saves, restores, reported Hermes writes and turn completion, plus five-second visible-tab polling and manual retry. No automatic fetch.
- [x] **Mark files in place.** Give tree rows and the open file a trailing `M`, `A`, `D`, `R` or `?` with a readable status label. Roll unique changed paths up to collapsed folders. Add a **Changed only** filter that preserves expansion. Keep deleted paths reviewable and show both names for renames. Scope to the owning repo/worktree, not the whole workspace.
- [x] **Summarize confirmed Hermes writes (v0.2.28).** Group touched paths per turn. Show line counts only for a single reported write with a complete patch. Link project files to current Git changes, not a historical snapshot.
- [x] **Open a unified Git diff beside chat (v0.2.28).** Entry points: chat file links, tree markers, Changed only and Source Control filenames. Switch staged/unstaged comparisons, open the file or return to the list without toggling selection.
- [ ] **Verify with live Hermes** using the milestone below. Automated browser tests used simulated provider events.
- [ ] **Complete turn-level review.** Capture before/after versions for net totals across repeated writes, distinguish unattributed workspace changes and open the precise edited line in Projects.

First milestone check: start with a user-modified file, have the agent edit another twice and create a third. Without refreshing, see three changed paths in Git but only two in the reply. Follow one to its diff and back without losing a draft. Repeat with an external edit, a stopped turn and a worker in a separate worktree.

### Next: review, correct and verify

- [ ] **Label the comparison.** Reuse the project diff editor. Distinguish **This turn** (captured versions only), **Unstaged** (index vs disk), **Staged** (HEAD vs index) and the existing unsaved buffer comparison. A partially staged file belongs in both Git groups. Offer split/unified view, next/previous change and explicit binary, oversized and unavailable states.
- [ ] **Send line feedback to chat.** Select a range or hunk, choose **Ask for revision**, and add a removable path, line range and snippet to the composer. Let the user batch comments and inspect exactly what will be sent. Flag outdated anchors after edits instead of silently attaching different lines.
- [ ] **Review the exact commit.** Put Stage/Unstage next to the relevant diff. Show the staged list and patch above the commit message, separate from unstaged edits. Recheck the reviewed state before committing; refresh and ask again if it changed. Keep sensitive-file warnings and push confirmation separate.
- [ ] **Verify without losing the diff.** Open the existing terminal or Run app from review, showing the target folder and branch. Return to the same hunk. Offer selected test output as chat context. Never present a base-project preview as proof of a worker change; explain when a worktree cannot be previewed.
- [ ] **Recover a bad turn selectively.** Start with versioned Workbench writes. Preview the reverse diff, let the user choose files, and block restoration over newer edits or unsaved buffers. Show which external changes lack history. Reopening a transcript must never rewind files.

### Later: manage concurrent work

- [ ] **Surface work that needs attention.** Add a compact **Needs you** group above running sessions for approvals, unanswered questions, failures and worker patches ready for review. Show project, agent and reason; jump straight to the pending action. Clear it on resolution, not merely on viewing.
- [ ] **Make switching sessions predictable.** Pin active chats by project and agent. Restore each draft, attachments, selected file and review position independently. Distinguish **Resume live session** from **Open transcript**; never imply a saved copy reconnects a running process.
- [ ] **Explain the active agent's capabilities.** Expand the provider label to show execution host, workspace, model readiness, enabled tools and approval scope. Link unavailable capabilities to the relevant settings. Distinguish an unreachable host from a connected host with no usable model.
- [ ] **Follow a worker patch through delivery.** From Jobs, open the branch against its named base using the same review controls. Show the existing local merge and publish paths separately. After publishing, link the PR/MR and show its last known status with explicit refresh.

### Visual and interaction rules

Follow [DESIGN.md](DESIGN.md): dark surfaces, Inter labels, monospace for code, muted parent paths and a fixed right edge for counts. Use soft purple for additions, pink for removals and amber for conflicts, always paired with signs, icons or text. Keep the selected row distinct from file status. Prefer one quiet summary over a toast per write.

Keep chat anchored and reuse the focused Canvas pane. On narrow screens use a unified diff and a single **Back to chat** action. Make row actions keyboard and touch accessible, preserve visible focus, and announce the completed change summary once rather than every refresh.

### Desktop look and feel: one session, two panes

- [x] **v0.2.28:** Compact activity rows and grouped file links, repository/branch beside the composer, scoped inline approvals with a Terminal reminder and decision acknowledgement, and Files / Changes / Terminal navigation.

Use the [Kilo Desktop demo](https://kilo.ai/desktop) as a layout reference, not a new theme. Borrow the app inside the demo, not its playback controls or five-step marketing timeline. Apply these details as the corresponding workflows above are built.

- [ ] **Keep the frame steady.** Put `Project › Session` at top left and Git actions at top right. Start near a 55/45 chat-to-work split with a draggable divider. Align the pane headers, use a narrow gutter, subtle borders and slightly raised active controls. Keep a new chat sparse: one project-specific prompt, not a grid of cards.
- [ ] **Reopen charts and tables** from activity rows without adding a permanent tab for every Canvas item.
- [ ] **Polish diff reading.** Add line numbers and per-file totals. Distinguish current Git counts from turn-specific counts.
- [ ] **Finish composer context.** Show the actual execution location separately from the viewed repository, and session cost only when known.
- [ ] **Keep delivery status in the header.** Pair change totals with a compact **Commit** menu for commit, push and PR/MR creation. Explain disabled actions. Offer editable drafts from the reviewed diff, keep remote actions explicit, and show progress, failure or the resulting PR link in the same spot.

Visual check: walk through new chat → analysis output → two edits → command approval → review. The composer and pane boundaries stay put, the edit rows match their diffs, and switching to Terminal and back preserves the selected hunk. Only the pending decision should demand attention.

### Carry the same feel beyond coding

Reuse the interaction, not necessarily the split screen: keep the current task visible, summarize activity in a row and open the result where the user is already working. Give the main action a predictable spot at the right of the header. Keep secondary actions in a labeled menu, but never hide unsaved work, failures or pending decisions.

- [ ] **Jobs: start with one worker's progress.** Keep the board visible when space permits. In job details, show `Worker › Attempt` above a short sequence of actions with elapsed time or outcome aligned right. Open logs, output or a patch from its row. Returning should restore the same lane, card and attempt, even after a retry.
- [ ] **Canvas: make revisions easy to follow.** A chat row like `Updated budget.xlsx · 3 cells` should open the affected sheet and selection when known. For a document, jump to the edited section. Keep the item title, save state and History in the same positions across formats. Don't replace the user's active draft when a new result arrives.
- [ ] **Wiki: move between reading and asking.** Keep the page breadcrumb and View/Edit switch steady. Select a passage, choose **Ask about selection**, and show a removable page reference and excerpt in chat. Return to the same heading and preserve any unsaved edits.
- [ ] **Agent Workbench: browse without losing context.** Use compact rows for skills, memory and tools, with the name first and source or availability at the right. Open details in place, distinguish read-only from editable items, and retain the filter and selection after saving.
- [ ] **Usage & cost: reveal detail on demand.** Lead with the current time range and totals. Keep activity rows easy to scan with aligned model, duration and cost. Expand one request for its breakdown without resetting filters; distinguish unavailable cost from zero.

Try Jobs first: follow a worker from running to waiting for approval to completed output. Check that progress doesn't move the controls, the pending action stands out without relying on color, and closing detail returns to the same place on desktop and mobile.

## External Git Repositories

Goal: make a project portable to and from an external Git host so the VM is not the only place it exists.

Baseline: [Projects and Source Control](spatial-workbench/src/help/pages/projects.md) already cover initialization, clone, host accounts, status, staging, commits, clean-tree branch switching, history, fast-forward pull and push. The original checklist below mixes partial and outstanding requirements; verify remaining gaps before rebuilding anything. See [Desktop workflow backlog](#desktop-workflow-backlog) for the review experience.

### Project setup and connection

- [ ] Support connecting an existing local project to a remote, cloning a remote project into the workspace, and initializing a new local project for a remote.
- [ ] Accept standard Git remote URLs for GitHub, GitLab, Forgejo, and other Git-compatible hosts; show the repository URL, provider/host, default remote, and selected branch.
- [ ] Validate remote reachability and repository identity before changing project state. Explain whether a remote is empty, already contains commits, or has unrelated history, and provide a deliberate path for each case.
- [ ] Keep repository configuration per project. Disconnecting a remote must not delete local files or Git history.

### Authentication and safety

- [ ] Support public read access without credentials and authenticated access for private repositories and pushes. Design for HTTPS tokens first and assess SSH-key support without requiring credentials to be embedded in remote URLs.
- [ ] Keep credentials write-only and server-side, scoped to the Workbench instance or project as appropriate. Never return secrets to the browser, save them in Git config/URLs, expose them in process arguments, or include them in logs/errors. Show credential-set status and offer explicit replacement/removal.
- [ ] Run Git operations with bounded timeouts/output and validated project paths/remotes. Reject unsafe protocols and local/host paths unless explicitly supported; protect against hooks, submodules, symlinks, and repository-controlled configuration executing code or escaping the selected project.
- [ ] Before publishing, review the exact outgoing commits and file changes, including untracked files. Warn on likely credentials/private data and provide ignore/exclude controls; require explicit confirmation before the first publish and each push.

### Daily workflow

- [ ] Show current branch, remote/upstream, clean/modified/untracked state, ahead/behind counts, last fetch/push, and actionable Git errors in Projects.
- [ ] Support creating and switching branches, inspecting diffs, staging/unstaging selected files, writing commit messages, and creating local commits. Preserve the current workspace editor and file-conflict checks.
- [ ] Support explicit fetch and push. Offer pull by fast-forward when safe, and a clear merge/rebase choice when histories diverge. Never force-push or overwrite local edits by default.
- [ ] Provide a conflict-resolution flow that identifies affected files, preserves the pre-sync state, presents base/local/remote content, and requires the user to resolve and confirm before completing the merge/rebase. Do not silently discard uncommitted work.
- [ ] Make network sync user-initiated and visible. Background workers/jobs may edit local worktrees and use the existing review/local-merge flow, but must never push, pull, or change remotes without a separate explicit user action.

### Portability and recovery

- [ ] Make it straightforward to verify that the latest intended commit reached the remote and to recover the project on another machine by cloning it there.
- [ ] Provide a portable export path (for example, Git bundle or archive) for cases where a remote is unavailable or the user wants a local copy outside the VM.
- [ ] Keep local project files and history after push or disconnect. If offering removal of a VM copy later, require a separate explicit action after verifying a recoverable remote/export and explain what will be deleted.
- [ ] Document remote setup, credential handling, publish/pull behavior, conflict recovery, and migration off the VM.

### Delivery and acceptance

- [ ] Deliver in stages: (1) status + remote connection and clone, (2) reviewed local commits + authenticated push, (3) fetch/fast-forward and conflict-safe pull, (4) branch management and portability export/recovery.
- [ ] Add backend contract tests for path/remote validation, secret redaction, timeouts, stale previews, dirty trees, failed auth/network operations, and non-destructive sync; add frontend tests for review/confirm/error/conflict states.
- [ ] Verify with local bare remotes and isolated test repositories, including a public-read simulation, authenticated push, divergent histories, interrupted operations, and projects containing likely secrets. Do not test against or mutate a live user repository without explicit authorization.
- [ ] Preserve worker worktrees, local merge behavior, and projects that are not connected to a remote. Do not deploy or publish the feature without separate authorization.

## Deferred Font Update

Recorded October 30, 2026; explicitly deferred by the maintainer.

- [ ] Replace the legacy Liberation Sans asset with a verified appropriately licensed release, preserve its notices, and check existing Excalidraw scenes, text layout, and exports before shipping the replacement. See [the license review](THIRD_PARTY_NOTICES.md) for the current file's provenance and outstanding review items. Do not mark the overall review approved merely because this work is deferred.

## Further Ideas

Add more deferred requests here as they come up.