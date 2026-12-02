# Git automation security plan

**Status: NOT READY.** Do not install or release this work as an automation-off guarantee until OFF is verified end to end across legacy worker and panel dispatches. This work starts locally on `fix/xakki-security` at `33f402bffa9e81ecd9d74b28960d9dfcd2e937b4`.

## Policy and ownership

- Each automation surface has an independent process-wide default that starts OFF. A workspace can explicitly select On, Off, or Inherit. Workspace On enables that surface even when its global default is OFF; workspace Off disables it even when its global default is ON. There is no master veto. Legacy profiles must not migrate to enabled; invalid policy fails closed.
- Key workspace policy to an identity created by Orca, not a repository path, branch, Git common directory, or last selected repository. Use separate workspace inherit/on/off choices and inherited timer settings. All nested repositories use the initiating workspace's policy. Unresolved workspace identity disables automation; do not use network discovery to resolve it. Existing nested discovery is bounded and needs a later milestone.
- Scope panels to their initiating workspace. Graph tabs may optionally be pinned to an explicit target. Automation must never guess a repository or use `lastRepo` as a fallback. Explicit Git operations and merge flows remain available.
- Do not use network on mere open, focus, or panel return. No implicit SSH or authentication discovery. Provide explicit manual buttons on each affected surface when its automation is OFF. Repository PR/MR queries must not share an implicit account-inbox fetch; inbox requests require an explicitly selected origin and account.

## Independent controls

- Background refresh controls: Git panel status, status bar, Overview, project PR/MR, and Overview PR.
- Account inbox, with explicit origin and account selection, and a separate notification control.
- CI summary, Overview CI, pipelines, details, and live log independently.
- Follow workspace, reopen graph, SSH discovery, and SSH status independently.
- Configure automation intervals, start delays, freshness, retry and backoff separately from animations, UI debounce, and transport limits. Check current policy and scoped ownership before dispatch and retry; cancel scheduling and ignore stale results when ownership or policy changes.

## Optional focus refresh

Default OFF. When enabled, perform a deduplicated one-shot read of only the selected local repository using known refs, by default after 500 ms with at least 15 s between reads. No repository scan, mutation, file discovery, remote discovery, or network. Drop late results when selection, ownership, or policy changes. Use native window activation only if confirmed; otherwise use panel return and label the trigger accurately.

## Milestones

1. Establish a fail-closed process policy and wire one real local status or background dispatch path to it. Verify the default denial and allowed path offline without involving real credentials or external services. Treat unconverted dispatches as out of coverage.
2. Bind durable settings and all automatic targets to Orca workspace identity, propagate it through nested repositories, and wire surface controls, timers, manual buttons, panel scoping and optional pinned graph tabs. Verify focus behavior using deterministic local fixtures.
3. Gate legacy worker and panel dispatches, including retries, timers, follow/reopen and SSH discovery/status. Split repository PR/MR, account inbox/notifications and independently controlled CI flows. Preserve explicitly invoked Git and merge flows.
4. Prove OFF end to end across all dispatches, with no external attempts at activation, open, focus, restart, or unresolved scope; verify independent enabled and manual paths with offline fakes before readiness is reconsidered. Installation, deployment and real SSH/API checks are outside the current authorization.

## Checkpoint 2: branch status bar only

- `statusBarAutomationDefault` defaults to OFF. The retired preview keys (`automationEnabled`, `statusBarAutomation`) are ignored. Worker commands persist On, Off, or Inherit for the currently focused native workspace; supplied command arguments never select a workspace. Missing IDs and path-bearing legacy IDs cannot schedule automation or persist an override.
- Global interval and start delay are independently configurable. Each workspace can inherit these values or pin a copy of the current values. Invalid stored settings fail closed. Changing a global default while the timer is stopped requires switching workspaces or restarting the worker; workspace commands reapply the policy immediately.
- The automatic path reads only the branch reported by Orca's [`workspace.readContext`](https://github.com/stablyai/orca/blob/4eb988cba10d7835ef9af19c6db1dc76b1c483cc/docs/reference/plugin-host-api.md#workspacereadcontext) and uses the documented `workspace.changed` event envelope to discard stale results. It never calls `workspace.list`: Orca's implementation invokes its managed-worktree catalog across hosts. Explicit **Git: Refresh branch status now** still reads symbolic `HEAD` in exactly one local `workspace.list` record matching the current native ID. The existing explicit Open Git Control command is unchanged.
- Offline tests cover both directions of workspace override, simulated restart with the same private store, timing inheritance, rejected identities and malformed settings, and explicit local Git dispatch. There was no running Orca UI verification.
- Nested repositories, focus one-shot, the other per-surface controls, and legacy worker and panel dispatches were outside this checkpoint.

