import { describe, expect, test } from "bun:test";
import {
  findSelfMatchingProcessQuery,
  selfMatchingProcessQueryMessage,
} from "./self-matching-pgrep";

const isLinux = process.platform === "linux";

describe("findSelfMatchingProcessQuery", () => {
  test("flags a plain pgrep -f query", () => {
    expect(findSelfMatchingProcessQuery("pgrep -f vite", "linux")).toEqual({
      tool: "pgrep",
      pattern: "vite",
    });
  });

  test("flags pkill -f", () => {
    expect(findSelfMatchingProcessQuery("pkill -f server.js", "linux")).toEqual(
      {
        tool: "pkill",
        pattern: "server.js",
      },
    );
  });

  test("flags a combined short cluster such as -af", () => {
    expect(findSelfMatchingProcessQuery("pgrep -af node", "linux")).toEqual({
      tool: "pgrep",
      pattern: "node",
    });
  });

  test("flags a query inside a while loop body", () => {
    expect(
      findSelfMatchingProcessQuery(
        "while ! pgrep -f worker.py; do sleep 1; done",
        "linux",
      ),
    ).toEqual({ tool: "pgrep", pattern: "worker.py" });
  });

  test("flags a query inside an until loop body", () => {
    expect(
      findSelfMatchingProcessQuery(
        "until pgrep -f worker.py > /dev/null; do sleep 1; done",
        "linux",
      ),
    ).toEqual({ tool: "pgrep", pattern: "worker.py" });
  });

  test("flags a query behind a keyword and an assignment prefix", () => {
    expect(
      findSelfMatchingProcessQuery(
        "if true; then FOO=1 pgrep -f build; fi",
        "linux",
      ),
    ).toEqual({ tool: "pgrep", pattern: "build" });
  });

  test("flags a query invoked by absolute path", () => {
    expect(
      findSelfMatchingProcessQuery("/usr/bin/pgrep -f nginx", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "nginx" });
  });

  test("flags --full", () => {
    expect(findSelfMatchingProcessQuery("pgrep --full nginx", "linux")).toEqual(
      {
        tool: "pgrep",
        pattern: "nginx",
      },
    );
  });

  test("skips a value-taking option and still finds the pattern", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -u root -f daemon", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "daemon" });
  });

  test("skips a bare signal argument before -f", () => {
    expect(findSelfMatchingProcessQuery("pkill -9 -f daemon", "linux")).toEqual(
      {
        tool: "pkill",
        pattern: "daemon",
      },
    );
  });

  test("does not read a real signal name as the pattern", () => {
    // Signals are two or more characters; none of these may be mistaken for a
    // value-taking short option either.
    for (const signal of ["-HUP", "-TERM", "-KILL", "-USR1", "-SIGTERM"]) {
      expect(
        findSelfMatchingProcessQuery(`pkill ${signal} -f node`, "linux"),
      ).toEqual({ tool: "pkill", pattern: "node" });
    }
  });

  // Regression (A-04 review): a single uppercase letter matched SIGNAL_TOKEN,
  // so the option's value became the pattern and `-f` was never seen — the
  // guard silently returned null for each of these. Kept one per option so a
  // reintroduced signal regex fails on the specific option, not just the first.
  test("does not read -P (parent) as a signal", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -P 123 -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
  });

  test("does not read -F (pidfile) as a signal", () => {
    expect(
      findSelfMatchingProcessQuery("pkill -F /tmp/pids -f node", "linux"),
    ).toEqual({ tool: "pkill", pattern: "node" });
  });

  test("does not read -U (uid) as a signal", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -U root -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
  });

  test("does not read -G (group) as a signal", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -G 100 -f worker", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "worker" });
  });

  test("keeps handling an attached value such as -P123", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -P123 -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
  });

  test("skips value-taking long options instead of taking their value as the pattern", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep --parent 123 -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
    expect(
      findSelfMatchingProcessQuery("pgrep --uid root -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
    expect(
      findSelfMatchingProcessQuery("pgrep --pidfile /tmp/pid -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
    // A switch that takes no value must not swallow the following `-f`.
    expect(
      findSelfMatchingProcessQuery("pgrep --newest -f vite", "linux"),
    ).toEqual({ tool: "pgrep", pattern: "vite" });
  });

  test("treats a token after a value option as that option's value", () => {
    // `-f` here is the delimiter value, not the full-match switch, so the
    // query does not match command lines and must not be refused.
    expect(
      findSelfMatchingProcessQuery("pgrep -d -f vite", "linux"),
    ).toBeNull();
    expect(findSelfMatchingProcessQuery("pgrep -d, -f vite", "linux")).toEqual({
      tool: "pgrep",
      pattern: "vite",
    });
  });

  test("accepts a bracketed pattern that does not match itself", () => {
    expect(
      findSelfMatchingProcessQuery('pkill -f "[r]unall.py"', "linux"),
    ).toBeNull();
  });

  test("ignores a query without -f", () => {
    expect(findSelfMatchingProcessQuery("pgrep node", "linux")).toBeNull();
  });

  test("ignores pgrep in argument position", () => {
    expect(
      findSelfMatchingProcessQuery("grep pgrep notes.md", "linux"),
    ).toBeNull();
    expect(
      findSelfMatchingProcessQuery('echo "pgrep -f node"', "linux"),
    ).toBeNull();
  });

  test("ignores a query with no pattern operand", () => {
    expect(findSelfMatchingProcessQuery("pgrep -f", "linux")).toBeNull();
    expect(
      findSelfMatchingProcessQuery("pgrep -u root -f", "linux"),
    ).toBeNull();
  });

  test("lets a variable pattern through", () => {
    // The pattern is only known at run time, so it cannot be judged here.
    expect(
      findSelfMatchingProcessQuery('pgrep -f "$SERVICE"', "linux"),
    ).toBeNull();
  });

  test("ignores a regex that cannot match its own command line", () => {
    expect(
      findSelfMatchingProcessQuery("pgrep -f '^vite$'", "linux"),
    ).toBeNull();
  });

  test("returns null on non-Linux platforms", () => {
    const command = "pgrep -f vite";
    expect(findSelfMatchingProcessQuery(command, "darwin")).toBeNull();
    expect(findSelfMatchingProcessQuery(command, "win32")).toBeNull();
    expect(findSelfMatchingProcessQuery(command, "freebsd")).toBeNull();
  });

  test("short-circuits commands that never mention pgrep or pkill", () => {
    expect(findSelfMatchingProcessQuery("npm run build", "linux")).toBeNull();
  });

  test.skipIf(!isLinux)(
    "matches the shell that would run the query",
    async () => {
      // Real self-match: pgrep reads the command line of the shell running it.
      const probe = "a04-self-match-probe";
      const child = Bun.spawn(["bash", "-c", `pgrep -f "${probe}"`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(child.stdout).text();
      await child.exited;
      expect(stdout.trim().length).toBeGreaterThan(0);
      expect(
        findSelfMatchingProcessQuery(`pgrep -f "${probe}"`, "linux"),
      ).toEqual({ tool: "pgrep", pattern: probe });
    },
  );
});

describe("selfMatchingProcessQueryMessage", () => {
  test("offers both rewrites", () => {
    const message = selfMatchingProcessQueryMessage({
      tool: "pkill",
      pattern: "vite",
    });
    expect(message).toContain("wait <pid>");
    expect(message).toContain("pkill -f [v]ite");
    expect(message).toContain("pkill -f vite");
  });

  test("falls back to a generic example for an unbracketable pattern", () => {
    const message = selfMatchingProcessQueryMessage({
      tool: "pgrep",
      pattern: ".*node",
    });
    expect(message).toContain("pgrep -f [t]est");
  });
});
