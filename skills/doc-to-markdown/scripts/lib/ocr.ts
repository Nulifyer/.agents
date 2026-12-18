// OCR with tesseract.js (WASM) and the English data from @tesseract.js-data/eng. Nothing is downloaded at run time.
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";

type Scheduler = { addJob(action: "recognize", image: Uint8Array | Buffer): Promise<{ data: { text: string; confidence: number } }>; terminate(): Promise<void> };
let pending: Promise<Scheduler> | undefined;

async function scheduler(): Promise<Scheduler> {
	const { createScheduler, createWorker, OEM } = await import("tesseract.js");
	const langPath = join(dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");
	const s = createScheduler();
	const workers = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
	await Promise.all(
		Array.from({ length: workers }, async () => s.addWorker(await createWorker("eng", OEM.LSTM_ONLY, { langPath, gzip: true, cacheMethod: "none", errorHandler: () => {} }))),
	);
	return s as unknown as Scheduler;
}

export async function ocr(image: Uint8Array): Promise<{ text: string; confidence: number }> {
	pending ??= scheduler();
	const r = await (await pending).addJob("recognize", Buffer.from(image)).catch((error: unknown) => {
		throw new Error(`OCR could not read the image (${String(error).replace(/^(Error: )+/, "")}); the file may be damaged: open it in an image viewer, or re-export it as PNG`);
	});
	return { text: tidyOcr(r.data.text), confidence: r.data.confidence };
}

export async function closeOcr(): Promise<void> {
	if (pending) await (await pending).terminate();
	pending = undefined;
}

// Joins wrapped lines into paragraphs and drops lines of stray symbols.
export function tidyOcr(text: string): string {
	return text
		.split(/\n\s*\n/)
		.map((p) =>
			p
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => /[\p{L}\p{N}]{2}/u.test(l))
				.join(" ")
				.replace(/(\p{Ll})- (\p{Ll})/gu, "$1$2"),
		)
		.filter(Boolean)
		.join("\n\n");
}