## Checkpoint 3A: temporary holds on legacy worker dispatches

- Account inbox: no startup timer, interval, or delayed consent retry. **Check MR/PR now** remains explicit and updates its status-bar item; it no longer posts the event that would force a second fresh fetch in the Reviews panel. The panel retains its own refresh. Re-enable automatic polling only after explicit origin/account selection and independent notification policy, with repository PR/MR queries separated from inbox queries.
- Repo Overview: its worker status poll is unscheduled until the initiating workspace and local-only discovery boundary are established. Explicit Overview remains available.
- Graph follow/reopen: the workspace event no longer reaches legacy graph resolution. `keepGraphOpen` is retained but ignored; old `true` values must not become an opt-in. Explicit Open Git Control is unchanged. Re-enable automatic following and reopening only with independent workspace-scoped controls and an exact target.
- **NOT READY:** panel-initiated refresh, CI, SSH and other dispatches are not covered by these worker holds. There are no enabled automatic paths for these three held surfaces yet.

## Checkpoint 3B: panel PR/MR and CI holds

- Panel startup, generic Git refresh, periodic timers, and opening or rerendering Reviews, Pipelines and Repo Overview no longer initiate PR/MR or CI reads. Previously loaded data can still render. Use the independent manual controls for PR/MR, the merge queue, CI summary, Overview CI and pipelines; explicitly selecting a pipeline or job can still read its details or log.
- Pipeline list, details and logs no longer passively poll. Retry/cancel and an explicitly queued merge retain their operation-specific verification. Repository Overview's existing repository discovery and Git status/focus, remote-host discovery and SSH dispatches are outside this checkpoint.
- The offline panel seam executes selected source functions and captures their Orca bridge calls. It does not exercise browser bootstrapping, DOM layout or live Orca behavior.
- **NOT READY:** enabled automation awaits workspace scope and separate project PR/MR, inbox, CI surface, freshness and polling policies. Manual legacy PR/MR still uses the existing worker query and enrichment; this checkpoint is not a PR/MR/account-inbox split or an end-to-end OFF guarantee.

## Checkpoint 3C: panel Git state and SSH discovery holds

- Mount renders a known document/pinned target and cached header state, or manual selection/Refresh when there is no target. Sidebar mount does not use a previous repository as a guess. No automatic workspace follow, status timer, focus refresh, or visibility-triggered Git read. Graph visibility, language and pending-navigation IPC are local bookkeeping; an existing explicit operation may still verify its effects.
- The repository picker and Servers UI display cached SSH projects. `servers.cached` reads worker memory and plugin storage, not host inventory, SSH configuration or transport. Only the explicit scan lane starts discovery; progress after Rescan reads the cache while the sheet remains open. Overview needs its own explicit Refresh and no longer starts server scans for missing/stale entries.
- Explicit unpinned Refresh and picker resolution still use legacy workspace lookup, which may inspect known remote workspaces. Explicit Overview may read Git status on known remote repositories; explicit SSH selection, Rescan/add and selected Git/CI/merge operations retain their transport. These are not verified as local-only flows.
- **NOT READY:** optional focus one-shot requires a reliable Orca workspace ID bound to exactly the selected local repository and known refs, no workspace enumeration or repository discovery, no mutation or transport, and cancellation on ownership/policy changes. Then add the default-OFF control, 500 ms start delay, 15 s minimum spacing, deduplication and rejection of late results. Use the actual panel-return trigger unless native window activation is confirmed.

## Checkpoint 4A: optional panel-return HEAD snapshot

