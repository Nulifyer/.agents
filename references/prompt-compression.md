# Prompt compression

Shrink text that only agents read: skill instructions, delegation packets, worker reports and agent records. Do not compress text people read, code, commands, exact quotations, or the prose and examples of a language or style skill, where the wording is the behavior.

## Cut in this order

1. Whole sentences and paragraphs that change no decision: a description restated in the body, a rule repeated in another section, background the model already knows, facts cheap to read from files or `--help`. Cut whole units first, because what remains stays intact. Pruning single words saves less and breaks more.
2. Wordy phrases that have an exact shorter form: "in order to" to "to", "due to the fact that" to "because", "is able to" to "can", "make sure that" to "make sure". Keep "whether or not" when it means regardless.
3. Padding around an instruction: "note that", "keep in mind", "be sure to", "it is important to", "please". Turn "you should run" into "Run".
4. Emphasis: CRITICAL, IMPORTANT, capitalized MUST, "make sure to use". Current models follow the plain instruction and overapply a shouted one, so write "Use X when Y".
5. Articles and an optional "that", last. They make up about 3% of skill text. Drop them only in operational text, and keep them wherever steps, conditions or references would read two ways without them.

## Packets, reports and records

These can go further than skill text, because one agent reads them once:

- Fragments are fine. A useful shape is `[thing] [action] [reason]. [next step].` Not "The issue you're experiencing is likely caused by the expiry check" but "Bug in auth middleware. Expiry check uses `<` not `<=`. Fix:".
- Drop greetings, pleasantries, hedging and narration of routine steps. A progress update is one short sentence.
- State each fact once. Drop a conjunction only when cause and effect stay clear without it.
- Use the shorter word when it costs fewer tokens: "fix", not "implement a solution for". Standard acronyms such as API, DB and HTTP are fine. Do not invent abbreviations.
- Quote the shortest line of an error that decides the question, exactly, not the whole log.
- Never add a word to sound terse, and keep the correct verb form when it costs the same: "when not" is shorter than "when it not", and "sees" costs what "see" does.
- In a language without articles, keep the particles and postpositions that mark grammatical role. Cut politeness and filler instead.
- Write in full sentences where compression could be misread: security warnings, confirmations of irreversible actions, steps whose order matters, and anything the reader has asked to have clarified. "migrate table drop column backup first" does not say which comes first.

## Keep

Some words look like filler but carry the rule:

- Negations and exceptions: not, never, no, only, except, unless, without.
- Scope: even, also, each, every, any, all, at least, and "just" when it means only ("not just the first").
- Contrast: "actually" in "checks that actually ran" (ran, not claimed), "rather than", "instead".
- Words that mark a default as having exceptions: usually, by default, when possible. Dropping one makes the rule absolute.
- Words that set when a skill applies: explicitly, only when asked.
- Reasons. A "because" clause lets the agent apply the rule to cases it does not list. Keep it to one clause.
- Order and conditions: first, then, before, after, if, when, until.
- "the" where it names one known thing: "rerun the test" is not "rerun a test".
- Identifiers, paths, commands, numbers, units and error strings, exactly.

## Count tokens, not characters

A shorter spelling saves only when it splits into fewer tokens. A common English word with its leading space is usually one token, so deleting a word saves about one, and swapping it for a shorter common word usually saves nothing. Abbreviations (cfg, impl, fn) and arrows (→) measured no saving and make the reader decode them.

Measure with `bun lib/tokens.ts FILE...` from the repository root, adding `--exact` when an API key is set. For a skill, use skill-authoring's `scripts/skill-tokens.ts --base HEAD`.

## Expect little from cutting filler words

In December 2026, removing every hedge, intensifier, wordy phrase and bit of padding from this collection's skills would have saved under 0.5% of their tokens, and most of the hits carried meaning. Real savings come from step 1, and from moving branches of a skill into its references.

## Check

Compare token counts before and after. Reread each compressed instruction and confirm it parses only one way. For a skill, also run skill-authoring's checks: the old and new versions on the same prompts.
