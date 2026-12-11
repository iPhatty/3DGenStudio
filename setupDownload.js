// The Setup Wizard's model downloader.
//
// Streams a file to <dest>.part, resumes it with Range requests across retries
// and wizard runs, and only renames it into place once its sha256 and size match
// the setup manifest (setupManifest.js expectedContentOf). Some manifest files
// are PyTorch pickles, so a swapped file is code execution when ComfyUI loads
// it, not just a broken model.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export async function fileSizeOrNull(targetPath) {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

// Multi-GB model files from Hugging Face's CDN regularly stall or drop mid-stream
// (undici's UND_ERR_BODY_TIMEOUT after 5 silent minutes, ECONNRESET, "terminated").
// So the `.part` file is never thrown away on a network error: each attempt asks
// for the remaining bytes with a Range header and appends, and a later wizard run
// resumes from whatever an earlier (crashed) run left behind.
const SETUP_DOWNLOAD_STALL_MS = 60000;
const SETUP_DOWNLOAD_RETRY_WAITS_MS = [3000, 10000, 20000, 30000, 60000, 60000, 120000, 120000];

class PermanentDownloadError extends Error {}

// The finished file is not the one the setup manifest pins. Never retried: the
// .part is deleted so no later attempt or wizard run can resume onto bad bytes.
export class DownloadVerificationError extends Error {}

function parseContentRange(value) {
  // "bytes 100-199/1000" or "bytes */1000"
  const match = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!match) return null;
  return {
    start: match[1] != null ? Number(match[1]) : null,
    total: match[3] !== '*' ? Number(match[3]) : null
  };
}

// Null when `actual` ({ sha256, bytes }) is the file the manifest expects,
// otherwise a message naming both. sha256 may be null when the size is already
// wrong (no point hashing it).
export function verifyDownloadedContent(expected, actual) {
  if (actual.bytes !== expected.bytes) {
    return `Downloaded file is ${actual.bytes} bytes, the setup manifest expects ${expected.bytes}`;
  }
  if (actual.sha256 !== expected.sha256) {
    return `Downloaded file has sha256 ${actual.sha256}, the setup manifest expects ${expected.sha256}`;
  }
  return null;
}

async function sha256OfFile(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function downloadAttempt(url, tempPath, onChunk) {
  const offset = (await fileSizeOrNull(tempPath)) || 0;
  const controller = new AbortController();
  let stallTimer = null;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(new Error(`No data received for ${SETUP_DOWNLOAD_STALL_MS / 1000}s`)), SETUP_DOWNLOAD_STALL_MS);
  };

  armStallTimer();
  try {
    const response = await fetch(url, {
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
      signal: controller.signal
    });

    if (response.status === 416) {
      // Range starts at/after the end: the .part is either already complete or
      // longer than the file (upstream changed). Either way this response has no body.
      const range = parseContentRange(response.headers.get('content-range'));
      await response.body?.cancel().catch(() => {});
      if (range?.total != null && range.total === offset) {
        return { receivedBytes: offset, totalBytes: offset, complete: true };
      }
      await fs.unlink(tempPath).catch(() => {});
      throw new Error('Partial download did not match the remote file; restarting from scratch');
    }

    if (!response.ok || !response.body) {
      const err = new Error(`Download failed (${response.status} ${response.statusText})`);
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      throw transient ? err : Object.assign(new PermanentDownloadError(err.message), { status: response.status });
    }

    let startAt = 0;
    let totalBytes = Number(response.headers.get('content-length')) || 0;
    if (response.status === 206) {
      const range = parseContentRange(response.headers.get('content-range'));
      if (range?.start !== offset) {
        await response.body.cancel().catch(() => {});
        await fs.unlink(tempPath).catch(() => {});
        throw new Error('Server resumed at an unexpected offset; restarting from scratch');
      }
      startAt = offset;
      totalBytes = range.total ?? (offset + totalBytes);
    }
    // A 200 means the server ignored the Range header: start the file over.

    const writeStream = createWriteStream(tempPath, { flags: startAt > 0 ? 'a' : 'w' });
    let receivedBytes = startAt;
    try {
      onChunk?.(receivedBytes, totalBytes);
      for await (const chunk of response.body) {
        armStallTimer();
        if (!writeStream.write(chunk)) {
          await new Promise(resolve => writeStream.once('drain', resolve));
        }
        receivedBytes += chunk.length;
        onChunk?.(receivedBytes, totalBytes);
      }
    } finally {
      await new Promise(resolve => writeStream.end(resolve));
    }

    if (totalBytes > 0 && receivedBytes < totalBytes) {
      throw new Error(`Connection closed early (${receivedBytes} of ${totalBytes} bytes)`);
    }
    return { receivedBytes, totalBytes, complete: true };
  } catch (err) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw err;
  } finally {
    clearTimeout(stallTimer);
  }
}

