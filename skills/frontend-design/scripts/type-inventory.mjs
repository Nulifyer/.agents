(() => {
	// Type inventory. Lists the text styles a rendered page uses, so sizes,
	// weights, and uppercase labels can be compared with the project's type
	// roles. It reports; it does not judge or enforce.
	//
	// Use: evaluate this file's text as one expression in the rendered page,
	// with whatever page-evaluation tool is available. If the tool wants a
	// function, pass `() => (<this file>)`; if it wants a function body, pass
	// `return (<this file>)`. The result is a plain object; no page state
	// changes.
	//
	// Covers text in the document and open shadow roots, scrolled out of view
	// or not, plus inputs, textareas, and selects. Skips iframes, closed shadow
	// roots, fallback content of media and meter elements, text directly inside
	// a `display: contents` element, and text hidden by display, visibility,
	// zero opacity, a one-pixel clip, or absolute positioning off the top or
	// left of the page. Text clipped by its container still counts.
	//
	// `px` is the computed CSS size. SVG text is multiplied by its on-screen
	// vertical scale; HTML text is not adjusted for CSS transforms, browser
	// zoom, or scaling inside `foreignObject`. `families` is the first family
	// each element declares, which may not be the font that rendered.
	//
	// Examples quote page text, clipped to 40 characters. Form values and
	// editable text are never copied. Every list is capped and says what it
	// left out: when there are more sizes than fit, the largest and smallest
	// are kept, and `truncated` means the page had more elements than were
	// examined.
	const MAX_ELEMENTS = 20000;
	const MAX_SIZES = 24;
	const MAX_UPPERCASE = 20;
	const MAX_PER_ROW = 6;
	const MAX_WEIGHTS = 12;
	const MAX_FAMILIES = 8;
	const TEXT_CHARS = 40;
	// Elements whose child text is fallback content, shown only when the
	// element itself cannot render.
	const FALLBACK_ONLY = new Set([
		"audio",
		"canvas",
		"iframe",
		"meter",
		"object",
		"progress",
		"video",
	]);
	const TEXTLESS_INPUTS = new Set([
		"checkbox",
		"color",
		"file",
		"hidden",
		"image",
		"radio",
		"range",
	]);

	const clip = (text) =>
		text.length > TEXT_CHARS ? `${text.slice(0, TEXT_CHARS)}…` : text;
	const round = (value) => Math.round(value * 100) / 100;

	// Returns the text an element itself renders, or "" when it renders none.
	const ownText = (element, tag) => {
		if (tag === "input" || tag === "textarea") {
			if (TEXTLESS_INPUTS.has(element.type)) return "";
			if (element.placeholder) return element.placeholder.trim();
			return element.value ? `<${tag} value>` : "";
		}
		if (tag === "select") return "<select value>";
		if (FALLBACK_ONLY.has(tag)) return "";
		let text = "";
		for (const node of element.childNodes) {
			if (node.nodeType === 3) text += node.nodeValue;
		}
		text = text.replace(/\s+/g, " ").trim();
		return text && element.isContentEditable ? "<editable text>" : text;
	};

	const isRendered = (element, style) => {
		const box = element.getClientRects()[0];
		if (!box) return false;
		// Visually hidden text for screen readers is clipped to one pixel or
		// positioned off the top or left edge of the page. Only positioned
		// elements are tested for that, so text scrolled out of view inside
		// a scrolling region still counts.
		if (box.width <= 1 && box.height <= 1) return false;
		const positioned =
			style.position === "absolute" || style.position === "fixed";
		if (
			positioned &&
			(box.right + scrollX <= 0 || box.bottom + scrollY <= 0)
		) {
			return false;
		}
		if (typeof element.checkVisibility === "function") {
			// Both spellings of the options: browsers differ in which they read.
			return element.checkVisibility({
				opacityProperty: true,
				visibilityProperty: true,
				checkOpacity: true,
				checkVisibilityCSS: true,
			});
		}
		// Older browsers: an ancestor's zero opacity is not detected here.
		return style.visibility === "visible" && style.opacity !== "0";
	};

	const where = (element, tag) => {
		if (element.id) return clip(`${tag}#${element.id}`);
		const name =
			typeof element.className === "string"
				? element.className.trim().split(/\s+/)[0]
				: "";
		return clip(name ? `${tag}.${name}` : tag);
	};

	const bySize = new Map();
	const weightCounts = new Map();
	const familyCounts = new Map();
	const uppercase = [];
	let uppercaseTotal = 0;
	let textElements = 0;

	const inspect = (element) => {
		const tag = element.tagName.toLowerCase();
		const text = ownText(element, tag);
		if (!text) return;

		const style = getComputedStyle(element);
		if (!isRendered(element, style)) return;
		const cssPx = Number.parseFloat(style.fontSize);
		if (!Number.isFinite(cssPx)) return;

		const matrix =
			typeof element.getScreenCTM === "function"
				? element.getScreenCTM()
				: null;
		// Glyph height follows the vertical axis of the SVG screen matrix.
		const px = round(cssPx * (matrix ? Math.hypot(matrix.c, matrix.d) : 1));
		const lineHeightPx = Number.parseFloat(style.lineHeight);
		const lineHeight = Number.isFinite(lineHeightPx)
			? round(lineHeightPx / cssPx)
			: style.lineHeight;
		const weight = Number.parseInt(style.fontWeight, 10) || style.fontWeight;
		const family = clip(
			style.fontFamily.split(",")[0].trim().replace(/["']/g, ""),
		);

		textElements += 1;
		weightCounts.set(weight, (weightCounts.get(weight) ?? 0) + 1);
		familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);

		let row = bySize.get(px);
		if (!row) {
			row = {
				px,
				count: 0,
				weights: new Set(),
				lineHeights: new Set(),
				example: clip(text),
				where: where(element, tag),
			};
			bySize.set(px, row);
		}
		row.count += 1;
		row.weights.add(weight);
		row.lineHeights.add(lineHeight);

		const letters = text.replace(/[^\p{L}]/gu, "");
		const typedInCapitals =
			letters.length >= 4 &&
			text === text.toUpperCase() &&
			text !== text.toLowerCase();
		const setInCapitals =
			style.textTransform === "uppercase" && letters.length > 0;
		if (setInCapitals || typedInCapitals) {
			uppercaseTotal += 1;
			if (uppercase.length < MAX_UPPERCASE) {
				uppercase.push({
					text: clip(text),
					px,
					via: setInCapitals ? "css" : "text",
					where: where(element, tag),
				});
			}
		}
	};

	let examined = 0;
	let truncated = false;
	const visit = (root) => {
		for (const element of root.querySelectorAll("*")) {
			if (examined >= MAX_ELEMENTS) {
				truncated = true;
				return;
			}
			examined += 1;
			inspect(element);
			if (element.shadowRoot) visit(element.shadowRoot);
		}
	};
	visit(document);

	// Keeps the first `limit` values and says how many it dropped.
	const capped = (values, limit) => {
		const kept = values.slice(0, limit);
		return values.length > limit
			? [...kept, `+${values.length - limit} more`]
			: kept;
	};
	// The most used keys first, as { key: count }, with the rest counted.
	const mostUsed = (counts, limit) => {
		const entries = [...counts].sort((a, b) => b[1] - a[1]);
		return {
			top: Object.fromEntries(entries.slice(0, limit)),
			omitted: Math.max(0, entries.length - limit),
		};
	};

	const sizes = [...bySize.values()].sort((a, b) => b.px - a.px);
	// Over the cap, keep both ends: the smallest sizes matter as much as the
	// largest.
	const shown =
		sizes.length > MAX_SIZES
			? [...sizes.slice(0, MAX_SIZES / 2), ...sizes.slice(-MAX_SIZES / 2)]
			: sizes;
	const weights = mostUsed(weightCounts, MAX_WEIGHTS);
	const families = mostUsed(familyCounts, MAX_FAMILIES);

	return {
		viewport: `${innerWidth}x${innerHeight}`,
		truncated,
		textElements,
		distinctSizes: sizes.length,
		sizes: shown.map((row) => ({
			...row,
			weights: capped(
				[...row.weights].sort((a, b) => a - b),
				MAX_PER_ROW,
			),
			lineHeights: capped([...row.lineHeights].sort(), MAX_PER_ROW),
		})),
		sizesOmitted: sizes.length - shown.length,
		weights: weights.top,
		weightsOmitted: weights.omitted,
		families: families.top,
		familiesOmitted: families.omitted,
		uppercase,
		uppercaseOmitted: uppercaseTotal - uppercase.length,
	};
})()
