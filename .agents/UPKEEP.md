| Item | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- |
| whisper small model | ggml-small-q5_1 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | Size and SHA-256 pinned in `skills/doc-to-markdown/scripts/lib/media.ts`; the default download |
| whisper large-v3-turbo model | ggml-large-v3-turbo-q5_0 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | Size and SHA-256 pinned in the same file; optional download |
| sqlgo | v0.10.0 | 2026-12-17 | `sqlgo update --check` | Version written in `skills/sqlgo/SKILL.md`; recheck the skill's commands against the new release before changing it |
| guget skill | 2.0.0-rc.17 | 2026-12-17 | `skills/guget/SKILL.md` in the guget repository | This copy follows that one: replace it from there, do not edit it here |
| tree-sitter-wasm with web-tree-sitter | 1.1.4 with 0.27.3 | 2026-12-17 | `guget list --outdated` | held: tree-sitter-wasm 2.x has no systemverilog grammar, which `skills/code-symbol-search/scripts/lib/languages.ts` reads from `tree-sitter-wasm/out/`; after changing either package run `bun test tests/code-symbol-search` |
| @tesseract.js-data/eng | 1.0.0 | 2026-12-17 | `guget list --outdated` | `skills/doc-to-markdown/scripts/lib/ocr.ts` reads the `4.0.0_best_int` folder inside the package |