// Hashes the whole .part from disk, so bytes from earlier attempts and earlier
// wizard runs are covered too, and only then renames it into place.
async function verifyAndPlace(tempPath, destinationPath, expected, onVerify) {
  onVerify?.();
  const bytes = await fileSizeOrNull(tempPath);
  const sha256 = bytes === expected.bytes ? await sha256OfFile(tempPath) : null;
  const problem = verifyDownloadedContent(expected, { sha256, bytes });
  if (problem) {
    await fs.unlink(tempPath).catch(() => {});
    throw new DownloadVerificationError(`${problem}. The download was deleted; it may have been altered or replaced upstream.`);
  }
  await fs.rename(tempPath, destinationPath);
}

// `expected` is { sha256, bytes } from the setup manifest. Without it nothing is
// fetched: an unverifiable model file is never put in place.
export async function downloadFileWithProgress(url, destinationPath, {
  expected,
  onChunk,
  onRetry,
  onVerify,
  retryWaitsMs = SETUP_DOWNLOAD_RETRY_WAITS_MS
} = {}) {
  if (!expected) {
    throw new DownloadVerificationError('The setup manifest has no Sha256/Bytes for this file, so it cannot be verified; not downloading it');
  }
  const tempPath = `${destinationPath}.part`;
  let failuresWithoutProgress = 0;

  for (;;) {
    let sizeBefore = (await fileSizeOrNull(tempPath)) || 0;
    if (sizeBefore > expected.bytes) {
      // Longer than the file can be: not a prefix of it, so resuming would
      // only append to bytes that are already wrong.
      await fs.unlink(tempPath).catch(() => {});
      sizeBefore = 0;
    }
    try {
      const result = await downloadAttempt(url, tempPath, onChunk);
      await verifyAndPlace(tempPath, destinationPath, expected, onVerify);
      return { receivedBytes: result.receivedBytes, totalBytes: result.totalBytes };
    } catch (err) {
      if (err instanceof PermanentDownloadError || err instanceof DownloadVerificationError) throw err;
      // The retry budget only counts attempts that got nowhere, so a flaky
      // connection that keeps making progress can take as many resumes as it needs.
      const sizeAfter = (await fileSizeOrNull(tempPath)) || 0;
      failuresWithoutProgress = sizeAfter > sizeBefore ? 0 : failuresWithoutProgress + 1;
      if (failuresWithoutProgress > retryWaitsMs.length) {
        err.message = `${err.message || err} — the partial file was kept, so starting the download again resumes it`;
        throw err;
      }
      const waitMs = retryWaitsMs[Math.max(0, failuresWithoutProgress - 1)];
      const reason = err.cause?.code || err.code || err.message || String(err);
      console.warn(`[setup] ${path.basename(destinationPath)}: ${reason} — resuming in ${waitMs / 1000}s`);
      onRetry?.({ reason, waitMs, attempt: failuresWithoutProgress, maxAttempts: retryWaitsMs.length });
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
}
