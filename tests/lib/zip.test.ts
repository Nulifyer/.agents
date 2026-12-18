import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { openZip, openZipFile } from "../../lib/zip.ts";

type Entry = { name: string; data: Buffer; method?: 0 | 8; declared?: number };

// Builds a zip in memory. declared overrides the uncompressed size the directory states.
function zip(entries: Entry[]): Buffer {
	const local: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const method = e.method ?? 0;
		const body = method === 8 ? deflateRawSync(e.data) : e.data;
		const n = Buffer.from(e.name);
		const size = e.declared ?? e.data.length;
		const h = Buffer.alloc(30);
		h.writeUInt32LE(0x04034b50, 0);
		h.writeUInt16LE(method, 8);
		h.writeUInt32LE(body.length, 18);
		h.writeUInt32LE(size, 22);
		h.writeUInt16LE(n.length, 26);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(0x02014b50, 0);
		c.writeUInt16LE(method, 10);
		c.writeUInt32LE(body.length, 20);
		c.writeUInt32LE(size, 24);
		c.writeUInt16LE(n.length, 28);
		c.writeUInt32LE(offset, 42);
		local.push(h, n, body);
		central.push(c, n);
		offset += 30 + n.length + body.length;
	}
	const dir = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...local, dir, end]);
}

type Entry64 = { name: string; data: Buffer; method?: 0 | 8; declared?: number };

// Builds a ZIP64 archive the way streaming writers do: all-ones classic fields, the sizes and offsets in the ZIP64
// extra field (ID 0x0001) of each local and central header, then the ZIP64 end record, its locator and the classic end.
function zip64(entries: Entry64[]): Buffer {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	const extra = (...values: number[]) => {
		const b = Buffer.alloc(4 + 8 * values.length);
		b.writeUInt16LE(0x0001, 0);
		b.writeUInt16LE(8 * values.length, 2);
		values.forEach((v, i) => {
			b.writeBigUInt64LE(BigInt(v), 4 + 8 * i);
		});
		return b;
	};
	for (const e of entries) {
		const method = e.method ?? 0;
		const body = method === 8 ? deflateRawSync(e.data) : e.data;
		const n = Buffer.from(e.name);
		const size = e.declared ?? e.data.length;
		const lx = extra(size, body.length);
		const h = Buffer.alloc(30);
		h.writeUInt32LE(0x04034b50, 0);
		h.writeUInt16LE(45, 4);
		h.writeUInt16LE(method, 8);
		h.writeUInt32LE(0xffffffff, 18);
		h.writeUInt32LE(0xffffffff, 22);
		h.writeUInt16LE(n.length, 26);
		h.writeUInt16LE(lx.length, 28);
		const cx = extra(size, body.length, offset);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(0x02014b50, 0);
		c.writeUInt16LE(45, 6);
		c.writeUInt16LE(method, 10);
		c.writeUInt32LE(0xffffffff, 20);
		c.writeUInt32LE(0xffffffff, 24);
		c.writeUInt16LE(n.length, 28);
		c.writeUInt16LE(cx.length, 30);
		c.writeUInt32LE(0xffffffff, 42);
		parts.push(h, n, lx, body);
		central.push(c, n, cx);
		offset += 30 + n.length + lx.length + body.length;
	}
	const dir = Buffer.concat(central);
	return Buffer.concat([...parts, dir, end64(entries.length, dir.length, offset)]);
}

// The ZIP64 end record, its locator and a classic end record whose fields all overflow.
function end64(count: number, dirSize: number, dirAt: number): Buffer {
	const rec = Buffer.alloc(56);
	rec.writeUInt32LE(0x06064b50, 0);
	rec.writeBigUInt64LE(44n, 4);
	rec.writeUInt16LE(45, 12);
	rec.writeUInt16LE(45, 14);
	rec.writeBigUInt64LE(BigInt(count), 24);
	rec.writeBigUInt64LE(BigInt(count), 32);
	rec.writeBigUInt64LE(BigInt(dirSize), 40);
	rec.writeBigUInt64LE(BigInt(dirAt), 48);
	const loc = Buffer.alloc(20);
	loc.writeUInt32LE(0x07064b50, 0);
	loc.writeBigUInt64LE(BigInt(dirAt + dirSize), 8);
	loc.writeUInt32LE(1, 16);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0xffff, 8);
	end.writeUInt16LE(0xffff, 10);
	end.writeUInt32LE(0xffffffff, 12);
	end.writeUInt32LE(0xffffffff, 16);
	return Buffer.concat([rec, loc, end]);
}

