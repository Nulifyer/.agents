#!/usr/bin/env bun
// Downloads a Whisper speech model once and checks its SHA-256. Audio and video reading need one.
// Usage: bun run setup:speech [small|turbo]   (small is the default)
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { cacheRoot } from "./doc-to-markdown.ts";
import { modelFile, modelUrl, SPEECH_MODELS, type SpeechModel } from "./lib/media.ts";

const name = (process.argv[2] ?? "small") as SpeechModel;
const model = SPEECH_MODELS[name];
if (!model) {
	console.error(`unknown model ${name}: choose ${Object.keys(SPEECH_MODELS).join(" or ")}`);
	process.exit(2);
}
const target = modelFile(cacheRoot(), name);
const sha = async (file: string) => createHash("sha256").update(new Uint8Array(await Bun.file(file).arrayBuffer())).digest("hex");

if (existsSync(target) && (await sha(target)) === model.sha256) console.log(`speech model ready: ${target}`);
else {
	await mkdir(dirname(target), { recursive: true });
	const tmp = `${target}.download`;
	console.log(`downloading ${model.file} (${Math.round(model.size / 1e6)} MB) to ${target}`);
	const res = await fetch(modelUrl(name));
	if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
	await Bun.write(tmp, res);
	if ((await sha(tmp)) !== model.sha256) {
		await rm(tmp, { force: true });
		throw new Error("the downloaded model failed its SHA-256 check");
	}
	await rename(tmp, target);
	console.log("speech model ready");
}
for (const [tool, hint] of [
	["ffmpeg", "install ffmpeg with your package manager"],
	["whisper-cli", "install whisper.cpp (pacman -S whisper-cpp, brew install whisper-cpp)"],
] as const)
	if (!Bun.which(tool) && !(tool === "whisper-cli" && Bun.which("whisper-cpp"))) console.log(`missing ${tool}: ${hint}`);