- Defaults to OFF. Workspace On/Off/Inherit overrides the global default. The independently configurable defaults are a 500 ms delay and 15 s minimum spacing. This is a return to the visible/focused panel as reported by its DOM, not a native application-window activation event.
- After opting in, use explicit Git Refresh once in that panel. The worker admits only an exact canonical path matching one `local` record for the currently focused native workspace ID. That explicit admission may use `workspace.list`; the return path never calls it. The worker holds one in-memory binding for the last admitted panel and current workspace, revoked on workspace change. Another panel, workspace or worker session requires its own explicit Refresh.
- Return reads the one regular `.git/HEAD` file through Linux directory descriptors (`/proc/self/fd`). Only direct `.git` directories on the admitted local filesystem types (ext, XFS, Btrfs, tmpfs) are supported. Gitfiles/linked worktrees, redirects, unsupported filesystems/platforms, unknown identity and unmatched targets fail closed. There is no Git command, repository config read, object or ref discovery, SSH/API, filesystem scan, or mutation on return. The result is a separate branch/detached-HEAD marker; working-tree state, ahead/behind, conflicts and ref targets are not refreshed.
- Duplicate returns coalesce; ownership, policy and timing are rechecked before and after the read, and a panel that loses focus throws away pending results. **NOT READY:** this is not full local Git status, workspace follow, nested scope support, or complete automation policy coverage. Offline checks use real local HEAD reads and mocked Orca context; live Orca behavior is not verified.

## Checkpoint 4B: explicit project PR/MR separate from the account inbox

- Reviews and Overview have an explicit **Refresh project PR / MR** control. It verifies the local worktree root, uses the current branch's configured upstream remote or `origin` only when no upstream is configured, and requires one unambiguous GitHub.com URL. Explicit merged pagination uses the same project's `/pulls` endpoint. No account search, other workspace enumeration, provider discovery, host fallback, redirects, CI or permission enrichment runs in the project lane.
- The project lane uses the existing HTTP client with the GitHub CLI token for exactly `github.com`; the API origin is fixed to `https://api.github.com`. Unsupported upstreams fail with an explicit error and never fall back to `origin` or the inbox. GitLab, Bitbucket, GitHub Enterprise and SSH-hosted checkouts still use the separately labeled manual **Refresh account inbox** lane, whose existing discovery/enrichment remains unchanged. Explicit review details, approve and merge stay available.
- **NOT READY:** no read automation was re-enabled. Project support beyond local GitHub.com, explicit account/provider selection for any future inbox automation, and the remaining end-to-end OFF proof are still open. Offline tests mock the HTTP provider and account token command; no live credentials or transport were exercised.

## Checkpoint 4C: one enabled project Reviews poll

- Global default OFF, with native workspace On/Off/Inherit and configurable start delay/interval (15 s / 180 s by default). To arm it, enable the policy, explicitly use Git Refresh to admit the local workspace, then use **Refresh project PR / MR** in the visible Reviews view. Browsing, Overview refresh and Account inbox do not arm it. This reuses the supported Linux/direct `.git` admission from checkpoint 4A without requiring its HEAD-snapshot policy to be enabled.
- After a successful manual project read, the worker pins the active panel, native workspace, repository, normalized GitHub.com project and a fingerprint of the host-specific credential in memory. An opaque session ticket is required, not a panel enable flag. Before obtaining the credential and before HTTPS dispatch, recheck native ownership, the admitted binding and current policy; a different credential stops the session without sending it. No repository/catalog discovery, SSH, account search, CI, or redirects on the automatic path.
- Hide/blur, tab/scope/repository changes, or policy revocation stop the session and suppress late results. Re-arm with a manual project refresh. Transport errors stop rather than triggering automated retries. **NOT READY:** Overview, inbox/account selection, CI and other surface policies are not enabled by this checkpoint. No live Orca or GitHub was exercised.

## Checkpoint 4D: explicit repositories in a native local folder workspace

- **Find workspace repositories** is a manual action, with no startup/open/focus scan. The worker matches `workspace.readContext`'s stable ID to exactly one local folder in a complete `workspace.list` result. Orca may consult its catalog on this explicit action; no plugin SSH/host enumeration or Git process is used by this lane. The chooser never infers an owner from path, branch or the last repository.
- On supported Linux local filesystems, the descriptor-anchored walk follows real visible directories on the same mount, including below an outer `.git`. Only a direct `.git` directory with a regular `HEAD` is recognized. Directory symlinks, hidden dirs, Gitfiles and other mounts are not followed. The bounds are depth 12, 1,024 directories, 12,000 entries, 128 repositories and a 2.5 s traversal budget checked between asynchronous reads. Partial results show reasons; they are not an inventory of all unknown repositories.
- Selection rechecks the native workspace, directory ownership and inode, and repository marker. The worker keeps one scan ticket in memory; changing workspace or starting another scan supersedes it. The panel retains the precise workspace origin separately from the path; selecting alone does not run Git. An explicit Refresh revalidates the selection. Existing unscoped manual paths remain separate.
- **NOT READY:** this checkpoint does not extend automatic HEAD or project PR admission to nested targets. The next seam is to replace the exact-root-only test in `panelReturn.admit` with revalidation of the selected workspace ticket and contained local directory, preserving the existing panel, credential and target checks. Linux/direct `.git` is the current supported subset; there was no live Orca test.

