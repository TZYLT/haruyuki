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
