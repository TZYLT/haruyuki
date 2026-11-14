import type { Backend } from "@/backend";
import type { ConversationContextMode } from "@/types/conversation-provenance";

/**
 * `/btw` forks the current conversation to answer a side question. It copies
 * only the current context window, not the full transcript: the question is
 * about what is on screen now, and cloning the whole history spends tokens the
 * answer does not need. The backend records the mode on the fork's provenance,
 * so the hidden-session viewer can tell a `/btw` fork apart from a task fork.
 */
const BTW_FORK_CONTEXT_MODE: ConversationContextMode = "inherited-context";

export function forkConversationForBtw(
  backend: Pick<Backend, "forkConversation">,
  conversationId: string,
  options: { agentId?: string } = {},
) {
  return backend.forkConversation(conversationId, {
    // `default` is agent-scoped, so the fork has to name the agent explicitly.
    ...(conversationId === "default" ? { agentId: options.agentId } : {}),
    contextMode: BTW_FORK_CONTEXT_MODE,
  });
}
