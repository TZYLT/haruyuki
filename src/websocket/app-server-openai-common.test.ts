import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { __testSetBackend, type Backend } from "@/backend";
import { handleListModels } from "@/websocket/app-server-openai-common";

interface CapturedResponse {
  status?: number;
  body?: { data?: Array<{ id: string }> };
}

function captureResponse(captured: CapturedResponse): ServerResponse {
  return {
    writeHead(status: number) {
      captured.status = status;
    },
    end(payload: string) {
      captured.body = JSON.parse(payload) as CapturedResponse["body"];
    },
  } as unknown as ServerResponse;
}

async function listedModelIds(): Promise<string[]> {
  const captured: CapturedResponse = {};
  await handleListModels(captureResponse(captured));
  expect(captured.status).toBe(200);
  return (captured.body?.data ?? []).map((model) => model.id);
}

function fakeAgents(count: number): Array<{ id: string; name: string }> {
  return Array.from({ length: count }, (_, index) => ({
    id: `agent-${index}`,
    name: `name-${index}`,
  }));
}

/** SDK pages are async-iterable across every page, not a first-page array. */
function pagedAgents(
  pages: Array<Array<{ id: string; name: string }>>,
): AsyncIterable<{ id: string; name: string }> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const page of pages) yield* page;
    },
  };
}

describe("app-server openai agent listing", () => {
  afterEach(() => {
    __testSetBackend(null);
  });

  test("asks the backend for at most 200 agents per page", async () => {
    const limits: unknown[] = [];
    __testSetBackend({
      listAgents: async (body?: { limit?: number }) => {
        limits.push(body?.limit);
        return { items: [] } as never;
      },
    } as unknown as Backend);

    expect(await listedModelIds()).toEqual([]);
    expect(limits).toEqual([200]);
  });

  test("advertises at most 200 model ids when the backend has 401 agents", async () => {
    const agents = pagedAgents([fakeAgents(401)]);
    __testSetBackend({
      listAgents: async () => agents as never,
    } as unknown as Backend);

    const ids = await listedModelIds();

    expect(ids).toHaveLength(200);
    expect(ids).toContain("name-0");
    expect(ids).not.toContain("name-200");
  });

  test("follows every async page until the 200-agent cap", async () => {
    const pages = [
      fakeAgents(50),
      fakeAgents(50).map((agent) => ({
        id: `${agent.id}-b`,
        name: `${agent.name}-b`,
      })),
      fakeAgents(50).map((agent) => ({
        id: `${agent.id}-c`,
        name: `${agent.name}-c`,
      })),
    ];
    __testSetBackend({
      listAgents: async () => pagedAgents(pages) as never,
    } as unknown as Backend);

    const ids = await listedModelIds();

    expect(ids).toHaveLength(150);
    expect(ids).toContain("name-0");
    expect(ids).toContain("name-49-c");
  });
});
