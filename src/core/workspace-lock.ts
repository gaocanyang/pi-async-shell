// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { bootId, identityAlive, processIdentity, refreshProcessCache } from "./platform/identity.ts";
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
      publishLock(paths.lockFile, holder);
      return { owned: true, holder };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return { owned: false, reason: String(error) };
      const existing = readLock(paths);
      if (existing && lockHolderAlive(existing)) {
        return { owned: false, holder: existing, reason: "another process owns this workspace" };
      }
      if (!removeStaleLock(paths, existing)) {
        const current = readLock(paths);
        if (current && lockHolderAlive(current)) {
          return { owned: false, holder: current, reason: "another process owns this workspace" };
        }
      }
    }
  }
  return { owned: false, reason: "could not acquire the workspace lock" };
}

export function readLock(paths: RegistryPaths): LockHolder | undefined {
  try {
    const raw = readFileSync(paths.lockFile, "utf8");
    const parsed = JSON.parse(raw) as LockHolder;
    if (typeof parsed.pid !== "number" || typeof parsed.start !== "number") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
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

function removeStaleLock(paths: RegistryPaths, expected: LockHolder | undefined): boolean {
  const temporary = `${paths.lockFile}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    linkSync(paths.lockFile, temporary);
  } catch {
    return false;
  }
  try {
    const moved = readLockFile(temporary);
    const sameRecord = expected
      ? moved?.pid === expected.pid && moved.start === expected.start && moved.ownerToken === expected.ownerToken
      : !moved;
    if (!sameRecord) return false;
    try {
      const current = lstatSync(paths.lockFile);
      const linked = lstatSync(temporary);
      if (current.dev !== linked.dev || current.ino !== linked.ino) return false;
      safeUnlink(paths.lockFile);
      return true;
    } catch {
      return false;
    }
  } finally {
    safeUnlink(temporary);
  }
}

function publishLock(lockFile: string, holder: LockHolder): void {
  const candidate = `${lockFile}.candidate-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(candidate, JSON.stringify(holder), { flag: "wx" });
  try {
    linkSync(candidate, lockFile);
  } finally {
    safeUnlink(candidate);
  }
}

function readLockFile(path: string): LockHolder | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockHolder;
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
  const first = processIdentity(pid)?.start;
  if (first !== undefined || process.platform !== "win32") return first;
  refreshProcessCache();
  return processIdentity(pid)?.start;
}

function lockHolderAlive(holder: LockHolder): boolean {
  const identity = { bootId: holder.bootId, pid: holder.pid, start: holder.start };
  if (process.platform !== "win32") return identityAlive(identity);
  refreshProcessCache();
  if (!identityAlive(identity)) return false;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  refreshProcessCache();
  return identityAlive(identity);
}
