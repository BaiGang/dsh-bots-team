# Changelog

Every released version, newest first. The same notes live on the
[releases page](https://github.com/BaiGang/dsh-bots-team/releases).

## v2.0.5 — the API route asks the Host (2026-12-09)

**The roster route now passes the Host's admission layer, so the 1.5.0 "no DSH access check" caveat is gone for good.**

`/bots-team/api` was self-policed: the plugin refused a non-loopback `Host`, a
cross-site `Sec-Fetch-Site`, and a cross-origin write on its own. That stopped a
DNS-rebinding page, but the route never asked the Host — the `connection`
service, which already owns the Host allowlist and browser-session
authentication for every Host API route.

- Every request now passes `connection.requestRejection()` first, and a 401 or
  403 it returns is answered as-is. A carrier that throws fails closed instead of
  leaving the route open.
- Where the carrier admits a request, its allowlist is authoritative: the local
  loopback fence stands down rather than second-guessing a declared trusted
  authority. It still decides in a composition that mounts no carrier
  (headless, CLI), and `dispatchRequest` keeps it as the transport-free default.
- The registration declares `auth: 'required'`. DSH 0.2.3 and later read that
  policy and gate the route in the carrier themselves, passing the admitted
  `Peer` to the handler; 0.2.2 ignores the field and exposes
  `requestRejection` instead. One build serves both.

71 headless checks.

## v2.0.4 — locale parity is enforced (2026-11-30)

**Locale parity is enforced, and the dead Chinese strings it found.**

A missing key in one dictionary renders as the raw key for those users, and a placeholder that exists in one language but not the other silently drops a value. Both are now asserted, along with the fact that the two dictionaries carry exactly the same keys.

It immediately caught the eight dead Chinese strings an earlier client cleanup had removed from English only — a small thing, but exactly the kind of drift that only shows up when someone switches language.

69 headless checks.

## v2.0.3 — the unattended switch is tested (2026-11-30)

**The unattended switch is tested, and one caller check instead of two.**

`unattended: true` is documented as "every caller delivers", and the suite only ever asserted the snapshot field — the branch that actually widens delivery had no test. It has one now, through a second host instance, because the switch is config read at activation: flipping a store by hand would have tested nothing.

Production change: `team_assign` called `isChiefCaller()` twice and re-derived the mode label; it asks once and reports `dispatched` or `unattended` for what actually happened. `unattended` now reads the same flag the snapshot shows.

69 headless checks.

## v2.0.2 — auto mode no longer deadlocks (2026-11-30)

**Auto mode never returned, and three smaller holes around it.**

- **`mode: "auto"` deadlocked.** `acceptTrigger` called `dispatch()` inside its own mutation, and `mutate` queues behind itself — the outer call waited for a dispatch that waited for the outer call. Every auto-mode trigger hung until the request timed out. The mutation now returns a plan and the dispatch runs after it; the same applies to the follow-up delivery on a live thread. Reproduced first (a 4-second `Promise.race` returned nothing), then fixed and tested.
- **A restart closed tickets that were waiting for a person.** The recovery pass saw an idle agent and marked the ticket `done`, silently dropping work whose last report was `ready`, `waiting` or `blocked`. Those keep their stage now.
- **Hopeless effects retried forever.** A delivery whose ticket had since been stopped or finished backed off to a minute and repeated indefinitely. It is dropped once the ticket is no longer waiting.
- **Errors carry a status.** Unknown ids are 404, a ticket in the wrong state is 409, bad input is 400, and everything unrecognised stays 500 — instead of every error being a server error.

68 headless checks.

## v2.0.1 — cleanup and docs (2026-11-30)

**One vocabulary, one intake, one lifecycle.** A behavior-preserving cleanup after the v2 layer landed.

- **One stop, one retry.** `cancel`/`stop` were two methods doing the same thing, and `reopen`/`retry` two more. Now `stopTicket` and `retryTicket`; the old op names remain as aliases, and every response carries both `ticket` and `assignment` so the vocabulary can move without breaking a caller.
- **One intake path.** `acceptTrigger` had the same refusal block written twice plus three early returns duplicating it. The gate is one expression and one branch; `findAssignment` (a pre-mutation check that could race) is gone.
- **One stage formatter.** Eight copies of `{ ...record, stage: this.stageOf(record) }` became `withStage`.
- **A follow-up reaches the bot.** A trigger on a live thread used to only append to the stored task, so a bot already working never learned about the addition; it now gets it as a message on the same ticket.
- **Client:** removed an unused helper and eight dead locale strings; the proposals list reads the same queue the batch buttons use.

Docs follow the code: one flow section instead of two overlapping ones, tickets and stages documented where they belong, the data layout includes policy, triggers, effects and ticket directories, limitations state what the gate and Stop actually do, and `docs/DESIGN-v2.md` records the wiring.

65 headless checks.

## v2.0.0 — mini Super-agent: triggers, policy, tickets (2026-11-30)

**A mini Super-agent on top of the roster.** The roster answered *who*; this adds the other half at the size one plugin can carry — how work arrives, what authorizes it, and what survives a crash. The design note is `docs/DESIGN-v2.md`.

- **Intake.** `POST /bots-team/api/triggers` and the `team_trigger` tool are the only writers. A trigger is attributed to a thread: a second trigger on a live thread extends it, one on an ended thread resumes it instead of opening another ticket.
- **Policy gate.** A source can be switched off; a non-empty actor list refuses strangers; `ask` holds every ticket for a person, `auto` dispatches on arrival. Each ticket records the policy version it was accepted under, and a policy change never revokes it. Every refusal is logged with its reason.
- **Tickets.** Assignments now carry `threadKey`, `actor`, `basis`, `dir`, `report` and a derived stage: queued → working → awaiting-review | blocked | failed → done | cancelled. The stage is computed, never stored twice.
- **Reports.** `team_report` lets a bot file progress / waiting / ready / blocked / failed / dropped; the panel shows the resulting stage, the report and the thread.
- **Isolation.** Each ticket gets `work/<bot>/<ticket>/`, created before delivery and named in the task text.
- **Durability.** A delivery that cannot start is held as a durable effect and retried with exponential backoff, instead of failing work a person would have to re-file. Interrupted tickets get a recovery note on the next activation.
- **Panel.** A ticket strip above the conversation with stage badge, report summary, thread, and Stop.

Verified live: a stranger was refused by policy, an allowed trigger opened a ticket, a second message on the same thread extended it, dispatch created the ticket directory, a `blocked` report moved the stage, a person's reply cleared the block, and Stop cancelled the ticket.

Deliberately not included — per-ticket Sessions, model-side assessment, channels, worktrees — see the design note for why. 65 headless checks.

## v1.6.3 — the remaining review items (2026-11-30)

**The four remaining review items.**

- **Agent handles are released.** Every `resume` used to leak an `AgentHandle` — the factory hands ownership to the caller. Re-resuming a Session now disposes the previous handle, restarting a bot releases the archived conversation's agent, and unloading the plugin releases the rest. A test counts the disposals.
- **The mask and shadows follow the theme.** Three black shadows and the dialog backdrop became `--dsw-alias-bg-mask-1`, `--dsw-elevation-panel`, and `--dsw-elevation-prominent` — the tokens DSH's own dialogs use — with the previous values as fallbacks.
- **A failing check no longer leaves temp directories.** Every `mkdtemp` goes through a helper that registers the directory; a single cleanup at the end removes them all.
- **`CHANGELOG.md`** now exists, generated from all 17 tags: release notes where they exist, commit subjects otherwise. It ships in the tarball and both READMEs link it.

61 headless checks.

## v1.6.2 — deeper implementation review (2026-11-27)

**A deeper pass over the implementation, not just the diff.**

- `settle` used to accept any transition, so a background waiter firing after a cancellation could overwrite that decision with `done`. Terminal states no longer move; only an explicit reopen leaves `failed`.
- `reopen` and `cancel` checked a status in one read and wrote it in another, so a dispatch could claim the record in between. Both check inside the mutation.
- Restarting or firing a bot now cancels its in-flight assignment with a reason instead of leaving it `sent` until the next Host start.
- One conversation can belong to one bot; binding clears any other holder, so persona lookup cannot resolve the wrong teammate.
- Batch `dispatchAll`/`dismissAll` refuse to fire while a batch is already in flight.
- The proposal `source` names who actually asked instead of always `chief`.

60 headless checks.

## v1.6.1 — fix(client): the panel survives a hostile message, and the badge works outside it (2026-11-27)

- fix(client): the panel survives a hostile message, and the badge works outside it

## v1.6.0 — fix: the defects a full review turned up (2026-11-27)

- fix: the defects a full review turned up
- docs: describe the chief as the dispatcher

## v1.5.0 — feat!: the chief of staff dispatches its own assignments (2026-11-27)

- feat!: the chief of staff dispatches its own assignments

## v1.4.1 — fix: create a bot's conversation through the session controller (2026-11-25)

- fix: create a bot's conversation through the session controller

## v1.4.0 — feat: open a bot's conversation without sending it anything (2026-11-25)

- feat: open a bot's conversation without sending it anything
- fix(readme): the English recipe table stops using Chinese roles
- docs(readme): a polished pass over both languages
- test: keep the READMEs honest about the code
- docs(readme): sketch the panel as it actually looks

## v1.3.3 — a tile that reads anywhere, docs that match (2026-11-25)

**A tile that reads anywhere.** The storefront icon was a pale lavender square with two cartoon faces — on a dark storefront it read as a white block, and the faces turned to mush at list-row sizes.

It is now a deep indigo gradient squircle: a translucent back bubble, a solid front bubble with two indigo eyes, and a gold spark at the chief's corner. Self-contained, so it sits on light and dark pages alike, and legible from 16 px up. The SVG and the PNG are emitted from the same geometry, and the plugin's own icon uses the same mark.

**Docs that match the code.** Both READMEs now describe what ships: one shared Workspace with a persona per Session, batch dispatch and retry, the cross-panel notice, framed Markdown, start-over, and theme tokens. Stale claims are gone, the panel sketch is redrawn to line up, and release/license badges are in place.

## v1.3.2 — readable buttons in dark mode (2026-11-25)

**Readable buttons in dark mode.** With the dark theme on, the primary buttons showed no label at all.

`--dsw-alias-brand-primary` is an *inverting* token: near-black in light mode, near-white in dark mode. The panel had `color: #fff` on every brand-filled control, so in dark mode it was white text on a near-white fill.

Text on a brand fill now takes `var(--dsw-alias-bg-base)`, which inverts with the fill: light mode keeps white-on-near-black, dark mode becomes near-black-on-near-white. Applied to the primary button, the count badge, the frame-wide notice pill, and the send button.

Verified by rendering the panel and every brand-filled control with the real token values in both themes. A test parses the stylesheet and fails if a brand-filled rule hardcodes a white label again.

49 headless checks.

## v1.3.1 — a stale snapshot can no longer undo a change (2026-11-25)

**A stale snapshot can no longer undo a change.** Clearing a bot's Session binding did not hold: minutes later the roster showed it bound again.

The cause was not the restart path. `organize()` resumes an agent, which on a large conversation takes seconds; when it finished it wrote the state the store had cached *before* that work, so the whole snapshot — including Session ids another change had already cleared — went back to disk.

Every mutation now re-reads the roster from disk first, so long work merges into current truth instead of replacing it. A regression test opens two stores over one file, clears a binding in one, commits an unrelated edit in the other, and requires the binding to stay cleared.

48 headless checks.

## v1.3.0 — start a bot over (2026-11-25)

**Start a bot over without losing the old conversation.** A bot used to be stuck with the Session it was bound to; giving it a fresh conversation meant deleting history or hand-editing the roster.

**Start a new conversation** in the bot editor archives the conversation the bot owns and clears its binding. The next message opens a fresh conversation in the team Workspace, and the old one stays recoverable in the session archive.

- Archiving passes `stopActivity`: a bot that is still working refuses an archive, and starting over is exactly the case where stopping is intended.
- The composer's first message now takes the same creation path as dispatch, so a conversation started by typing lands in the team Workspace instead of the bot's folder.

47 headless checks.

## v1.2.1 — messages render their Markdown (2026-11-25)

**Message text now renders as Markdown.** A reply that used bold, numbered lists, fenced code or a table used to show its punctuation verbatim, because the transcript dropped the text into a `pre-wrap` div and stopped there.

The panel now renders a dependency-free subset: headings, fenced code, blockquotes, ordered and unordered lists (one nesting level), pipe tables, rules, and inline code / bold / italic / strikethrough / links.

- Output is built as **elements, never injected HTML**, so a message cannot put markup into the page; a link target that is not `http(s)`/`mailto` is dropped.
- Parsed messages are cached by text, since the transcript re-renders on every snapshot update.

Verified by rendering a real chief reply to HTML and looking at the result, on top of 46 headless checks.

## v1.2.0 — one team workspace (2026-11-25)

**One Workspace for the team.** Bots no longer get a Workspace each. The whole team lives in a single **Bot team** Workspace — the roster's own directory — with one titled conversation per bot, so the sidebar shows one group instead of a growing list.

**Personas that survive a shared directory.** With one working directory, a bot's persona can no longer be read from its folder. The host now contributes a `bots-team/persona` prompt section that resolves the owning bot from the Session being assembled, and returns an empty string for every other conversation — verified by asking an unrelated subagent, which sees no persona at all. The same instructions are still written to `<bot-folder>/AGENTS.md` for reading and editing, and each bot is told to keep its files under `bots/<id>/`.

**Cleanup.** Workspaces that 1.1.x created per bot folder are deleted on activation; the sweep is scoped to paths under the roster directory.

**Note for existing installs.** Sessions bound before this change keep their own working directory and cannot join the shared Workspace, so they stay in the session list unchanged. New conversations land in the team Workspace.

44 headless checks.

## v1.1.2 — a named home for every bot (2026-11-25)

**A named home for every bot.** A dispatched conversation used to appear in the sidebar's ungrouped list with no title — "未分组" and "未命名" — which read as something the plugin had forgotten.

- Binding a Session now resolves a **Workspace over the bot's own folder**, titles it with the bot's name, and attaches the Session to it.
- The Session is renamed to the bot's name **once**; the roster keeps an `organized` flag, so a later load never fights a title you set by hand.
- Sessions bound before this version are **migrated once on activation**.
- A bot nobody has opened still gets nothing: no empty Workspaces.

43 headless checks.

## v1.1.1 — one click for the whole queue (2026-11-25)

**Batch dispatch.** The queue header now carries **Dispatch all (n)** and **Dismiss all**, so a chief that proposed three things costs one click, not three. A bot without a conversation gets its Session created and bound on the way.

**Proposals you cannot miss.** A pill registered into the frame-wide overlay shows the pending count from any panel and opens the Team panel when clicked. The sidebar badge alone was too quiet while you are reading a conversation.

**Failures stay put.** A delivery that cannot start keeps its row with the reason and a **Retry** instead of vanishing; `dispatch` accepts a failed record and a new `reopen` op puts it back in the queue.

**Fixed: Session bindings were dropped on every reload.** The roster rebuilt each bot from defaults instead of reading the stored record, so a restart forgot which Session each bot owned and later dispatches failed with "no session yet". Stored `sessionId`, `folder`, and `createdAt` are read back now, with a regression test.

Also: the completion notice says a bot finished instead of repeating "dispatched". 40 headless checks.

## v1.1.0 — a chief of staff that hands work out (2026-11-25)

The roster gains a commander, and every handover is a decision you make.

**Chief of staff.** A built-in bot, pinned first in the roster, whose job is to take a request, name the right teammate, and hand the work over. It never does the work itself. Fire it and it is hired again on the next start, with its folder and conversation kept.

**Confirmed dispatch.** `team_assign` records an assignment and sends nothing — it returns *awaiting-confirmation*. The Team panel lists the proposals, the sidebar icon badges the count, and your click on **Dispatch** delivers the task as a user message in the target bot's own Session. That bot then starts working, and the record settles when it goes idle.

**Direct assignment.** Select any bot and press **Assign a task**; that click is its own confirmation. A bot that has never been opened gets its Session created and bound first.

**Unattended mode** is an explicit switch (`unattended: true`). Left off, an agent can only propose; the panel shows the mode so it is never ambiguous.

**Standing team note.** Every Session in the profile now receives a short `## Bot team` prompt section naming the roster and the confirmation gate — so any conversation knows who to hand work to. Disable with `guidance: false`.

Also: `team_status` for reporting what each bot is doing, assignment records in `team.json` (last 100), a dispatch toast, and 33 headless checks.

## v1.0.1 — documentation release (2026-11-25)

Documentation-only patch; no behaviour change.

- The READMEs are rewritten for an open-source reader: standard section names, a product framing in the intro, and a "How It Works: Folder-Backed Personas" section that names the three design points (native instruction loading, plain-text persistence, context isolation).
- Terminology is unified across the project: **host backend** and **browser client** replace the earlier "Host half" / "browser half" in the READMEs, the plugin-manager page, the module headers, and the test header.
- `README.zh.md` mirrors the English structure heading for heading.
- Adds the team recipes (research desk, shipping desk) and the `assets/` entry to Project Structure.

## v1.0.0 — a bot roster in the left sidebar (2026-11-25)

First release.

- A `sidebar.panellist` entry and the roster panel it opens.
- Every bot is a DSH Session in its own folder; the persona lives in that folder's `AGENTS.md`.
- Messages go through `session.prompt()`, and **Open chat** hands over to the full conversation.
- Four agent tools: `team_roster`, `team_hire`, `team_brief`, `team_fire`.
- English and Simplified Chinese UI; 24 browser-free checks in `npm test`.

Install: `dsh plugin add` from this repository, or point the plugin manager at a clone. The tarball below is the same package built by `npm pack`.