describe("openZip", () => {
	test("reads stored and deflated entries by name", () => {
		const z = openZip(
			zip([
				{ name: "a.txt", data: Buffer.from("stored text") },
				{ name: "dir/b.xml", data: Buffer.from("<x>deflated</x>".repeat(50)), method: 8 },
			]),
		);
		expect(z.names).toEqual(["a.txt", "dir/b.xml"]);
		expect(z.text("a.txt")).toBe("stored text");
		expect(z.text("dir/b.xml")).toBe("<x>deflated</x>".repeat(50));
		expect(z.has("missing")).toBe(false);
		expect(z.read("missing")).toBeUndefined();
	});

	test("stops an entry that inflates past its declared size", () => {
		const z = openZip(zip([{ name: "liar.xml", data: Buffer.alloc(50_000, 65), method: 8, declared: 1000 }]));
		expect(() => z.read("liar.xml")).toThrow("zip entry liar.xml inflates past its declared 1000 bytes: the file is damaged or was altered");
	});

	test("refuses an entry whose compression ratio is too high", () => {
		const z = openZip(zip([{ name: "bomb.xml", data: Buffer.alloc(2_000_000, 0), method: 8 }]));
		expect(() => z.read("bomb.xml")).toThrow("zip entry bomb.xml expands more than 200 times: the file may be a zip bomb");
	});

	test("stops many small entries that together expand more than 200 times the archive", () => {
		const entries = Array.from({ length: 40 }, (_, i) => ({ name: `part${i}.xml`, data: Buffer.alloc(900_000, 0), method: 8 as const }));
		const z = openZip(zip(entries));
		expect(() => {
			for (const e of entries) z.read(e.name);
		}).toThrow("zip expands to more than 200 times its size: the file may be a zip bomb");
	});

	test("reads entries past the old 256 MiB entry and 512 MiB total caps when the ratio is ordinary", () => {
		// Incompressible data declared as 400 MiB per entry: a ratio of about 140, so only the old caps refused it.
		const data = randomBytes(3_000_000);
		const declared = 400 * 1024 * 1024;
		const z = openZip(zip([{ name: "a.bin", data, method: 8, declared }, { name: "b.bin", data, method: 8, declared }]));
		expect(z.read("a.bin")?.equals(data)).toBe(true);
		expect(z.read("b.bin")?.equals(data)).toBe(true);
	});

	test("rejects data that is not a zip archive", () => {
		expect(() => openZip(Buffer.from("plain text, not an archive".repeat(3)))).toThrow("not a zip archive");
	});
});

describe("ZIP64", () => {
	test("reads stored and deflated entries whose sizes and offsets are in the ZIP64 extra field", () => {
		const z = openZip(
			zip64([
				{ name: "a.txt", data: Buffer.from("stored text") },
				{ name: "dir/b.xml", data: Buffer.from("<x>deflated</x>".repeat(50)), method: 8 },
			]),
		);
		expect(z.names).toEqual(["a.txt", "dir/b.xml"]);
		expect(z.text("a.txt")).toBe("stored text");
		expect(z.text("dir/b.xml")).toBe("<x>deflated</x>".repeat(50));
	});

	test("reads an archive of 70,000 entries", () => {
		const count = 70_000;
		const central: Buffer[] = [];
		const local: Buffer[] = [];
		let offset = 0;
		for (let i = 0; i < count; i++) {
			const n = Buffer.from(`e${i}`);
			const h = Buffer.alloc(30);
			h.writeUInt32LE(0x04034b50, 0);
			h.writeUInt16LE(n.length, 26);
			const c = Buffer.alloc(46);
			c.writeUInt32LE(0x02014b50, 0);
			c.writeUInt16LE(n.length, 28);
			c.writeUInt32LE(offset, 42);
			local.push(h, n);
			central.push(c, n);
			offset += 30 + n.length;
		}
		const dir = Buffer.concat(central);
		const z = openZip(Buffer.concat([...local, dir, end64(count, dir.length, offset)]));
		expect(z.names.length).toBe(count);
		expect(z.names.at(-1)).toBe("e69999");
		expect(z.read("e69999")?.length).toBe(0);
	});

	test("a 64-bit declared size does not slip past the ratio rule", () => {
		// The low 32 bits say 10 bytes. Read as 32 bits, the entry would pass the ratio rule.
		const z = openZip(zip64([{ name: "bomb.xml", data: Buffer.alloc(50_000, 0), method: 8, declared: 2 ** 32 + 10 }]));
		expect(() => z.read("bomb.xml")).toThrow("zip entry bomb.xml expands more than 200 times: the file may be a zip bomb");
	});

	test("reads a ZIP64 file written by Python's zipfile, from memory and from the file", () => {
		const file = join(import.meta.dir, "fixtures", "zip64.zip");
		for (const z of [openZip(readFileSync(file)), openZipFile(file)]) {
			expect(z.names).toEqual(["a.txt", "dir/b.xml"]);
			expect(z.text("a.txt")).toBe("stored text\n");
			expect(z.text("dir/b.xml")).toBe("<x>deflated</x>".repeat(200));
		}
	});

	test("the file form reads classic archives and keeps the ratio rules", () => {
		const dir = mkdtempSync(join(tmpdir(), "zip-file-"));
		try {
			const file = join(dir, "a.zip");
			writeFileSync(file, zip([{ name: "a.txt", data: Buffer.from("hello") }, { name: "bomb.xml", data: Buffer.alloc(2_000_000, 0), method: 8 }]));
			const z = openZipFile(file);
			expect(z.text("a.txt")).toBe("hello");
			expect(() => z.read("bomb.xml")).toThrow("zip entry bomb.xml expands more than 200 times: the file may be a zip bomb");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
