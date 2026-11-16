/**
 * Channel A wiring for `SendAgentMessage` (U-22, D-06b).
 *
 * The listener delivers a message only into a conversation runtime it already
 * owns — it must never create one (which would create a conversation), must
 * refuse a hidden conversation even when a runtime exists, and must unregister
 * its deliverer when process services stop. The pump is deliberately not run
 * here (the listener is not the active runtime), so the queued item can be
 * inspected where the deliverer left it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testSetBackend } from "@/backend";
import {
  deliverAgentMessage,
  setAgentMessageDeliverer,
} from "@/utils/agent-message-delivery";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import {
  clearProcessServices,
  installProcessEventRouting,
} from "./process-services";
import {
  getConversationRuntime,
  getOrCreateConversationRuntime,
  setActiveRuntime,
} from "./runtime";
import { LocalListenerTransport } from "./transport";
import type { ListenerRuntime, StartListenerOptions } from "./types";

const AGENT = "agent-channel-a";
const CONVERSATION = "local-conv-channel-a";
const HIDDEN_CONVERSATION = "local-conv-channel-a-hidden";
const SENDER = "agent-channel-a-sender";

let home: string;
let previousHome: string | undefined;
let installed: ListenerRuntime | null = null;

function makeOptions(): StartListenerOptions {
  return {
    connectionId: "connection-channel-a",
    wsUrl: "ws://app-server.test",
    deviceId: "device-channel-a",
    connectionName: "channel-a",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

/** Register the deliverer the way `startListener` does, but keep the pump idle. */
function install(runtime: ListenerRuntime = createRuntime()): ListenerRuntime {
  installProcessEventRouting({
    runtime,
    processTransport: new LocalListenerTransport(),
    opts: makeOptions(),
    processQueuedTurn: async () => {},
  });
  installed = runtime;
  return runtime;
}

function stubConversationList(rows: unknown[]): void {
  __testSetBackend({ listConversations: async () => rows } as never);
}

function message(overrides: { conversationId?: string; text?: string } = {}) {
  return {
    agentId: AGENT,
    conversationId: overrides.conversationId ?? CONVERSATION,
    text: overrides.text ?? "the migration is done",
    fromAgentId: SENDER,
  };
}

beforeEach(() => {
  previousHome = process.env.HARUYUKI_HOME;
  home = mkdtempSync(join(tmpdir(), "haruyuki-process-services-"));
  process.env.HARUYUKI_HOME = home;
  stubConversationList([{ id: CONVERSATION }]);
  // Not the active runtime: `scheduleQueuePump` leaves the item queued.
  setActiveRuntime(null);
});

afterEach(() => {
  if (installed !== null) {
    clearProcessServices(installed);
    installed = null;
  }
  setAgentMessageDeliverer(null);
  setActiveRuntime(null);
  if (previousHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  __testSetBackend(null);
});

describe("channel A delivery through the listener", () => {
  test("queues the message for a conversation runtime it already owns", async () => {
    const runtime = install();
    const scoped = getOrCreateScopedRuntime(runtime, AGENT, CONVERSATION);

    expect(await deliverAgentMessage(message())).toBe("delivered");

    const items = scoped.queueRuntime.items;
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item?.kind).toBe("task_notification");
    if (item?.kind !== "task_notification") {
      throw new Error("the delivered item was not a task notification");
    }
    expect(item.text).toContain("the migration is done");
    // The target must be able to tell an agent from the user.
    expect(item.text).toContain(SENDER);
    expect(item.agentId).toBe(AGENT);
    expect(item.conversationId).toBe(CONVERSATION);
  });

  test("does not create a runtime for a target that is not running", async () => {
    const runtime = install();

    expect(await deliverAgentMessage(message())).toBe("unavailable");

    expect(runtime.conversationRuntimes.size).toBe(0);
    expect(getConversationRuntime(runtime, AGENT, CONVERSATION)).toBeNull();
  });

  test("an existing runtime without a queue runtime is unavailable", async () => {
    const runtime = install();
    const bare = getOrCreateConversationRuntime(runtime, AGENT, CONVERSATION);
    expect(bare.queueRuntime).toBeNull();

    expect(await deliverAgentMessage(message())).toBe("unavailable");
    expect(bare.queueRuntime).toBeNull();
  });

  test("refuses a hidden conversation even when its runtime exists", async () => {
    stubConversationList([{ id: HIDDEN_CONVERSATION, hidden: true }]);
    const runtime = install();
    const scoped = getOrCreateScopedRuntime(
      runtime,
      AGENT,
      HIDDEN_CONVERSATION,
    );

    // `refused`, not `unavailable`: the caller must not fall back to the
    // agent-scoped notes queue, which would reach this agent's next ordinary
    // thread — the write path a hidden conversation is supposed to have none of.
    expect(
      await deliverAgentMessage(
        message({ conversationId: HIDDEN_CONVERSATION }),
      ),
    ).toBe("refused");
    expect(scoped.queueRuntime.items).toEqual([]);
  });

  test("stops delivering when process services are cleared", async () => {
    const runtime = install();
    const scoped = getOrCreateScopedRuntime(runtime, AGENT, CONVERSATION);
    clearProcessServices(runtime);
    installed = null;

    expect(await deliverAgentMessage(message())).toBe("unavailable");
    expect(scoped.queueRuntime.items).toEqual([]);
  });
});
