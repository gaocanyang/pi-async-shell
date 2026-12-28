// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { identityAlive, processIdentity } from "../src/core/platform/identity.ts";
import { capabilities } from "../src/core/platform/capabilities.ts";
import { ShellRegistry } from "../src/core/registry.ts";
import { resolveShell } from "../src/core/shell-policy.ts";
import type { ShellHandle } from "../src/core/types.ts";
import { acquireWorkspaceLock } from "../src/core/workspace-lock.ts";
import { tempCwd, waitFor } from "./helpers.ts";

const windows = {
  skip: process.platform !== "win32" || (!capabilities.supported && "Windows runtime is not enabled"),
  timeout: 110_000,
};

test("disabled Windows runtime refuses registry creation", {
  skip: process.platform !== "win32" || capabilities.supported,
}, () => {
  assert.throws(
    () => new ShellRegistry({ cwd: tempCwd(), sessionId: "unsupported" }),
    /does not support win32/,
  );
});

const fixture = fileURLToPath(new URL("./fixtures/windows-owner.ts", import.meta.url));

for (const scope of ["session", "workspace"] as const) {
  test("Windows hard owner exit with a " + scope + " pipe", windows, async () => {
    const cwd = tempCwd("pas-windows-");
    const shell = resolveShell();
    assert.match(shell.shell, /bash\.exe$/i, "CI must provide Git Bash");
    const owner = spawn(process.execPath, [fixture, cwd, scope], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(owner, "close");
    let stdout = "";
    let stderr = "";
    let root: ReturnType<typeof processIdentity>;
    owner.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    owner.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    const reader = new ShellRegistry({ cwd, sessionId: "adopter" });
    try {
      assert.equal(await waitFor(() => stdout.includes("\n") || owner.exitCode !== null, 45_000), true, stderr);
      assert.ok(stdout.includes("\n"), stderr);
      const handle = JSON.parse(stdout.trim()) as ShellHandle;
      root = processIdentity(handle.pid!);
      assert.ok(root, "the supervisor must have a verifiable identity");
      owner.kill("SIGKILL");
      await closed;
      if (scope === "session") {
        assert.equal(await waitFor(() => !identityAlive(root!), 45_000, 500), true, "owner EOF must stop the session supervisor");
        return;
      }
      assert.ok(lstatSync(join(reader.paths.workspaceDir, handle.id)).isSymbolicLink(), "promotion uses a junction");
      const lock = acquireWorkspaceLock(reader.paths, "adopter");
      assert.equal(lock.owned, true);
      reader.setWorkspaceOwner(lock.owned, lock.holder?.pid);
      assert.deepEqual((await reader.adoptWorkspace()).adopted, [handle.id]);
      const grep = await reader.read({ id: handle.id, mode: "grep", pattern: "^RFC_READY$" });
      assert.match(grep.text, /RFC_READY/);
      const [result] = await reader.cancel({ ids: handle.id, graceMs: 100 });
      assert.equal(result?.verifiedGone, true);
      assert.match(result?.note ?? "", /windows/i);
      assert.match(result?.note ?? "", /observ|track/i);
    } finally {
      owner.kill("SIGKILL");
      await closed;
      if (root && identityAlive(root)) {
        try { execFileSync("taskkill.exe", ["/PID", String(root.pid), "/T", "/F"], { stdio: "ignore" }); }
        catch {}
      }
      await reader.shutdown("quit");
    }
  });
}

test("ConPTY redraw recording produces the expected fixture viewport", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-conpty-replay-"), sessionId: "conpty-replay" });
  try {
    const handle = await registry.start({ binding: "pty", command: "printf 'progress 10%%\\rprogress 99%%\\n'; printf '\\033[1;1Hfinal frame\\033[K\\n'" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(result.outcomes[0]?.status, "completed");

    const recording = readFileSync(handle.log.combined, "utf8");
    assert.match(recording, /progress 99%/);
    assert.match(recording, /final frame/);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(screen.text, /final frame/);
    assert.doesNotMatch(screen.text, /progress 10%/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("ConPTY accepts input and renders the recorded terminal", windows, async () => {
  const cwd = tempCwd("pas-conpty-");
  const registry = new ShellRegistry({ cwd, sessionId: "conpty" });
  try {
    const handle = await registry.start({ binding: "pty", command: "echo RFC_READY; read -r line; echo got:\"$line\"" });
    const ready = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000, until: { kind: "output", pattern: "RFC_READY" } });
    assert.ok(ready.matched);
    assert.equal((await registry.send({ id: handle.id, text: "test" })).wrote, true);
    assert.equal((await registry.send({ id: handle.id, keys: ["Enter"] })).wrote, true);
    const exit = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(exit.outcomes[0]?.status, "completed");
    const recording = await registry.read({ id: handle.id, stripAnsi: false });
    assert.match(recording.text, /got:test/);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(screen.text, /got:test/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("Git Bash runs multiline and quoted scripts intact", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-bash-multi-"), sessionId: "bash-multi" });
  try {
    const command = [
      "set -euo pipefail",
      "value='single \"double\" $literal'",
      "printf 'ML_BEGIN\\n'",
      "printf 'value=%s\\n' \"$value\"",
      'if [ -n "$value" ]; then',
      "  cat <<'EOF'",
      'heredoc "quoted" $HOME',
      "  second line",
      "EOF",
      "fi",
      "printf 'ML_END\\n'",
    ].join("\n");
    const handle = await registry.start({ command, scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(result.outcomes[0]?.status, "completed", result.outcomes[0]?.error);
    const output = await registry.read({ id: handle.id, stream: "combined", stripAnsi: true });
    assert.match(output.text, /value=single "double" \$literal/);
    assert.match(output.text, /heredoc "quoted" \$HOME/);
    assert.match(output.text, /  second line/);
    assert.match(output.text, /ML_END/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("Git Bash runs commands longer than 16 KB intact on pipe and PTY", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-bash-long-"), sessionId: "bash-long" });
  const tokens = Array.from({ length: 280 }, (_, i) => `tok${String(i).padStart(3, "0")}_${"x".repeat(40)}`);
  const command = [
    "if [ -n \"" + '${PI_ASYNC_SHELL_COMMAND+x}' + "\" ]; then printf 'ENV_LEAK\\n'; exit 7; fi",
    ...tokens.map((token) => `printf '%s\\n' '${token}'`),
  ].join("\n");
  assert.ok(command.length > 16_000);
  try {
    for (const binding of ["pipe", "pty"] as const) {
      const handle = await registry.start({ command, binding, scope: "session" });
      const result = await registry.awaitHandles({ ids: handle.id, waitMs: 45_000 });
      assert.equal(result.outcomes[0]?.status, "completed", `${binding}: ${result.outcomes[0]?.error}`);
      const output = await registry.read({ id: handle.id, stream: "combined", mode: "tail", lines: 2000, maxBytes: 51_200, stripAnsi: true });
      assert.doesNotMatch(output.text, /ENV_LEAK/);
      for (const token of tokens) assert.ok(output.text.includes(token), `${binding} lost token ${token}`);
    }
  } finally {
    await registry.shutdown("quit");
  }
});
