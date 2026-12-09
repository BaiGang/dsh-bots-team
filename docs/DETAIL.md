# Bot team

A roster of AI bots in the left sidebar. Every bot on the roster is a real DSH
Session with its own working folder, its own persona, and its own conversation, so
talking to one feels like messaging a contact rather than opening a tool.

## Why it looks like this

DSH already runs agents well; what a chat-shaped team adds is a place to keep
them. The panel gives each bot a stable identity (name, emoji, role), a stable
folder, and a stable conversation, and lets you reach any of them in one click
instead of hunting the session list.

The persona is not a private prompt hack. When a bot is created, the host backend
writes its instructions to `<bot folder>/AGENTS.md`. DSH's own workspace
instruction loader reads that file for every Session started in the folder, so
the bot's character arrives through the same mechanism as any project guidance,
survives restarts, and stays readable and editable on disk.

## Use it

1. Open **Team** in the left sidebar.
2. Pick a bot, or choose **New bot** and start from one of the role presets.
3. Type a message. The first message creates the bot's session; later messages
   go into the same conversation.
4. **Open chat** switches to the bot's own conversation in the main column, where
   the full DSH surface (tools, approvals, files, terminals) is available.
5. **Edit** changes the name, emoji, role, or instructions. Instructions are
   rewritten to `AGENTS.md` for the next message.
6. **Start a new conversation** in the editor archives the conversation the bot
   owns (stopping it first if it is still working) and clears the binding, so the
   next message opens a fresh one in the team Workspace. The archived conversation
   stays recoverable.

