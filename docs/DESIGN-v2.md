# Mini Super-agent: the design we are building

The roster answers *who*. This upgrade adds the other half of the Super-agent
idea at a size one plugin can carry: **how work arrives, what authorizes it, and
what happens when the Host dies halfway through**.

It is deliberately a subset. The official prototype
([dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype))
models Sources, Threads, Evals, Mandates, Tickets, Assignments, Channels and a
durable effect queue, with restart recovery for each. We take five of those and
leave the rest to the deployment:

| Super-agent | Here | Why this shape |
| --- | --- | --- |
| Source + Trigger | `POST /bots-team/api/triggers` and the `team_trigger` tool | A source is anything that can POST: GitHub, CI, a schedule, an IM bridge |
| Thread | `threadKey` groups triggers; a thread can own several tickets | Later messages on the same thread resume or extend, instead of starting over |
| Policy / Mandate | one policy record per roster, copied into each ticket as its `basis` | The decision to work is recorded where the work is, and can be re-checked later |
| Ticket | the existing assignment record, with `report`, `stage`, `threadKey`, `basis`, `dir` | No second bookkeeping layer; the panel already draws assignments |
| Assignment / Report | `team_report` from the bot, six kinds | A bot says what it is doing instead of us guessing from "is it idle" |
| Effect queue | only for delivery retries, backoff to one minute | Covers the crash that matters: work accepted but never handed over |
| Watchdog | recovery pass on activation | A ticket in flight when the Host died gets a note, not silence |

## The five pillars, as implemented

1. **Event-driven intake.** `acceptTrigger` is the only writer. A trigger is
   gated, attributed to a thread, and either creates a ticket, resumes an ended
   one, or is refused with a reason that is recorded (never silently dropped).
2. **Authorization.** The gate is deterministic: a disabled source refuses; an
   allow-list that is non-empty refuses actors outside it; only a person's
   addressed message carries `strength: explicit`. A ticket keeps the policy
   version it was accepted under, and a policy change does not revoke it — it is
   recorded, exactly as the paper argues.
3. **Ticket lifecycle.** Stage is derived, never stored twice:
   `queued → working → awaiting-review | blocked | failed → done | cancelled`.
   A `ready` report means "a person should look", a `blocked`/`failed` report
   holds automatic work until someone writes on the thread.
4. **Isolation.** Each ticket gets its own directory under the roster
   (`work/<bot>/<ticket>`), created before delivery and named in the task text.
   Bots stay long-lived sessions; we isolate files, not sessions.
5. **Durability.** Delivery is attempted inline and, when it fails, queued as a
   durable effect with exponential backoff. On activation a recovery pass hands
   every interrupted ticket a note that says where its directory is and that the
   Host restarted.

## How it is wired

- `acceptTrigger` is the only intake and the only place the gate runs; it records
  every event, refused or not, in a bounded trigger log.
- `transition` is the only writer of a ticket's status. It refuses to leave a
  terminal state unless a person asks for it explicitly (`stop`, `retry`), so a
  late watcher cannot overwrite a decision.
- `dispatch` claims the ticket inside a mutation, creates the directory, and hands
  it over; a claim that cannot start is reverted to `queued` and queued as an
  effect.
- `runEffects` is the pump: due effects run, failures back off up to a minute, and
  success removes the record. An effect whose ticket stopped waiting (cancelled,
  finished, already delivered) is dropped instead of retried forever.
  `op: runEffects` exposes one pass for tests and for a caller that wants to force it.
- `acceptTrigger` never calls `dispatch` inside its own mutation: `mutate` queues
  behind itself, so a nested call would wait for the outer one to finish. The
  mutation returns a plan, and the dispatch or follow-up delivery runs after it.
- The HTTP surface keeps `assignmentId` as an alias for `ticketId`, and answers
  carry both `ticket` and `assignment`, so the vocabulary can move without a
  breaking change for an older panel.

## What is intentionally not here

- **No per-ticket Session.** Bots keep one conversation each; a ticket is a unit
  of work inside it. Splitting sessions per ticket is the prototype's model, and
  it conflicts with this plugin's premise (a teammate you can talk to).
- **No model-side assessment.** Our gate is deterministic plus the chief's own
  judgement; there is no second model call deciding whether to accept.
- **No Channels.** Replies go to the panel; posting back to GitHub or Feishu is a
  job for the source that sent the trigger.
- **No worktrees yet.** Directories are the isolation. `ctx.worktrees` is the
  natural upgrade once a ticket needs a git checkout.
