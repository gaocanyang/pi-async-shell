// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { bootId, lockHolderLiveness, processIdentity } from "./platform/identity.ts";
import type { RegistryPaths } from "./paths.ts";

export interface LockHolder {
  pid: number;
  start: number;
  bootId: string;
  sessionId: string;
  acquiredAt: number;
  ownerToken: string;
}

export interface LockResult {
  owned: boolean;
  holder?: LockHolder;
  reason?: string;
}

export function acquireWorkspaceLock(paths: RegistryPaths, sessionId: string): LockResult {
  const identity = { bootId: bootId(), pid: process.pid };
  const start = readStart(process.pid);
  if (start === undefined) return { owned: false, reason: "cannot read own process identity" };
  const holder: LockHolder = {
    ...identity,
    start,
    sessionId,
    acquiredAt: Date.now(),
    ownerToken: randomBytes(16).toString("hex"),
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      writeFileSync(paths.lockFile, JSON.stringify(holder), { flag: "wx" });
      return { owned: true, holder };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return { owned: false, reason: String(error) };
      const found = readLockEntry(paths);
      if (!found) continue;
      const liveness = found.holder ? lockHolderLiveness(found.holder) : "dead";
      if (liveness === "alive") {
        return { owned: false, holder: found.holder, reason: "another process owns this workspace" };
      }
      if (liveness === "unknown") {
        return { owned: false, reason: "cannot verify workspace lock holder liveness" };
      }
      if (!removeStaleLockIfUnchanged(paths, found.raw)) {
        const current = readLock(paths);
        if (!current) continue;
        const currentLiveness = lockHolderLiveness(current);
        if (currentLiveness === "alive") {
          return { owned: false, holder: current, reason: "another process owns this workspace" };
        }
        if (currentLiveness === "unknown") {
          return { owned: false, reason: "cannot verify workspace lock holder liveness" };
        }
      }
    }
  }
  return { owned: false, reason: "could not acquire the workspace lock" };
}

const TRANSIENT_LOCK_FAILURES = new Set([
  "cannot read own process identity",
  "cannot verify workspace lock holder liveness",
  "could not acquire the workspace lock",
]);

export async function acquireWorkspaceLockAsync(
  paths: RegistryPaths,
  sessionId: string,
  options?: { timeoutMs?: number; retryDelayMs?: number },
): Promise<LockResult> {
  const deadline = Date.now() + (options?.timeoutMs ?? 8_000);
  const retryDelayMs = options?.retryDelayMs ?? 250;
  let result = acquireWorkspaceLock(paths, sessionId);
  while (!result.owned && result.reason && TRANSIENT_LOCK_FAILURES.has(result.reason) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    result = acquireWorkspaceLock(paths, sessionId);
  }
  return result;
}

export function readLock(paths: RegistryPaths): LockHolder | undefined {
  return readLockEntry(paths)?.holder;
}

export function releaseWorkspaceLock(paths: RegistryPaths, ownerToken: string): void {
  if (!ownerToken) return;
  const temporary = `${paths.lockFile}.release-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(paths.lockFile, temporary);
  } catch {
    return;
  }
  const existing = readLockFile(temporary);
  if (existing && existing.pid === process.pid && existing.ownerToken === ownerToken) {
    safeUnlink(temporary);
    return;
  }
  restoreLock(temporary, paths.lockFile);
}

export function removeStaleLockIfUnchanged(
  paths: RegistryPaths,
  expectedRaw: string,
  hooks?: { afterRename?: () => void },
): boolean {
  const temporary = `${paths.lockFile}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(paths.lockFile, temporary);
  } catch {
    return false;
  }
  hooks?.afterRename?.();
  let movedRaw: string | undefined;
  try {
    movedRaw = readFileSync(temporary, "utf8");
  } catch {}
  if (movedRaw === expectedRaw) {
    safeUnlink(temporary);
    return true;
  }
  restoreLock(temporary, paths.lockFile);
  return false;
}

function readLockEntry(paths: RegistryPaths): { raw: string; holder?: LockHolder } | undefined {
  try {
    const raw = readFileSync(paths.lockFile, "utf8");
    return { raw, holder: parseLock(raw) };
  } catch {
    return undefined;
  }
}

function parseLock(raw: string): LockHolder | undefined {
  try {
    const parsed = JSON.parse(raw) as LockHolder | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    if (typeof parsed.pid !== "number" || typeof parsed.start !== "number") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function readLockFile(path: string): LockHolder | undefined {
  try {
    return parseLock(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function restoreLock(temporary: string, lockFile: string): void {
  try {
    linkSync(temporary, lockFile);
  } catch {}
  safeUnlink(temporary);
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function readStart(pid: number): number | undefined {
  return processIdentity(pid)?.start;
}