## Checkpoint 4E: local nested repositories inherit their workspace policy

- After explicit scoped discovery and selection, **Git Refresh** can admit the selected nested repository for the existing HEAD and project Reviews automation paths. The worker verifies the scan ticket, selected directory/marker, initiating native workspace, canonical root, mount and inode against the open directory descriptor. It binds that proof to the selected panel. A supplied scope that fails validation never falls back to direct-root admission.
- Return and Reviews polling revalidate only the pinned directory chain and native context; they never enumerate workspaces, rescan, or infer a target from focus. A workspace switch, a superseded scan ticket or a replaced directory revokes the existing authorization. Equivalent paths in different workspaces use the respective workspace's policy. Direct-root admission is unchanged.
- Project Reviews still requires its own opt-in and a successful explicit GitHub.com project refresh in the active Reviews view. The existing pinned provider/project, branch, credential and pre-transport gates remain. HEAD remains a read of `.git/HEAD`, not a Git status refresh.
- **NOT READY:** Linux, supported local mounts and direct `.git` directories only. No expansion to linked worktrees, remote providers, inbox, Overview or CI; no live Orca or GitHub validation.

## Checkpoint 5A: isolated GitHub.com CI summary

- After explicit **Git Refresh**, **Refresh scoped CI summary** uses the admitted local workspace and selected repository, including supported nested selections. The old manual **Refresh CI** and pipeline operations remain available. Scoped results are timestamped snapshots, not pipeline data.
- Global default is OFF; workspace On/Off/Inherit and timing are independent of Reviews. Only the explicit summary action with positive policy can create a session. The panel stops scheduling on blur, hide or selection change. The worker rechecks scope, local HEAD, settings and credential before dispatch; it does not rediscover repositories or remotes from the timer.
- The explicit action confirms the GitHub.com account with `/user` and pins the credential fingerprint and project. A successful explicit refresh sends three GETs; each eligible automatic sample sends two GETs (combined commit status and latest check runs for the exact SHA), with no redirects, retries, or pagination. Incomplete samples are rejected.
- **NOT READY:** GitHub.com only, with the local admission limits from 4E. Pipeline list, jobs, live logs and Overview CI stay manual; Reviews and inbox are independent. No live Orca, API or SSH validation.

## Checkpoint 5B: workspace Automation settings

- Git Control exposes one Automation sheet for the focused native workspace ID: branch status bar, HEAD on panel return, project PRs and CI summary. Each has On/Off/Inherit and independent timing overrides. Blank timings inherit the corresponding Orca manifest setting. The sheet shows both effective value/source and global default; it neither persists settings nor dispatches Git, SSH or HTTP when opened.
- The UI and existing commands use the same per-workspace storage keys and guard used by the running processes. Existing modes (including legacy string Off) and branch timing records are read without a write-on-open migration. Save requires matching native focus, strictly bounded values and storage readback; it revokes only the edited process's active schedule or session. Project PR and CI need their explicit refresh again after a settings change.
- **NOT READY:** only implemented processes have controls. Offline worker and panel fixtures cover inherited fields, old Off values, rejected settings and stale scope, failed readback, and revocation before HTTP. Native Orca remains unverified.

## Checkpoint 5C: scoped GitHub.com Pipelines list

