/**
 * Tools that only append a bounded note to a queue under the harness home.
 *
 * Neither tool can execute a tool or start another agent's turn: a dream run,
 * or the recipient's next turn, applies its own permission rules before
 * anything acts on the note. Auto-allowing them matters most where an `ask`
 * cannot be answered — an unattended dream run and a subagent both turn
 * "ask" into a denial, which would make the tool unusable exactly where it is
 * meant to be used (F-06 §2.4; D-06a / U-22).
 *
 * An explicit deny rule, CLI disallow, `alwaysAsk` rule or strict mode still
 * wins: the checker applies those before this table.
 */
export const QUEUE_WRITE_TOOL_REASONS: Readonly<Record<string, string>> = {
  DreamNote: "DreamNote only writes the agent's dream-note queue",
  SendAgentMessage: "SendAgentMessage only writes the recipient's note queue",
};
