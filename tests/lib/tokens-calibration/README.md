# Token-estimate calibration

`estimateTokens` in `lib/tokens.ts` charges each character by its class and the class of the character before it, with the weights in `TOKEN_WEIGHTS`. This folder measures those weights against Anthropic's token-counting endpoint.

- `corpus.ts` builds about 680 labelled samples in 47 kinds: skill prose, Markdown, documents converted by to-markdown, source code in 14 languages, the output of code-symbol-search, schema-peek and binary-peek, data formats, logs, git text, identifiers, transcripts, whitespace-heavy text, emoji and six non-Latin scripts. Sources are this repository, its tools run on its own files or on public system files under `/usr`, and text generated from a fixed seed. It drops lines that name people (email addresses, credits, copyright and translator lines) before any text leaves the machine.
- `calibrate.ts` counts the corpus on the endpoint, compares models, fits the weights and reports estimate ÷ exact by kind.
- `split.json` is the fixed split into fitting and held-out samples. Fit on the fitting set; judge only on the held-out set. A sample not listed there, because a source file or the repository changed, is assigned by a hash of its kind and id.
- `fixture.json` holds one short sample per kind with its exact count. `tests/lib/tokens.test.ts` checks the estimate against it with no network.

## When to run it

Run it when you change `estimateTokens` or its weights, when Anthropic releases a model with a new tokenizer, or when the skills start returning a kind of text the corpus lacks. `bun test` does not need it.

## How

It needs Bun, the repository's packages (`bun run setup`), `man` and `col` for the manual pages, and an API key for an account with a positive credit balance. Counting is free and runs 4 requests at a time, waiting as `retry-after` says on a 429.

```sh
# Build the corpus and count every sample on each model (a few minutes the first time).
bun tests/lib/tokens-calibration/calibrate.ts count --rebuild --key-file PATH

# Model agreement, then estimate ÷ exact by kind on the held-out set and the targets.
bun tests/lib/tokens-calibration/calibrate.ts report --verbose

# After changing tokenFeatures: fit TOKEN_WEIGHTS on the fitting set, paste the printed weights into lib/tokens.ts, and report again.
bun tests/lib/tokens-calibration/calibrate.ts fit

# Record a new fixture.json from the counted corpus.
bun tests/lib/tokens-calibration/calibrate.ts fixture
```

The snapshot of the corpus and the counts live in `$XDG_CACHE_HOME/agent-skills/tokens-calibration` (`--cache DIR` to move them), so a rerun asks only for text it has not counted. `report`, `fit` and `fixture` read the snapshot; pass `--rebuild` to `count` to build it again. The corpus changes with the repository and the installed system files, and tool output that is cut to a token budget changes with the estimate itself.
