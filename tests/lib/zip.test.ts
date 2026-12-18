import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { openZip } from "../../lib/zip.ts";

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
		expect(() => z.read("bomb.xml")).toThrow("zip entry bomb.xml exceeds size limits");
	});

	test("rejects data that is not a zip archive", () => {
		expect(() => openZip(Buffer.from("plain text, not an archive".repeat(3)))).toThrow("not a zip archive");
	});
});
