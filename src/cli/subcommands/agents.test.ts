import { describe, expect, test } from "bun:test";
import { runAgentsSubcommand } from "@/cli/subcommands/agents";
import { buildAgentConfigReport } from "@/cli/subcommands/model";

function captureConsole(): {
  err: string[];
  out: string[];
  restore: () => void;
} {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(" "));
  };
  return {
    err,
    out,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

describe("buildAgentConfigReport", () => {
  test("reports agent defaults and redacts credential fields", () => {
    const report = buildAgentConfigReport(
      {
        id: "agent-test",
        name: "Tutor",
        model: "letta/auto",
        context_window_limit: 140000,
        model_settings: {
          provider_type: "openai",
          max_output_tokens: 28000,
          api_key: "secret-key",
          auth_token: "secret-token",
        },
        llm_config: {
          context_window: 140000,
          credentials: "not-safe",
        },
        system: "compiled prompt",
      },
      null,
    );

    expect(report).toEqual({
      agent: {
        id: "agent-test",
        name: "Tutor",
        model: "letta/auto",
        context_window_limit: 140000,
        model_settings: {
          provider_type: "openai",
          max_output_tokens: 28000,
          api_key: "[redacted]",
          auth_token: "[redacted]",
        },
        llm_config: { context_window: 140000 },
      },
      conversation: null,
      effective: {
        scope: "agent",
        model: "letta/auto",
        context_window_limit: 140000,
        model_settings: {
          provider_type: "openai",
          max_output_tokens: 28000,
          api_key: "[redacted]",
          auth_token: "[redacted]",
        },
      },
      note: "model is the configured handle; router handles do not identify the underlying model selected for one inference",
    });
    expect(JSON.stringify(report)).not.toContain("secret-key");
    expect(JSON.stringify(report)).not.toContain("secret-token");
    expect(JSON.stringify(report)).not.toContain("compiled prompt");
  });

  test("reports conversation overrides with their parent agent", () => {
    const report = buildAgentConfigReport(
      {
        id: "agent-test",
        model: "letta/auto",
        model_settings: { provider_type: "openai" },
      },
      {
        id: "conv-test",
        agent_id: "agent-test",
        model: "anthropic/claude-sonnet-4-6",
        model_settings: {
          provider_type: "anthropic",
          effort: "high",
        },
      },
    );

    expect(report).toMatchObject({
      agent: {
        id: "agent-test",
        model: "letta/auto",
      },
      conversation: {
        id: "conv-test",
        agent_id: "agent-test",
        model: "anthropic/claude-sonnet-4-6",
      },
      effective: {
        scope: "conversation",
        model: "anthropic/claude-sonnet-4-6",
        model_settings: {
          provider_type: "anthropic",
          effort: "high",
        },
      },
    });
  });

  test("reports a context-only conversation override without replacing the model", () => {
    const report = buildAgentConfigReport(
      {
        id: "agent-test",
        model: "letta/auto",
        context_window_limit: 140000,
        model_settings: { provider_type: "openai" },
      },
      {
        id: "conv-test",
        agent_id: "agent-test",
        model: null,
        context_window_limit: 64000,
      },
    );
    expect(report).toMatchObject({
      agent: { context_window_limit: 140000 },
      conversation: { model: null, context_window_limit: 64000 },
      effective: {
        scope: "conversation",
        model: "letta/auto",
        context_window_limit: 64000,
        model_settings: { provider_type: "openai" },
      },
    });
  });

  test("falls back to agent defaults when the conversation has no override", () => {
    const report = buildAgentConfigReport(
      {
        id: "agent-test",
        model: "letta/auto",
        model_settings: { provider_type: "openai" },
      },
      {
        id: "conv-test",
        agent_id: "agent-test",
        model: null,
        context_window_limit: null,
      },
    );

    expect(report).toMatchObject({
      conversation: {
        id: "conv-test",
        agent_id: "agent-test",
        model: null,
        context_window_limit: null,
      },
      effective: {
        scope: "agent",
        model: "letta/auto",
        model_settings: { provider_type: "openai" },
      },
    });
  });
});

describe("agents subcommand --body wiring", () => {
  test("documents --body in create help", async () => {
    const output = captureConsole();
    let exitCode = 0;
    try {
      exitCode = await runAgentsSubcommand(["create", "--help"]);
    } finally {
      output.restore();
    }

    expect(exitCode).toBe(0);
    expect(output.err).toEqual([]);
    const usage = output.out.join("\n");
    expect(usage).toContain("--body <file|->");
    expect(usage).toContain('from stdin when the value is "-"');
    expect(usage).toContain("Mutually exclusive");
  });

  test("exits 1 when --body is combined with --name", async () => {
    const output = captureConsole();
    let exitCode = 0;
    try {
      exitCode = await runAgentsSubcommand([
        "create",
        "--body",
        "-",
        "--name",
        "bespoke",
      ]);
    } finally {
      output.restore();
    }

    expect(exitCode).toBe(1);
    expect(output.err).toEqual(["--body cannot be combined with --name"]);
  });
});
