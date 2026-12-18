// Fits a one-line JSON result into a budget of estimated tokens by keeping whole items from the front of a list.
import { estimateTokens } from "../../../../lib/tokens.ts";

/** The output budget in estimated tokens: about 150 lines of decompiled code, or a few dozen search rows. */
export const DEFAULT_OUTPUT_TOKENS = 2000;

/** Builds the result from the items kept. `cut` is true when the budget left items out, and `needed` is then the budget that fits one more. */
export type Render<T> = (kept: T[], cut: boolean, needed?: number) => object;

/**
 * Returns the JSON text of the result with the longest prefix of `items` that fits `budget`.
 * Items are pulled lazily, so a long list is read only as far as the budget reaches.
 * `cost` estimates one item's share of the output, and the final text is checked against the budget.
 */
export function fitJson<T>(items: Iterable<T>, budget: number, cost: (item: T) => number, render: Render<T>): string {
	const base = estimateTokens(JSON.stringify(render([], true, 2 ** 32)));
	if (base > budget) throw new Error(`-o ${budget} is below the ${base} tokens this result needs before its first item; use -o ${base} or more`);
	const kept: T[] = [];
	let used = base;
	let next: { item: T } | undefined;
	for (const item of items) {
		const share = cost(item);
		if (used + share > budget) {
			next = { item };
			break;
		}
		kept.push(item);
		used += share;
	}
	let text = JSON.stringify(render(kept, next !== undefined));
	while (estimateTokens(text) > budget && kept.length) {
		next = { item: kept.pop() as T };
		text = JSON.stringify(render(kept, true));
	}
	if (next && !kept.length) {
		// The larger of the item's estimated share and the measured result, so the loop above keeps the item at this budget.
		const needed = Math.max(base + cost(next.item), estimateTokens(JSON.stringify(render([next.item], true, 2 ** 32))));
		text = JSON.stringify(render(kept, true, needed));
	}
	return text;
}

/** A list item's share: its JSON and the comma before it. */
export function itemCost(item: unknown): number {
	return estimateTokens(JSON.stringify(item)) + 1;
}

/** The marker that reaches the rest: the selector, and a larger -o when not even one item fit. */
export function nextMarker(selector: string, needed?: number): string {
	return needed === undefined ? selector : `${selector} -o ${needed}`;
}
