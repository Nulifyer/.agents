Also review each pinned package that `bun outdated` reports, and what `bun audit` flags.

| Item | Path | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- | --- |
| whisper small model | skills/to-markdown/scripts/lib/media.ts | ggml-small-q5_1 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | Size and SHA-256 pinned in that file; the default download |
| whisper large-v3-turbo model | skills/to-markdown/scripts/lib/media.ts | ggml-large-v3-turbo-q5_0 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | Size and SHA-256 pinned in that file; optional download |
| sqlgo | skills/sqlgo/SKILL.md | v0.10.0 | 2026-12-17 | `sqlgo update --check` | Recheck the skill's commands against the new release before changing it |
| guget skill | skills/guget/ | 2.0.0-rc.17 | 2026-12-17 | `skills/guget/SKILL.md` in the guget repository | Follows that copy: replace it from there, do not edit it here |
| @tesseract.js-data/eng | skills/to-markdown/scripts/lib/ocr.ts | 1.0.0 | 2026-12-17 | `bun outdated` | That file reads the `4.0.0_best_int` folder inside the package |