- In a supported admitted local workspace, **Refresh scoped Pipelines list** reads up to 50 workflow runs for the exact selected project and HEAD SHA. The legacy manual list for all providers remains separate. Only a successful explicit scoped refresh with independently enabled Pipelines policy can arm the active Pipelines view; opening it just displays a cached snapshot if available.
- Pipelines list has its own global OFF default, workspace On/Off/Inherit and inherited timing fields in Automation. It reuses the scoped session and CI account verification. The local ref and SHA, workspace, panel, effective timings and pinned credential are fenced; timer reads do not discover repositories or remotes. The panel discards late results after blur or selection change.
- The explicit request uses two fixed-origin GETs: account confirmation and one filtered workflow-run list. An eligible poll uses one fixed-origin GET, with no redirects, pagination or retry. Details, live logs, Overview, Reviews and CI summary are outside the authorization.
- **NOT READY:** currently GitHub.com and supported admitted local repositories only; no live Orca or provider validation.

## Checkpoint 5D: scoped GitHub.com workflow run details and jobs

- Selecting a row in the scoped Pipelines list opens a read-only details sheet without fetching. **Refresh scoped run details** explicitly reads that run and can arm its own session only when the separate Pipeline run details policy is ON. Global default is OFF. The existing manual pipeline controls remain available separately.
- The worker compares the selected list's project with the admitted repository's exact GitHub.com target. It verifies the provider's project, run ID and HEAD SHA before requesting jobs; it rejects mismatched or incomplete jobs snapshots (maximum 100). The explicit refresh sends three fixed-origin GETs, including account confirmation; an eligible poll sends two. No redirects, retries, pagination, list enrichment or log calls.
- The common scoped scheduler rechecks policy, credential, workspace, panel, ref and SHA. Blurring, closing or covering the details sheet revokes its panel session; late results are discarded. The list, CI summary, Overview and logs are not authorized by this switch.
- **NOT READY:** only supported local GitHub.com scopes; offline worker/panel fixtures and native panel build, not live Orca or provider validation.

## Checkpoint 6A: selected GitHub.com account inbox

- Reviews exposes a separate **GitHub.com account inbox** sheet. Explicitly select `https://github.com` and type the matching authenticated login; `/user` must confirm its login and numeric ID before the worker saves the account selection (with auto-refresh OFF or explicitly ON). This is an account-wide scope and can include repositories not open in Orca. Workspace OFF does not filter results. Without a saved explicit opt-in, automation stays OFF.
- **Refresh selected account inbox** works with automation OFF. It rechecks `/user` and sends one bounded search each for open PRs requesting this account's review, assigned to it, and authored by it (up to 30 per role, deduplicated; no pagination or retry). ON only arms after this explicit refresh in the active sheet; bounded interval/start delay use Orca settings. An eligible poll sends the three searches without reconfirming the account over HTTP; the pinned credential fingerprint is checked before each dispatch. No token or fingerprint is stored on disk.
- The fixed HTTPS API rejects redirects. Scope, cadence and credential changes revoke the session; hiding, covering or closing the sheet stops polling and drops late results. There is no workspace, repository, membership or host discovery, credential fallback, SSH, CI or notification dispatch. The broad provider inbox stays separately labeled and manual; its legacy notification dispatch is held OFF pending an independent consent policy.
- **NOT READY:** GitHub.com selected account only, open PRs only; no live Orca or provider validation.

## Checkpoint 6B: selected GitHub.com inbox notifications

- Account notifications are a separate explicit choice on the confirmed account. The same account settings record defaults a missing notification flag to OFF; a different account starts OFF. Changing notification consent only uses native settings storage/readback and does not start, stop, or schedule polling, authentication, or HTTP. The old broad provider inbox stays manual and silent.
- Only a successful scheduled inbox sample can generate a notice. The first after arm or consent change establishes a baseline. Later notices are limited to newly observed review requests or assignments with a fresh update timestamp and untruncated matching role pages before and after the change. Session history deduplicates reappearance and overlapping roles; if the bounded history fills, notices stop until rearm. There is no backfill.
- The worker rechecks consent, scope, session, and polling policy at delivery. It sends at most one aggregate Orca notification per eligible sample, with a count and no PR title, URL, repository or account identity. Explicit confirmation and manual Refresh never notify.
- **NOT READY:** only fake native delivery verified. Overview, logs and SSH automation are unchanged.

## Checkpoint 7A: selected project PR row in Repo Overview

