// Audio and video: ffmpeg decodes, whisper.cpp's whisper-cli transcribes. Both are host tools.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { type Doc, newDoc } from "./doc.ts";

// small runs about six times faster than real time on a desktop CPU; turbo is more accurate but needs a GPU build to be quick.
export const SPEECH_MODELS = {
	small: { file: "ggml-small-q5_1.bin", label: "whisper small", size: 190085487, sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb" },
	turbo: { file: "ggml-large-v3-turbo-q5_0.bin", label: "whisper large-v3-turbo", size: 574041195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" },
} as const;
export type SpeechModel = keyof typeof SPEECH_MODELS;
export const modelUrl = (name: SpeechModel): string => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${SPEECH_MODELS[name].file}`;
const CHUNK_SECONDS = 300;
const PARAGRAPH_SECONDS = 30;

export const modelFile = (cacheRoot: string, name: SpeechModel): string => join(cacheRoot, "models", SPEECH_MODELS[name].file);
// The override wins, then turbo if it was downloaded, then small.
export const modelPath = (cacheRoot: string): string => process.env["TO_MARKDOWN_WHISPER_MODEL"] ?? [modelFile(cacheRoot, "turbo"), modelFile(cacheRoot, "small")].find((f) => existsSync(f)) ?? modelFile(cacheRoot, "small");

const tool = (name: string, hint: string): string => {
	const path = Bun.which(name);
	if (!path) throw new Error(`${hint}`);
	return path;
};

class ToolError extends Error {
	readonly log: string;
	constructor(message: string, log: string) {
		super(message);
		this.log = log;
	}
}

async function exec(cmd: string[]): Promise<string> {
	const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	if (code !== 0) throw new ToolError(`${cmd[0]?.split(/[\\/]/).pop()} failed: ${err.trim().split("\n").slice(-2).join(" ")}`, out + err);
	return out + err;
}

const clock = (s: number) => {
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = Math.floor(s % 60);
	return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(sec).padStart(2, "0")}`;
};

// The whole recording, however long, as 16 kHz mono WAV for whisper. RF64 keeps a WAV past 4 GB (about 37 hours) valid.
export const decodeCommand = (ffmpeg: string, input: string, wav: string): string[] => [ffmpeg, "-hide_banner", "-nostdin", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-rf64", "auto", "-f", "wav", wav];

type Segment = { offsets: { from: number; to: number }; text: string };

export async function readMedia(path: string, video: boolean, cacheRoot: string): Promise<Doc> {
	const ffmpeg = tool("ffmpeg", "audio and video need ffmpeg on PATH: install it with your package manager (pacman -S ffmpeg, apt install ffmpeg, brew install ffmpeg, winget install ffmpeg)");
	const whisper = Bun.which("whisper-cli") ?? Bun.which("whisper-cpp") ?? tool("whisper-cli", "speech needs whisper-cli from whisper.cpp on PATH: pacman -S whisper-cpp, brew install whisper-cpp, or a release from github.com/ggml-org/whisper.cpp");
	const model = modelPath(cacheRoot);
	if (!existsSync(model)) throw new Error(`the speech model is missing: run bun run setup:speech at the repository root (downloads ${Math.round(SPEECH_MODELS.small.size / 1e6)} MB once)`);
	const label = Object.values(SPEECH_MODELS).find((m) => model.endsWith(m.file))?.label ?? "whisper";
	const dir = await mkdtemp(join(tmpdir(), "to-markdown-media-"));
	try {
		const wav = join(dir, "audio.wav");
		const log = await exec(decodeCommand(ffmpeg, path, wav)).catch((error: unknown) => {
			// ffmpeg lists the input's streams before it fails; with no audio stream there is nothing to transcribe.
			if (error instanceof ToolError && /Stream #\d/.test(error.log) && !/Stream #\d[^\n]*: Audio:/.test(error.log))
				throw new Error(`the ${video ? "video" : "file"} has no audio track, so there is no speech to transcribe`);
			throw error;
		});
		if (!existsSync(wav)) throw new Error("ffmpeg found no audio track");
		const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(log);
		const seconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0;
		await exec([whisper, "-m", model, "-f", wav, "-l", "auto", "-t", String(Math.max(1, Math.min(8, availableParallelism()))), "-np", "-oj", "-of", join(dir, "out")]);
		const result = JSON.parse(await readFile(join(dir, "out.json"), "utf8")) as { result?: { language?: string }; transcription?: Segment[] };
		const doc = newDoc();
		const segs = (result.transcription ?? []).filter((s) => s.text.trim() && !/^\s*[[(](music|silence|blank_audio|inaudible)[\])]\s*$/i.test(s.text));
		// Paragraphs of about 30 seconds, each with its start time; sections of five minutes.
		let para: string[] = [];
		let paraStart = -1;
		let chunk: string[] = [];
		let chunkStart = 0;
		const flushPara = () => {
			if (para.length) chunk.push(`[${clock(paraStart / 1000)}] ${para.join(" ").replace(/\s+/g, " ").trim()}`);
			para = [];
			paraStart = -1;
		};
		const flushChunk = (end: number) => {
			flushPara();
			if (chunk.length) doc.units.push({ kind: "section", n: doc.units.length + 1, title: `${clock(chunkStart)}-${clock(end)}`, md: chunk.join("\n\n") });
			chunk = [];
		};
		for (const s of segs) {
			const from = s.offsets.from;
			if (from / 1000 >= chunkStart + CHUNK_SECONDS) {
				flushChunk(Math.floor(from / 1000));
				chunkStart = Math.floor(from / 1000);
			}
			if (paraStart >= 0 && from - paraStart >= PARAGRAPH_SECONDS * 1000 && /[.?!…]["”']?$/.test(para.at(-1) ?? "")) flushPara();
			if (paraStart < 0) paraStart = from;
			para.push(s.text.trim());
		}
		flushChunk(Math.round(seconds));
		if (!doc.units.length) doc.units.push({ kind: "section", n: 1, md: "" });
		doc.meta.push(`${clock(seconds)} ${video ? "video" : "audio"}, speech ${result.result?.language ?? "?"}, ${label} transcript`);
		if (!segs.length) doc.meta.push("! no speech found");
		if (video) doc.meta.push("! transcript only: the frames are not described");
		return doc;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
