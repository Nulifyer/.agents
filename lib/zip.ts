import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

// The zip-bomb defence. An entry over SMALL_ENTRY may expand at most MAX_RATIO times its compressed size, and all
// reads together at most MAX_RATIO times the archive plus SMALL_ENTRY. The second rule also covers many small entries,
// entries that share compressed data, and an entry read again, so a small archive cannot expand without bound.
const MAX_RATIO = 200;
const SMALL_ENTRY = 1e6;

type Entry = { method: number; comp: number; size: number; local: number };
export type Zip = { names: string[]; has(name: string): boolean; read(name: string): Buffer | undefined; text(name: string): string | undefined };

// Where the archive's bytes come from: one Buffer, or a file read by offset.
type Source = { size: number; read(at: number, length: number): Buffer };

// Reads the central directory only. Entries inflate on demand under the ratio limits.
export function openZip(buf: Buffer): Zip {
	return open({ size: buf.length, read: (at, length) => buf.subarray(at, at + length) });
}

// The same for an archive too large to hold in one Buffer: the directory and each entry are read from the file by
// offset, so memory holds only the directory and the entries asked for.
export function openZipFile(path: string): Zip {
	const size = withFile(path, (fd) => fstatSync(fd).size);
	return open({
		size,
		read: (at, length) =>
			withFile(path, (fd) => {
				const out = Buffer.alloc(Math.max(0, Math.min(length, size - at)));
				let done = 0;
				while (done < out.length) {
					const n = readSync(fd, out, done, out.length - done, at + done);
					if (!n) break;
					done += n;
				}
				return out.subarray(0, done);
			}),
	});
}

function withFile<T>(path: string, use: (fd: number) => T): T {
	const fd = openSync(path, "r");
	try {
		return use(fd);
	} finally {
		closeSync(fd);
	}
}

// A 64-bit little-endian field. Sizes past 2^53 lose precision but stay far beyond any real archive, so the ratio
// rules and the bounds checks still refuse them.
const u64 = (b: Buffer, at: number) => Number(b.readBigUInt64LE(at));

function open(src: Source): Zip {
	// The end record sits in the last 22 bytes plus a comment of up to 65,535 bytes.
	const tailStart = Math.max(0, src.size - 65557);
	const tail = src.read(tailStart, src.size - tailStart);
	let eocd = -1;
	for (let i = tail.length - 22; i >= 0; i--)
		if (tail.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	if (eocd < 0) throw new Error("not a zip archive");
	let count = tail.readUInt16LE(eocd + 10);
	let dirSize = tail.readUInt32LE(eocd + 12);
	let dirAt = tail.readUInt32LE(eocd + 16);
	// ZIP64: a locator just before the end record points to the ZIP64 end record, which holds 64-bit fields.
	// Writers set the classic fields to all ones when they overflow, and some emit ZIP64 records for small archives.
	const locAt = tailStart + eocd - 20;
	const loc = locAt >= 0 ? src.read(locAt, 20) : Buffer.alloc(0);
	const hasLocator = loc.length === 20 && loc.readUInt32LE(0) === 0x07064b50;
	const overflow = count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff;
	if (hasLocator || overflow) {
		const at = hasLocator ? u64(loc, 8) : src.size;
		const rec = at + 56 <= src.size ? src.read(at, 56) : Buffer.alloc(0);
		if (rec.length === 56 && rec.readUInt32LE(0) === 0x06064b50) {
			count = u64(rec, 32);
			dirSize = u64(rec, 40);
			dirAt = u64(rec, 48);
		} else if (overflow && (dirSize === 0xffffffff || dirAt === 0xffffffff)) throw new Error("corrupt zip directory: the ZIP64 end record is missing");
		// Otherwise the classic fields are taken as they stand: an archive of exactly 65,535 entries, or bytes that only
		// looked like a locator.
	}
	if (dirAt + dirSize > src.size) throw new Error("corrupt zip directory");
	const dir = src.read(dirAt, dirSize);
	const entries = new Map<string, Entry>();
	let p = 0;
	for (let i = 0; i < count; i++) {
		if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip directory");
		const n = dir.readUInt16LE(p + 28);
		const extraLen = dir.readUInt16LE(p + 30);
		if (p + 46 + n + extraLen > dir.length) throw new Error("corrupt zip directory");
		const name = dir.toString("utf8", p + 46, p + 46 + n);
		const e: Entry = { method: dir.readUInt16LE(p + 10), comp: dir.readUInt32LE(p + 20), size: dir.readUInt32LE(p + 24), local: dir.readUInt32LE(p + 42) };
		if (e.size === 0xffffffff || e.comp === 0xffffffff || e.local === 0xffffffff) zip64Extra(dir, p + 46 + n, extraLen, e, name);
		entries.set(name, e);
		p += 46 + n + extraLen + dir.readUInt16LE(p + 32);
	}
	let total = 0;
	const read = (name: string): Buffer | undefined => {
		const e = entries.get(name);
		if (!e) return undefined;
		if (e.size > SMALL_ENTRY && e.comp > 0 && e.size / e.comp > MAX_RATIO) throw new Error(`zip entry ${name} expands more than ${MAX_RATIO} times: the file may be a zip bomb`);
		total += e.size;
		if (total > MAX_RATIO * src.size + SMALL_ENTRY) throw new Error(`zip expands to more than ${MAX_RATIO} times its size: the file may be a zip bomb`);
		const head = src.read(e.local, 30);
		if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw new Error(`corrupt zip entry ${name}`);
		const start = e.local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
		const data = src.read(start, e.comp);
		if (e.method === 0) return Buffer.from(data);
		if (e.method === 8) {
			try {
				return inflateRawSync(data, { maxOutputLength: Math.max(e.size, 1) });
			} catch (error) {
				// The declared size bounds the output, so an entry that lies about its size stops there.
				const why = (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? `inflates past its declared ${e.size} bytes` : `does not inflate (${error instanceof Error ? error.message : String(error)})`;
				throw new Error(`zip entry ${name} ${why}: the file is damaged or was altered; save it again from the program that made it`);
			}
		}
		throw new Error(`zip entry ${name} uses unsupported method ${e.method}`);
	};
	return { names: [...entries.keys()], has: (name) => entries.has(name), read, text: (name) => read(name)?.toString("utf8") };
}

// The ZIP64 extended-information extra field (ID 0x0001) holds, in this order, each of the uncompressed size,
// compressed size and local header offset whose classic field is all ones.
function zip64Extra(dir: Buffer, at: number, length: number, e: Entry, name: string): void {
	for (let q = at; q + 4 <= at + length; ) {
		const id = dir.readUInt16LE(q);
		const size = dir.readUInt16LE(q + 2);
		if (id === 0x0001) {
			let v = q + 4;
			const next = () => {
				if (v + 8 > q + 4 + size) throw new Error(`corrupt zip directory: entry ${name} lacks its ZIP64 sizes`);
				const n = u64(dir, v);
				v += 8;
				return n;
			};
			if (e.size === 0xffffffff) e.size = next();
			if (e.comp === 0xffffffff) e.comp = next();
			if (e.local === 0xffffffff) e.local = next();
			return;
		}
		q += 4 + size;
	}
	throw new Error(`corrupt zip directory: entry ${name} lacks its ZIP64 sizes`);
}