- Overview opens without dispatch. The selected-repository PR row can be refreshed explicitly after **Git Refresh** admits the local repository in its native workspace. It can display and poll a timestamped PR snapshot without loading the legacy inventory, SSH rows, or other workspaces.
- **Overview PR** has independent global OFF, workspace On/Off/Inherit and timing settings. Reviews permission does not arm Overview. Both use the same scoped worker scheduler, panel polling helper and fixed-origin project PR transport, with separate session ownership and snapshots. Each eligible read sends one GET to the pinned GitHub.com project.
- Worker scope, local ref, settings and credential gates run before dispatch; leaving Overview, changing the selected repository or losing focus stops panel polling and discards late results. Existing manual Overview actions remain.
- **NOT READY:** one selected admitted local project only. Multi-row Overview, status and CI automation are not enabled. No live Orca, API or SSH validation.

## Checkpoint 7B: selected project CI summary in Repo Overview

- Overview opens without dispatch. After explicit **Git Refresh** admits the local repository, **Refresh scoped Overview CI** reads the selected project's exact local HEAD SHA and publishes a timestamped summary in its own row. Legacy manual Overview actions remain unchanged.
- Overview CI has its own global OFF default, workspace On/Off/Inherit and timing settings. Neither CI summary nor Overview PR consent enables it. The row reuses the 7A panel/scope adapter and 5A fixed-origin CI summary transport, with separate session and snapshot.
- The explicit request sends three GETs including account confirmation; an eligible poll sends two. Scope/ref/SHA, settings and credential are checked before each request and before returning a snapshot. Leaving the view, changing scope or losing focus prevents late UI updates. No broad scan or related PR, pipeline detail, or log request.
- **NOT READY:** selected supported local GitHub.com scope only. Multi-row Overview and Overview status automation remain held; native Orca, API and SSH are not verified.

## Checkpoint 8A: follow Orca workspace in the sidebar

- **Follow Orca workspace** uses the shared Automation policy with global OFF, workspace On/Off/Inherit and a 100–5000 ms event delay. Only a genuine native identity transition can trigger it; subscription replay and same-workspace events are ignored. The sidebar must be visible, focused, idle, free of modals and already scoped to the source by a verified manual selection or a previous accepted transition. Graph documents never participate.
- An ON destination uses its delay. Leaving an ON source for an OFF destination uses the source delay only to detach the old selection and show an OFF, empty destination; OFF to OFF does nothing. Missing identity, stale or mismatched tickets, busy views and superseded transitions fail closed; the manual workspace chooser remains available.
- This checkpoint intentionally clears to a scoped empty state rather than restoring a repository. Scan tickets are single-session and invalidated on a workspace switch. The sidebar displays the new native ID and requires explicit selection; Refresh in this empty state cannot use the legacy resolver. The worker verifies native context and policies again after the panel delay. No Git, workspace catalog, filesystem scan, SSH, API, snapshot arm, or graph reopen is triggered by Follow.
- **NOT READY:** idle matched sidebar only; native Orca behavior is not verified. Graph reopen and other automation are unchanged.

## Checkpoint 8B: graph reopen remains held

