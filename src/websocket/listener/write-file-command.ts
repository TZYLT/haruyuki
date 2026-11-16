import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  WriteFileCommand,
  WriteFileResponseMessage,
} from "@/types/file-write-protocol";
import { resolveHomeDir } from "@/utils/app-paths";
import { renameAsyncWithRetry } from "@/utils/rename-sync-with-retry";
import { readUtf8TextStrict } from "@/utils/text-files";

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Resolves the target of a base64 write. A leading `~/` (or a bare `~`) is
 * expanded against the listener's home directory; every other path must be
 * absolute, so a client cannot smuggle a write into the listener's cwd.
 */
export function resolveBinaryWritePath(target: string): string {
  if (target === "~" || target.startsWith("~/")) {
    const home = resolveHomeDir();
    const expanded = path.join(home, target.slice(1));
    // `path.join` collapses `..` *before* the result is known, so `~/../x`
    // would land outside the home directory. Re-check containment instead of
    // trusting the join — and compare with `path.relative` rather than a
    // `startsWith(home)` prefix, which would accept the sibling `/home/x-evil`
    // for the home `/home`. Match whole segments so a legitimate `~/..notes`
    // file is not mistaken for a traversal.
    const relative = path.relative(home, expanded);
    const escapes =
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative);
    if (escapes) {
      throw new Error(`write_file path "${target}" escapes the home directory`);
    }
    return expanded;
  }
  if (!path.isAbsolute(target)) {
    throw new Error("write_file requires an absolute path or a ~/ path");
  }
  return path.resolve(target);
}

/**
 * Validates a base64 payload before any filesystem work. `Buffer.from` is
 * lenient (it silently drops characters), so the length-multiple-of-four and
 * alphabet/padding checks are what reject a malformed chunk instead of writing
 * a truncated file.
 */
function decodeBase64Content(content: string): Buffer {
  if (content.length % 4 !== 0 || !BASE64_PATTERN.test(content)) {
    throw new Error("write_file content is not valid base64");
  }
  return Buffer.from(content, "base64");
}

/**
 * Writes base64-decoded bytes directly to disk, creating parent directories.
 * `append` adds the bytes to an existing file so large files can arrive in
 * chunks that each fit in one WebSocket message. `move_to` then renames the
 * finished file into place, so chunks can go to a unique temporary path and the
 * final name only ever holds a complete file (rename replaces an existing
 * destination, matching a normal shell `mv`).
 */
export async function writeBase64File(params: {
  path: string;
  content: string;
  append?: boolean;
  move_to?: string;
  /** Test seam: the platform whose sharing-violation retry rules apply. */
  platform?: NodeJS.Platform;
  /** Test seam: the rename used to publish `move_to`. */
  rename?: (source: string, destination: string) => Promise<void>;
}): Promise<{ path: string; bytesWritten: number }> {
  const bytes = decodeBase64Content(params.content);
  const target = resolveBinaryWritePath(params.path);
  // Resolve the destination before writing so an unusable `move_to` fails
  // without leaving a stray partial file behind.
  const destination =
    params.move_to === undefined
      ? undefined
      : resolveBinaryWritePath(params.move_to);

  await mkdir(path.dirname(target), { recursive: true });
  if (params.append) {
    await appendFile(target, bytes);
  } else {
    await writeFile(target, bytes);
  }

  if (destination === undefined) {
    return { path: target, bytesWritten: bytes.length };
  }

  await mkdir(path.dirname(destination), { recursive: true });
  // `rename` is how the destination is published, so a transient Windows
  // sharing violation (antivirus or an indexer holding the temp file) would
  // otherwise fail a write that has already fully landed on disk.
  await renameAsyncWithRetry(
    target,
    destination,
    params.platform,
    params.rename,
  );
  return { path: destination, bytesWritten: bytes.length };
}

/**
 * UTF-8 write_file path: goes through the agent's Write/Edit tools so text
 * writes keep their CRLF normalisation and error behavior.
 */
export async function writeUtf8FileViaTools(
  filePath: string,
  content: string,
): Promise<void> {
  const { edit } = await import("@/tools/impl/edit");
  const { write } = await import("@/tools/impl/write");

  // Read current content so we can use edit for an atomic
  // read-modify-write that goes through the same code path as
  // the agent's Edit tool (CRLF normalisation, rich errors, etc.).
  let currentContent: string | null = null;
  try {
    currentContent = await readUtf8TextStrict(filePath);
  } catch (readErr) {
    const e = readErr as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") throw readErr;
    // ENOENT -- new file, fall through to write below
  }

  if (currentContent === null) {
    // New file -- use write so directories are created as needed.
    await write({ file_path: filePath, content });
  } else {
    // Existing file -- use edit for a full-content replacement.
    // Normalise line endings before comparing to avoid a spurious
    // "no changes" error when the only difference is CRLF vs LF.
    const normalizedCurrent = currentContent.replace(/\r\n/g, "\n");
    const normalizedNew = content.replace(/\r\n/g, "\n");
    if (normalizedCurrent !== normalizedNew) {
      await edit({
        file_path: filePath,
        old_string: currentContent,
        new_string: content,
      });
    }
    // else: content unchanged -- no-op, still respond success below
  }
}

/**
 * Executes a `write_file` command and returns the success payload. Throwing is
 * deliberate: the caller owns the socket and maps any error onto a
 * `write_file_response` with `success: false`, so this module stays free of
 * transport concerns.
 */
export async function handleWriteFileCommand(
  command: WriteFileCommand,
): Promise<WriteFileResponseMessage> {
  if (command.encoding !== "base64") {
    if (command.append === true || command.move_to !== undefined) {
      throw new Error("write_file append/move_to require base64");
    }
    await writeUtf8FileViaTools(command.path, command.content);
    return {
      type: "write_file_response",
      request_id: command.request_id,
      path: command.path,
      success: true,
    };
  }

  const written = await writeBase64File(command);
  return {
    type: "write_file_response",
    request_id: command.request_id,
    path: written.path,
    bytes_written: written.bytesWritten,
    success: true,
  };
}
