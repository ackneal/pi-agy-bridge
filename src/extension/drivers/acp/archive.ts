import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, lstat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import yauzl, { type Entry, type ZipFile } from "yauzl";

function openArchive(file: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, zip) =>
      error ? reject(error) : resolve(zip),
    );
  });
}

function nextEntry(zip: ZipFile): Promise<Entry | null> {
  return new Promise((resolve, reject) => {
    const onEntry = (entry: Entry) => { cleanup(); resolve(entry); };
    const onEnd = () => { cleanup(); resolve(null); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const cleanup = () => {
      zip.removeListener("entry", onEntry);
      zip.removeListener("end", onEnd);
      zip.removeListener("error", onError);
    };
    zip.once("entry", onEntry);
    zip.once("end", onEnd);
    zip.once("error", onError);
    zip.readEntry();
  });
}

function entryStream(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
  });
}

function safePath(root: string, name: string): string {
  if (!name || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const segments = name.replace(/\/$/, "").split("/");
  if (segments.some((part) => part === ".." || part === "." || part === "" || part.includes("\0"))) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Unsafe archive path: ${name}`);
  return target;
}

export async function extractArchive(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
  if (archivePath.endsWith(".tar.gz") || archivePath.endsWith(".tgz")) {
    return extractTarGz(archivePath, destination, signal);
  }
  return extractZip(archivePath, destination, signal);
}

async function extractZip(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const root = path.resolve(destination);
  await mkdir(root, { recursive: true });
  const zip = await openArchive(archivePath);
  const seen = new Set<string>();
  const directories: Array<{ file: string; mode: number }> = [];
  const abort = () => zip.close();
  signal?.addEventListener("abort", abort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error("Archive extraction aborted");
      const entry = await nextEntry(zip);
      if (!entry) break;
      const name = entry.fileName;
      const target = safePath(root, name);
      const directory = name.endsWith("/");
      const normalized = directory ? name.slice(0, -1) : name;
      if (!normalized || seen.has(normalized)) throw new Error(`Duplicate archive entry: ${name}`);
      seen.add(normalized);
      for (let ancestor = path.dirname(target); ancestor !== root && ancestor.startsWith(root + path.sep); ancestor = path.dirname(ancestor)) {
        const stat = await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (stat && !stat.isDirectory()) throw new Error(`Conflicting archive entry: ${name}`);
      }
      const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const type = unixMode & 0o170000;
      if (type === 0o120000 || (type !== 0 && type !== (directory ? 0o040000 : 0o100000))) {
        throw new Error(`Unsupported archive entry type: ${name}`);
      }
      const mode = unixMode ? unixMode & 0o777 : directory ? 0o755 : 0o644;
      if (directory) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        directories.push({ file: target, mode });
      } else {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const stream = await entryStream(zip, entry);
        await pipeline(stream, createWriteStream(target, { mode, flags: "wx" }), { signal });
        await chmod(target, mode);
      }
    }
    directories.sort((a, b) => b.file.split(path.sep).length - a.file.split(path.sep).length);
    for (const directory of directories) {
      signal?.throwIfAborted();
      await chmod(directory.file, directory.mode);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    zip.close();
  }
}

function readTarString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8");
}

function parseTarOctal(buffer: Buffer, start: number, end: number): number {
  const raw = readTarString(buffer, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar header octal value: ${raw}`);
  return Number.parseInt(raw, 8);
}

function parseTarSize(buffer: Buffer): number {
  const slice = buffer.subarray(124, 136);
  if ((slice[0]! & 0x80) !== 0) {
    let value = BigInt(slice[0]! & 0x7f);
    for (let i = 1; i < slice.length; i++) value = (value << 8n) | BigInt(slice[i]!);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Tar entry exceeds maximum supported size");
    return Number(value);
  }
  return parseTarOctal(buffer, 124, 136);
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarOctal(header, 148, 156);
  let actual = 0;
  for (let i = 0; i < 512; i++) {
    actual += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (actual !== expected) throw new Error("Invalid tar header checksum");
}

function parsePaxRecords(data: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const len = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > data.length) break;
    const record = data.subarray(space + 1, offset + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === "path") result.path = value;
      else if (key === "size") {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed) && parsed >= 0) result.size = parsed;
      }
    }
    offset += len;
  }
  return result;
}

class TarReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private eof = false;

  constructor(stream: NodeJS.ReadableStream) {
    this.iterator = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  }

  private async fill(needed: number): Promise<void> {
    while (this.buffered < needed && !this.eof) {
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        break;
      }
      if (next.value.length > 0) {
        this.chunks.push(next.value);
        this.buffered += next.value.length;
      }
    }
  }

  async readExact(size: number): Promise<Buffer | null> {
    if (size === 0) return Buffer.alloc(0);
    await this.fill(size);
    if (this.buffered === 0) return null;
    if (this.buffered < size) throw new Error("Unexpected end of tar archive");
    return this.take(size);
  }

  async skip(size: number): Promise<void> {
    let remaining = size;
    while (remaining > 0) {
      await this.fill(1);
      if (this.buffered === 0) throw new Error("Unexpected end of tar archive");
      const n = Math.min(remaining, this.buffered);
      this.take(n);
      remaining -= n;
    }
  }

  async *streamExact(size: number): AsyncGenerator<Buffer> {
    let remaining = size;
    while (remaining > 0) {
      await this.fill(1);
      if (this.buffered === 0) throw new Error("Unexpected end of tar archive");
      const head = this.chunks[0]!;
      if (head.length <= remaining) {
        this.chunks.shift();
        this.buffered -= head.length;
        remaining -= head.length;
        yield head;
      } else {
        this.chunks[0] = head.subarray(remaining);
        this.buffered -= remaining;
        const part = head.subarray(0, remaining);
        remaining = 0;
        yield part;
      }
    }
  }

  private take(size: number): Buffer {
    if (this.chunks[0]!.length === size) {
      const head = this.chunks.shift()!;
      this.buffered -= size;
      return head;
    }
    if (this.chunks[0]!.length > size) {
      const head = this.chunks[0]!;
      this.chunks[0] = head.subarray(size);
      this.buffered -= size;
      return head.subarray(0, size);
    }
    const out = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const head = this.chunks[0]!;
      const needed = size - offset;
      if (head.length <= needed) {
        head.copy(out, offset);
        offset += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, needed);
        this.chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.buffered -= size;
    return out;
  }
}

async function extractTarGz(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const root = path.resolve(destination);
  await mkdir(root, { recursive: true });
  const source = createReadStream(archivePath);
  const gunzip = createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const abort = () => {
    source.destroy();
    gunzip.destroy();
  };
  signal?.addEventListener("abort", abort, { once: true });

  const reader = new TarReader(gunzip);
  const seen = new Set<string>();
  const directories: Array<{ file: string; mode: number }> = [];
  let paxNext: { path?: string; size?: number } = {};
  let gnuLongName: string | undefined;

  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error("Archive extraction aborted");
      const header = await reader.readExact(512);
      if (!header) break;
      if (header.every((byte) => byte === 0)) break;

      verifyTarChecksum(header);
      const typeflag = String.fromCharCode(header[156]!);
      const rawSize = parseTarSize(header);
      const size = paxNext.size ?? rawSize;
      const padding = (512 - (size % 512)) % 512;

      if (typeflag === "x") {
        const data = await reader.readExact(rawSize);
        if (!data) throw new Error("Unexpected end of tar archive");
        await reader.skip((512 - (rawSize % 512)) % 512);
        paxNext = { ...paxNext, ...parsePaxRecords(data) };
        continue;
      }
      if (typeflag === "g") {
        await reader.skip(rawSize + ((512 - (rawSize % 512)) % 512));
        continue;
      }
      if (typeflag === "L") {
        const data = await reader.readExact(rawSize);
        if (!data) throw new Error("Unexpected end of tar archive");
        await reader.skip((512 - (rawSize % 512)) % 512);
        const nul = data.indexOf(0);
        gnuLongName = (nul === -1 ? data : data.subarray(0, nul)).toString("utf8");
        continue;
      }

      const rawName = readTarString(header, 0, 100);
      const prefix = readTarString(header, 345, 500);
      const headerName = prefix ? `${prefix}/${rawName}` : rawName;
      const name = paxNext.path ?? gnuLongName ?? headerName;
      paxNext = {};
      gnuLongName = undefined;

      const directory = typeflag === "5";
      const regular = typeflag === "0" || typeflag === "\0";
      if (!directory && !regular) {
        throw new Error(`Unsupported archive entry type: ${name}`);
      }

      const target = safePath(root, name);
      const normalized = directory ? name.replace(/\/$/, "") : name;
      if (!normalized || seen.has(normalized)) throw new Error(`Duplicate archive entry: ${name}`);
      seen.add(normalized);

      for (let ancestor = path.dirname(target); ancestor !== root && ancestor.startsWith(root + path.sep); ancestor = path.dirname(ancestor)) {
        const stat = await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (stat && !stat.isDirectory()) throw new Error(`Conflicting archive entry: ${name}`);
      }

      const mode = parseTarOctal(header, 100, 108) & 0o777 || (directory ? 0o755 : 0o644);
      if (directory) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        directories.push({ file: target, mode });
        if (size > 0) await reader.skip(size + padding);
      } else {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await pipeline(Readable.from(reader.streamExact(size)), createWriteStream(target, { mode, flags: "wx" }), { signal });
        await chmod(target, mode);
        if (padding > 0) await reader.skip(padding);
      }
    }

    directories.sort((a, b) => b.file.split(path.sep).length - a.file.split(path.sep).length);
    for (const directory of directories) {
      signal?.throwIfAborted();
      await chmod(directory.file, directory.mode);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    abort();
  }
}