- The reviewed [Orca host contract](https://github.com/stablyai/orca/blob/4eb988cba10d7835ef9af19c6db1dc76b1c483cc/docs/reference/plugin-host-api.md#editoropen) and saved host binding expose `editor.open({ workspaceId, path })` with a relative path and `{ opened: true }`. The worker binding forwards the arguments to `renderer(services).openFile(workspaceId, path)`. This establishes a workspace/path address, not an existing-only open tied to the verified local marker or an admission check for the current editor (pinned graph, modal, or in-progress action). `workspace.readContext` contains no editor ownership or readiness information. Plugin graph visibility reports are not proof of those target editor conditions. Do not infer the missing contract from the open acknowledgement.
- Automatic reopen has no registered control or dispatch path. The dormant legacy switching/CLI/file-write branch and the paused `keepGraphOpen` setting entry are removed; values persisted from older versions are not migrated. `graph.visible` is still acknowledged for existing panels and does not authorize anything. Explicit Open remains unchanged.
- Offline checks exercise zero native editor opens, scanner calls, subprocesses or HTTP across visible graph/workspace switches with legacy `keepGraphOpen=true`, and verify one explicit Open uses the fake CLI and writes only the scratch fixture marker. No panel rebuild was needed.
- **NOT READY:** require source-backed existing-marker/no-create behavior and a reliable native target editor safety gate before exposing an opt-in. No live Orca calls were made.

## Checkpoint 9A: periodic panel Git metadata

- **Panel Git metadata** is independent of panel-return HEAD and the branch bar, globally OFF by default, with workspace On/Off/Inherit and separate start delay and interval. A successful explicit **Git Refresh** for the selected admitted local repository is the only panel action that arms a session. Blur, hide or selection change stops it; focus does not rearm it.
- Samples use the same admitted Linux descriptors (including supported nested selections) and read bounded HEAD content plus the presence of `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`, `rebase-merge`, and `rebase-apply`. No marker content or subtree is read. Cross-mount, redirected or unsupported entries fail closed; kernel descriptor metadata is used only to prove the local boundary. Sampling never rewalks the workspace.
- The timestamped snapshot is metadata only; it does not calculate working-tree status, conflicts, ahead/behind, index changes or refs. The full manual Git status path is unchanged. No config, Git subprocess, transport or discovery occurs in a periodic sample.
- **NOT READY:** Overview status remains separate and held; no live Orca, API or SSH validation.

## Checkpoint 9B: selected Overview Git metadata

- **Refresh scoped Overview Git metadata** samples one previously admitted local repository, even when its automation is OFF. Overview boot does not sample. Only the separate **Overview Git metadata** global OFF/workspace On/Off/Inherit policy can arm its start delay and interval. The row owns its own timestamped snapshot and ticket; Panel Git metadata, PR, CI and the branch bar do not authorize it.
- The 9A Linux descriptor sampler and the existing Overview scheduler/view adapter are reused. Only bounded HEAD and known operation-marker presence are read; this is not working-tree status, conflict detection, or ahead/behind. No all-repository scan, Git subprocess, transport or write is part of the scoped metadata read. Late results are discarded on selection, view or scope change. Legacy manual Overview remains unchanged.
- **NOT READY:** multi-repository status is not automated. Graph reopen remains held on the native contract described in 8B. SSH discovery and SSH status have no enabled scoped automatic lane; cached views and explicit Rescan/remote actions remain separate. Job logs are still explicit reads; pipeline run-details opt-in does not authorize log polling. These gates are outside 9B.

## Checkpoint 10A: SSH and job log automation remain held

- **SSH discovery — held.** The cached Orca host contract returns native workspace ID/path and a catalog `hostId`, not a pinned SSH login or trusted connection identity. `servers.repos({refresh:true})` invokes `serverList` and scans all visible configured/discovered servers; `serverList` invokes Orca host inventory and OpenSSH alias resolution, and discovery roots may default to `~`. None of that is opt-in for one exact workspace, host/account and root. Keep `servers.cached` storage-only and Rescan explicit. Next decision: admit one verified native-workspace-to-trusted-SSH binding and a canonical scan root explicitly, or keep SSH discovery manual.
- **SSH status — held independently.** Current locator stores a host label/identifier and path. The destination resolver can consult `orca host list`, local OpenSSH config/`ssh -G`, then `remote` can start its own system SSH connection. Batch mode is not proof of an admitted account/host key or a stable association with an Orca-native connection. Require a revocable host/account/trust/root pin and bounded status read that does not resolve hosts/config or fall back on a tick. Do not reuse the existing broad manual status pipeline for automation. No SSH process or trust probe was used in this audit.
- **GitHub job logs — held independently.** `jobLog` resolves the repo remote and auth anew, then delegates the log fetch to `gh api` (with a possible flag-compatibility retry) or to `forgeApi` with redirect-follow and full `res.text()`. The CLI branch collects output with no byte cap at this call site. The 400,000-character trim is after collection, not a transfer bound. The exact-SHA workflow details lane only verifies runs/jobs; it has no admitted job-log transport. A provider redirect status alone would not prove allowed destination scope, credential handling, or a byte limit. Next decision: use an audited independently consented job-bound transport with fixed authenticated origin, a supported narrowly allowlisted unauthenticated download if required, redirect and stream byte/time limits; otherwise keep logs explicit. The audit does not claim that the existing CLI/Fetch fallback leaks credentials.
- Offline controls cover cache vs explicit Rescan, visible/remote workspace switching without discovery or external attempts, run details without log calls, and explicit job-log open/refresh with no timer. No production transport, toggles, or manual behavior changed in 10A. **NOT READY** for those enabled lanes. The existing scoped local lanes can continue independently; these three automatic lanes require the prerequisites above.
