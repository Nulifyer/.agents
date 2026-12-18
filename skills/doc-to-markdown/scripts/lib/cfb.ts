// Compound File Binary (OLE2) reader: the container of .doc, .xls, .ppt and .msg files.
export type Entry = { name: string; type: number; start: number; size: number; children: Entry[] };
export type Cfb = { root: Entry; read(e: Entry): Buffer; find(path: string): Entry | undefined };

const FREE = 0xffffffff;
const END = 0xfffffffe;

export function openCfb(buf: Buffer): Cfb {
	if (buf.length < 512 || buf.readUInt32BE(0) !== 0xd0cf11e0 || buf.readUInt32BE(4) !== 0xa1b11ae1) throw new Error("not a compound file");
	const sectorSize = 1 << buf.readUInt16LE(30);
	const miniSize = 1 << buf.readUInt16LE(32);
	const fatCount = buf.readUInt32LE(44);
	const dirStart = buf.readUInt32LE(48);
	const cutoff = buf.readUInt32LE(56);
	const miniFatStart = buf.readUInt32LE(60);
	let difat = buf.readUInt32LE(68);
	const sector = (n: number) => {
		const at = (n + 1) * sectorSize;
		if (at + sectorSize > buf.length + sectorSize) throw new Error("compound file sector out of range");
		return buf.subarray(at, Math.min(at + sectorSize, buf.length));
	};
	const fatSectors: number[] = [];
	for (let i = 0; i < 109 && fatSectors.length < fatCount; i++) fatSectors.push(buf.readUInt32LE(76 + i * 4));
	for (let guard = 0; difat !== END && difat !== FREE && fatSectors.length < fatCount && guard < 100000; guard++) {
		const s = sector(difat);
		for (let i = 0; i < sectorSize / 4 - 1 && fatSectors.length < fatCount; i++) fatSectors.push(s.readUInt32LE(i * 4));
		difat = s.readUInt32LE(sectorSize - 4);
	}
	const fat: number[] = [];
	for (const n of fatSectors) {
		const s = sector(n);
		for (let i = 0; i + 4 <= s.length; i += 4) fat.push(s.readUInt32LE(i));
	}
	const chain = (start: number, table: number[]) => {
		const out: number[] = [];
		const seen = new Set<number>();
		for (let n = start; n !== END && n !== FREE && n < table.length; n = table[n] as number) {
			if (seen.has(n)) throw new Error("compound file has a sector loop");
			seen.add(n);
			out.push(n);
		}
		return out;
	};
	const readChain = (start: number) => Buffer.concat(chain(start, fat).map(sector));
	const dir = readChain(dirStart);
	const entries: (Entry & { left: number; right: number; child: number })[] = [];
	for (let at = 0; at + 128 <= dir.length; at += 128) {
		const len = dir.readUInt16LE(at + 64);
		entries.push({
			name: dir.toString("utf16le", at, at + Math.max(0, len - 2)),
			type: dir[at + 66] as number,
			left: dir.readUInt32LE(at + 68),
			right: dir.readUInt32LE(at + 72),
			child: dir.readUInt32LE(at + 76),
			start: dir.readUInt32LE(at + 116),
			size: dir.readUInt32LE(at + 120),
			children: [],
		});
	}
	const root = entries[0];
	if (root?.type !== 5) throw new Error("compound file has no root entry");
	const visited = new Set<number>();
	const collect = (id: number, into: Entry[]) => {
		if (id === FREE || id >= entries.length || visited.has(id)) return;
		visited.add(id);
		const e = entries[id] as (typeof entries)[number];
		collect(e.left, into);
		into.push(e);
		collect(e.right, into);
	};
	for (const e of entries) if (e.type === 1 || e.type === 5) collect(e.child, e.children);
	const ministream = readChain(root.start);
	const minifat: number[] = [];
	const mf = miniFatStart === END ? Buffer.alloc(0) : readChain(miniFatStart);
	for (let i = 0; i + 4 <= mf.length; i += 4) minifat.push(mf.readUInt32LE(i));
	const read = (e: Entry): Buffer => {
		if (e.size < cutoff && e !== root) return Buffer.concat(chain(e.start, minifat).map((n) => ministream.subarray(n * miniSize, (n + 1) * miniSize))).subarray(0, e.size);
		return readChain(e.start).subarray(0, e.size);
	};
	const find = (path: string) => {
		let cur: Entry | undefined = root;
		for (const part of path.split("/")) cur = cur?.children.find((c) => c.name.toLowerCase() === part.toLowerCase());
		return cur;
	};
	return { root, read, find };
}
