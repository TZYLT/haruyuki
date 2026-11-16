# SendAgentMessage

Leave a message for **another agent**. Use it to report a result to the agent
that launched you, to hand a task to a peer, or to ask a peer a question that
does not need this turn to block on the answer.

## How the message arrives (three states)

1. **The target is running in this same process** — the message is queued for
   that target's next turn, attributed to you so it can answer. The result says
   `delivered: "queued"`.
2. **Otherwise** — it is written to the target agent's pending-message queue
   and shown to the target at the **start of its next turn**. Expect a delay,
   possibly a long one if the target is idle. The result says
   `delivered: "notes"`.
3. **A target running in another process** is **not** promised at all. Do not
   rely on it; that case is the same as state 2.

A hidden conversation is refused outright rather than downgraded to state 2: it
is read-only, so nothing is queued anywhere.

So this tool never gives you a live reply. Do not call it in a loop waiting for
one, and do not resend the same message: a retry with the same turn and text is
deduplicated on the pending-message queue, and the result tells you it was
already queued.

## Addressing

- `agent_id` addresses an agent; omit it to address the agent that launched this
  turn (the parent).
- `conversation_id` continues a specific thread. It needs `agent_id` too —
  except when it is the parent conversation, whose agent is known.
- A message from an agent you cannot name is refused: the recipient must be able
  to answer you.
- **External coding workers are out of scope.** A Claude Code, Codex or OpenCode
  worker is steered through the `Agent` tool's own session, not through an
  agent's pending-message queue, so an id like `claude_…`, `codex_…` or
  `opencode_…` is refused here.

## If you are a subagent

Omitting both `agent_id` and `conversation_id` sends to your parent (the agent
and conversation that launched you). Message your parent **rarely**: each
message stays in both contexts, and your final report already reaches it. Send
one only when a parent decision would otherwise force you to redo work, state
the default you will take, then keep working. Steering your own children
(Agent, Claude Code, Codex, or OpenCode) is normal; message them as often as
the work needs.

## Rules that are refusals, not truncations

- The text is trimmed and must be 1–2000 characters; a longer message is
  refused, never shortened.
- One agent can queue at most 50 pending messages. A full queue is an error;
  wait for the target's next turn to consume one.
- **Do not use this tool to reply to yourself.** Your ordinary answer already
  goes to whoever is waiting; a message to your own agent is refused.
- **Do not forward someone else's message.** A turn that itself arrived as a
  forwarded message cannot forward it again, and a refusal says so. Answer the
  sender instead of relaying.

## What it is not

It is not memory: nothing here is written to the memory repository or the
transcript, and the target consumes the message once. Use `MemoryCommit` (or
`Write`/`Edit` on memory files) for knowledge that must persist. It also does not
authorize anything on the target — the target still needs its own permissions for
whatever you ask it to do.

Limits: 1–2000 characters per message, at most 50 pending messages per agent.
