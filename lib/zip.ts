import { inflateRawSync } from "node:zlib";

const MAX_ENTRY = 256 * 1024 * 1024;
const MAX_TOTAL = 512 * 1024 * 1024;
const MAX_RATIO = 200;

type Entry = { method: number; comp: number; size: number; local: number };
export type Zip = { names: string[]; has(name: string): boolean; read(name: string): Buffer | undefined; text(name: string): string | undefined };

// Reads the central directory only; entries inflate on demand under size and ratio limits.
export function openZip(buf: Buffer): Zip {
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--)
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	if (eocd < 0) throw new Error("not a zip archive");
	const count = buf.readUInt16LE(eocd + 10);
	let p = buf.readUInt32LE(eocd + 16);
	if (count === 0xffff || p === 0xffffffff) throw new Error("ZIP64 archives are not supported");
	const entries = new Map<string, Entry>();
	for (let i = 0; i < count; i++) {
		if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip directory");
		const n = buf.readUInt16LE(p + 28);
		const name = buf.toString("utf8", p + 46, p + 46 + n);
		entries.set(name, {
			method: buf.readUInt16LE(p + 10),
			comp: buf.readUInt32LE(p + 20),
			size: buf.readUInt32LE(p + 24),
			local: buf.readUInt32LE(p + 42),
		});
		p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
	}
	let total = 0;
	const read = (name: string): Buffer | undefined => {
		const e = entries.get(name);
		if (!e) return undefined;
		if (e.size > MAX_ENTRY || (e.size > 1e6 && e.comp > 0 && e.size / e.comp > MAX_RATIO)) throw new Error(`zip entry ${name} exceeds size limits`);
		total += e.size;
		if (total > MAX_TOTAL) throw new Error("zip expands beyond 512 MiB");
		if (buf.readUInt32LE(e.local) !== 0x04034b50) throw new Error(`corrupt zip entry ${name}`);
		const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
		const data = buf.subarray(start, start + e.comp);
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