Every bot Session lives in **one shared Workspace** (the roster's own directory)
and is titled with its bot's name, so the sidebar shows a single "Bot team" group
with one conversation per bot.

Because the working directory is shared, a bot's persona is not read from the
directory: the host backend contributes a prompt section per Session that resolves
the owning bot and stays empty for every other conversation. The same instructions
are still written to `<bot-folder>/AGENTS.md` for reading and editing, and each bot
is told to keep its files under `bots/<id>/`.

Four bots exist on first run: **Chief** (chief of staff) pinned first, then the
starters Scout, Forge, and Ledger. Delete any of them if you would rather start
empty; the chief is hired again on the next start, with its folder kept.

## Handing work out

The chief takes a request, names the right bot, and calls `team_assign`. Because
the call comes from the chief, it **delivers**: the tool answers `dispatched`, and
each task arrives in the target bot's own conversation as a user message. When
that bot goes idle the assignment settles and the panel says so.

Every other Session — a chat, another window, a subagent — is not the chief, so
its `team_assign` only records a proposal. The panel lists those, the sidebar
entry badges the count, a frame-wide pill keeps them in sight, and your click on
**Dispatch** (or **Dispatch all**) delivers them.

Selecting a bot and pressing **Assign a task** dispatches to that bot directly. A
delivery that cannot start is held as a durable effect, retried with backoff, and
shown in the queue with its reason and a **Retry** button instead of disappearing.

Work can also arrive without anyone in this panel asking. That path — triggers,
the policy gate, threads and the ticket stages — is described under [Tickets](#tickets)
and in [`docs/DESIGN-v2.md`](DESIGN-v2.md).

`unattended: true` widens delivery to every caller, chief or not. The default is
off, so only the chief can send work on its own.

## Teams to start from

The three starters are placeholders; a roster earns its keep when the jobs are
yours. Two shapes worth copying:

- **Research desk** — *Reviewer* (审稿人) reads like a hostile but fair referee;
  *Replicator* (实验复现) re-runs the method in its folder and says exactly what
  reproduces; *Librarian* (论文检索) returns short briefs with links.
- **Shipping desk** — *Builder* writes the smallest working change and proves it;
  *Reviewer* reads the diff before it ships; *Operator* reproduces failures from
  the logs.

Hiring them takes one sentence in a chat (*"hire a reviewer bot that reads like a
hostile but fair referee"*), or **New bot** in the panel with a name, role, and
persona. The persona is what the bot follows, and it can be rewritten any time.

## What the agent sees

The host backend also registers eight tools, so an agent can manage the same roster:

| Tool | What it does |
|---|---|
| `team_roster` | Lists every bot with its role, persona, folder, and whether it has a conversation. |
| `team_hire` | Adds a bot with a name, role, persona, and emoji, and writes its folder. |
| `team_brief` | Rewrites one bot's persona or role. |
| `team_fire` | Removes a bot from the roster; its folder stays on disk. |
| `team_assign` | Hands work to named bots: the chief's own call delivers, any other Session only proposes. |
| `team_status` | Reports each bot's session, live agent, and recent assignments. |
| `team_report` | Files a report on the ticket this bot is working on, which moves its stage. |
| `team_trigger` | Files an event through the policy gate: it opens a ticket, continues its thread, or is refused. |

## Tickets

The full model — sources, threads, the policy gate, stages and reports — is in
[`docs/DESIGN-v2.md`](DESIGN-v2.md). This is the operational summary.

Every assignment record is a ticket. It carries the thread it came from
(`threadKey`), who asked (`actor`), the policy version it was accepted under
(`basis`), its own directory (`dir`), and the bot's latest `report`.

The stage you see in the panel is derived, never stored twice:

| Stage | Meaning |
| --- | --- |
| Queued | accepted, waiting for a person (policy `ask`) or for a retry |
| Working | delivered, no report yet, or a `progress` report |
| Awaiting review | the bot reported `ready` or `waiting` |
| Blocked / Failed | the bot reported a problem, or delivery failed |
| Done / Stopped | finished, or cancelled by a person |
Stopping a ticket closes it; it does not interrupt a turn the bot is already running.
The bot still has its conversation, and the next ticket simply arrives after it.

Triggers reach the same record through `POST /bots-team/api/triggers` or the
`team_trigger` tool. A trigger on a live thread extends the ticket; on a finished
thread it resumes it. Every trigger is recorded, including refused ones, with the
reason and the ticket it touched.

## Where the data lives

- Roster: `$DSH_HOME/bots-team/team.json` (`~/.dsh/bots-team/team.json` by default).
  One file holds the roster, the policy, the last 100 tickets, the last 20 pending
  deliveries (effects), and the last 200 trigger records.
- Bot folders: `$DSH_HOME/bots-team/bots/<bot-id>/`, each with `AGENTS.md` and a
  `.git` directory that marks the folder as its own instruction root so guidance
  from parent directories does not leak in.
- Ticket directories: `$DSH_HOME/bots-team/work/<bot-id>/<ticket-id>/`, created
  before delivery and named in the task text.
- Row config `dataDir` moves all of it elsewhere.

Removing a bot drops it from the roster only. The folder, its files, and its
session are left alone, so a removal is recoverable.

## Limits

- The panel talks to the host backend over an HTTP endpoint (`/bots-team/api`).
  Every request passes the Host's own admission layer first — the Host allowlist
  plus browser-session authentication that DSH applies to its API routes — and a
  refusal is answered as it came back. Where a composition mounts no browser
  carrier, a loopback plus same-origin fence stands in its place, so a page
  served from another origin is still refused. A desktop shell that loads the
  client from `file://` cannot reach the endpoint at all, so the panel reports
  that the roster endpoint did not answer.
- The roster is shared by every session in the profile; bots are not per-project.
- A bot owns one conversation. **Start a new conversation** in the editor archives
  it and opens a fresh one; forking the conversation is still done from the session
  list.
- Deleting a bot does not archive its session; that stays in the session list.
- A bot needs a session before it can receive work. The panel creates and binds
  one on the first dispatch, and `op: open` does the same from the Host for a
  caller that has no browser. When creation fails, the ticket is held and retried
  by the effect pump rather than failed.
- Completion is noticed on the panel's next refresh, not pushed.
