// Join-map layout: model-chosen rows of tables -> node boxes, routed edges, labels, and mobile paths. Deterministic integers only.
// Lane edges that enter the same table side with the same label share one trunk, one bus, and one label.
// Bus order per gap and node order per row are chosen by scoring whole layouts (crossings first, then lanes, then bends).
import { getOrAdd, itemAt, need } from "./lookup.ts";
import type { ColumnKey, MapLayout, Ref, TableKey } from "./types";

const NODE_H = 32, TOP = 20, MIN_W = 712, FIT_W = 920, CHAR = 7, LABEL_CHAR = 7.2, MIN_GAP = 40, LABEL_PAD = 12;
const LANE_FIRST = 28, LANE_STEP = 20, BOTTOM_LANE_FIRST = 20, BOTTOM_LANE_STEP = 24, ARROW_GAP = 2;
const EXHAUSTIVE_BUSES = 6;

type Side = "top" | "bottom";
type Seg = [number, number, number, number];
type Box = [number, number, number, number]; // left, top, right, bottom
type Edge = MapLayout["edges"][number];
/** One drawn connection between two mapped tables; members are the refs it carries (one edge entry each). */
type Route = { id: number; from: TableKey; to: TableKey; label: string; poly: boolean; members: string[] };
type Placed = { route: Route; kind: "adjacent" | "vertical" | "lane"; gap: number; fromSide: Side; toSide: Side };
type Cell = { row: number; idx: number; x: number; w: number };
/** `order` is the id of the first route in the bundle. */
type Bundle = { id: number; order: number; gap: number; to: TableKey; toSide: Side; label: string; poly: boolean; routes: Placed[] };
type Score = [number, number, number, number]; // crossings + crossed labels, width over FIT_W, lanes, bends
type Built = { layout: MapLayout; score: Score; crossings: number; labelHits: number };

const textW = (s: string) => Math.ceil(s.length * LABEL_CHAR);
const nodeW = (s: string) => { const w = Math.max(72, Math.round(s.length * CHAR + 20)); return w + (w % 2); };
const r = (n: number) => Math.round(n);
/** True when `a` beats `b`: the first differing part decides. */
const better = (a: Score, b: Score) => {
  const i = a.findIndex((x, part) => x !== b[part]);
  return i >= 0 && itemAt(a, i) < itemAt(b, i);
};
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

/** "order" from "Orders", "order line" from "Order_Lines". */
function noun(table: TableKey): string {
  const name = table.slice(table.lastIndexOf(".") + 1);
  const w = name.split(/[_\s]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((x) => x.toLowerCase());
  const last = w.pop() ?? name.toLowerCase();
  const s = last.endsWith("ies") ? `${last.slice(0, -3)}y` : /(ss|us|is)$/.test(last) || last.length <= 3 ? last : last.replace(/s$/, "");
  return [...w, s].join(" ");
}
export function polyLabel(column: string, targets: TableKey[]): string {
  const n = [...new Set(targets.map(noun))];
  const list = n.length <= 1 ? n.join("") : n.length === 2 ? `${n[0]} or ${n[1]}` : `${n.slice(0, -1).join(", ")}, or ${n.at(-1)}`;
  return `${column} (${list})`;
}

/** Proper crossing of two axis-aligned segments (touching ends and collinear overlap do not count). */
function cross(a: Seg, b: Seg): boolean {
  const ha = a[1] === a[3], hb = b[1] === b[3];
  if (ha === hb) return false;
  const [h, v] = ha ? [a, b] : [b, a];
  const x = v[0], y = h[1];
  return x > Math.min(h[0], h[2]) && x < Math.max(h[0], h[2]) && y > Math.min(v[1], v[3]) && y < Math.max(v[1], v[3]);
}
const segHitsBox = (s: Seg, b: Box) =>
  Math.max(s[0], s[2]) >= b[0] && Math.min(s[0], s[2]) <= b[2] && Math.max(s[1], s[3]) >= b[1] && Math.min(s[1], s[3]) <= b[3];
const boxesOverlap = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const labelBox = (lx: number, ly: number, label: string): Box => { const h = textW(label) / 2; return [lx - h, ly - 10, lx + h, ly + 3]; };

/** Counts pairs of groups (same id = one group) whose segments cross. */
function crossingPairs(items: { id: number; segs: Seg[] }[]): number {
  const merged = new Map<number, Seg[]>();
  for (const it of items) getOrAdd(merged, it.id, () => []).push(...it.segs);
  const groups = [...merged.values()];
  let n = 0;
  for (const [i, group] of groups.entries()) for (const other of groups.slice(i + 1))
    if (group.some((a) => other.some((b) => cross(a, b)))) n++;
  return n;
}

function collectRoutes(rows: TableKey[][], refs: Ref[], labels: Record<ColumnKey, string>, hide: Set<string>): Route[] {
  const mapped = new Set(rows.flat());
  const routes: Route[] = [];
  for (const ref of refs) {
    const [from, col] = ref.from, key = `${from}.${col}`;
    if (!mapped.has(from) || hide.has(key.toLowerCase())) continue;
    const targets = ref.to.map(([t]) => t).filter((t) => mapped.has(t) && t !== from);
    const [target] = targets;
    if (!target) continue;
    if (ref.poly) {
      const label = labels[key] ?? polyLabel(col, ref.to.map(([t]) => t));
      routes.push({ id: routes.length, from, to: target, label, poly: true, members: [label] });
      continue;
    }
    for (const to of [...new Set(targets)]) {
      // Composite joins read "main + companion" (from-side names); a different label keeps them out of plain bundles.
      const label = labels[key] ?? (ref.with?.length ? [col, ...ref.with.map(([f]) => f)].join(" + ") : col);
      const same = routes.find((p) => p.from === from && p.to === to && !p.poly);
      if (same) { same.members.push(label); if (!same.label.split(", ").includes(label)) same.label += `, ${label}`; }
      else routes.push({ id: routes.length, from, to, label, poly: false, members: [label] });
    }
  }
  return routes;
}

/** Where each table sits: every row is justified to the widest natural row. */
function placeCells(rows: TableKey[][], routes: Route[]): { width: number; cells: Map<TableKey, Cell> } {
  const natural = rows.map((row) => {
    const gaps = row.slice(1).map((t, i) => {
      const left = row[i];
      const between = routes.filter((p) => (p.from === t && p.to === left) || (p.from === left && p.to === t));
      return Math.max(MIN_GAP, ...between.map((p) => textW(p.label) + LABEL_PAD));
    });
    return { row, gaps, width: sum(row.map(nodeW)) + sum(gaps) };
  });
  const width = Math.max(MIN_W, ...natural.map((n) => n.width));
  const cells = new Map<TableKey, Cell>();
  for (const [ri, n] of natural.entries()) {
    const alone = n.row.length === 1, lastIdx = n.row.length - 1;
    const extra = alone ? 0 : (width - n.width) / lastIdx;
    let x = 0;
    for (const [idx, table] of n.row.entries()) {
      const w = nodeW(table);
      cells.set(table, { row: ri, idx, w, x: alone ? r((width - w) / 2) : idx === lastIdx ? width - w : r(x) });
      x += w + (n.gaps[idx] ?? 0) + extra;
    }
  }
  return { width, cells };
}

function build(rows: TableKey[][], routes: Route[]): Built {
  const last = rows.length - 1;
  const { width, cells } = placeCells(rows, routes);
  const box = (t: TableKey) => need(cells, t);
  const centerX = (t: TableKey) => { const b = box(t); return b.x + b.w / 2; };

  // Classify routes. Same-row skips route above the first row and below every other row.
  const placed: Placed[] = routes.map((route) => {
    const a = box(route.from), b = box(route.to);
    if (a.row === b.row) return Math.abs(a.idx - b.idx) === 1
      ? { route, kind: "adjacent", gap: -2, fromSide: "bottom", toSide: "bottom" }
      : a.row === 0 && last > 0
        ? { route, kind: "lane", gap: -1, fromSide: "top", toSide: "top" }
        : { route, kind: "lane", gap: a.row, fromSide: "bottom", toSide: "bottom" };
    const fromSide: Side = b.row > a.row ? "bottom" : "top", toSide: Side = a.row > b.row ? "bottom" : "top";
    const overlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const kind = Math.abs(a.row - b.row) === 1 && overlap >= 24 ? "vertical" : "lane";
    return { route, kind, gap: Math.min(a.row, b.row), fromSide, toSide };
  });

  // Bundle lane routes that enter the same table side with the same label from the same direction.
  // A vertical route with the same key joins the bundle and becomes its trunk.
  const srcClass = (p: Placed) => { const a = box(p.route.from).row, b = box(p.route.to).row; return a === b ? "same" : a < b ? "above" : "below"; };
  const bundles: Bundle[] = [];
  const bundleOf = new Map<number, Bundle>();
  const straight = new Map<number, Placed>(); // bundle id -> vertical member used as trunk
  const keyOf = (p: Placed) => `${p.gap}|${p.route.to}|${p.toSide}|${p.route.poly}|${srcClass(p)}|${p.route.label}`;
  const bundleKey = new Map<Bundle, string>();
  for (const p of placed) {
    if (p.kind !== "lane") continue;
    let b = bundles.find((x) => bundleKey.get(x) === keyOf(p));
    if (!b) { b = { id: bundles.length, order: p.route.id, gap: p.gap, to: p.route.to, toSide: p.toSide, label: p.route.label, poly: p.route.poly, routes: [] }; bundles.push(b); bundleKey.set(b, keyOf(p)); }
    b.routes.push(p);
    bundleOf.set(p.route.id, b);
  }
  for (const p of placed) {
    if (p.kind !== "vertical") continue;
    const b = bundles.find((x) => bundleKey.get(x) === keyOf(p));
    if (!b) continue;
    p.kind = "lane";
    b.routes.push(p);
    bundleOf.set(p.route.id, b);
    if (!straight.has(b.id)) straight.set(b.id, p);
  }

  // Attachment points: one per drop, one per bundle trunk, one per vertical end; ordered by the far end's x.
  // A same-row arc mirrors its key around the node so nested arcs keep the farther end outside.
  type Req = { key: string; other: number; order: number };
  const requests = new Map<string, Req[]>();
  const want = (table: TableKey, side: Side, key: string, other: number, order: number, sameRow = false) => {
    const k = `${table}|${side}`;
    getOrAdd(requests, k, () => []).push({ key, other: sameRow ? 2 * centerX(table) - other : other, order });
  };
  const sameRow = (a: TableKey, b: TableKey) => box(a).row === box(b).row;
  for (const p of placed) {
    if (p.kind === "vertical") {
      want(p.route.from, p.fromSide, `v${p.route.id}|from`, centerX(p.route.to), p.route.id);
      want(p.route.to, p.toSide, `v${p.route.id}|to`, centerX(p.route.from), p.route.id);
    } else if (p.kind === "lane") want(p.route.from, p.fromSide, `d${p.route.id}`, centerX(p.route.to), p.route.id, sameRow(p.route.from, p.route.to));
  }
  for (const b of bundles) want(b.to, b.toSide, `t${b.id}`, sum(b.routes.map((p) => centerX(p.route.from))) / b.routes.length, b.order, b.routes.every((p) => sameRow(p.route.from, b.to)));
  const attach = new Map<string, number>();
  for (const [k, list] of requests) {
    const t = k.slice(0, k.lastIndexOf("|")), b = box(t);
    list.sort((a, c) => a.other - c.other || a.order - c.order || a.key.localeCompare(c.key));
    for (const [i, q] of list.entries()) attach.set(q.key, r(b.x + (b.w * (i + 1)) / (list.length + 1)));
  }
  const attachX = (key: string) => need(attach, key);
  /** The x closest to `x` at which a straight line meets both tables of the route. */
  const withinBoth = (route: Route, x: number) => {
    const a = box(route.from), b = box(route.to);
    return r(Math.min(Math.min(a.x + a.w, b.x + b.w) - 4, Math.max(Math.max(a.x, b.x) + 4, x)));
  };
  for (const [bid, p] of straight) {
    const x = withinBoth(p.route, attachX(`t${bid}`));
    attach.set(`t${bid}`, x);
    attach.set(`d${p.route.id}`, x);
  }

  // Buses per gap and their lane order.
  type Bus = { bundle: Bundle; a: number; b: number; trunk: number };
  const buses: Bus[] = bundles.map((bundle) => {
    const trunk = attachX(`t${bundle.id}`);
    const drops = bundle.routes.map((p) => attachX(`d${p.route.id}`));
    let a = Math.min(trunk, ...drops), b = Math.max(trunk, ...drops);
    const w = textW(bundle.label);
    // A label that does not fit on its own run sits beside the trunk; keep that side of the lane free.
    if (Math.max(...drops.map((d) => Math.abs(d - trunk))) < w + 4) { if (trunk - a >= b - trunk) b = Math.max(b, trunk + 6 + w); else a = Math.min(a, trunk - 6 - w); }
    return { bundle, a, b, trunk };
  });
  const verticalX = (p: Placed) => withinBoth(p.route, (attachX(`v${p.route.id}|from`) + attachX(`v${p.route.id}|to`)) / 2);
  const laneOf = new Map<number, number>(); // bundle id -> lane
  const laneCount = new Map<number, number>(); // gap -> lanes; gap -1 is above the first row, gap `last` below the last row
  const outer = (g: number) => g === -1 || g === last;
  for (const g of [-1, ...rows.keys()]) {
    const gb = buses.filter((x) => x.bundle.gap === g);
    if (!gb.length) continue;
    const verticals = placed.filter((p) => p.kind === "vertical" && p.gap === g).map((p) => verticalX(p));
    const lanesFor = (order: Bus[]) => {
      const lanes: [number, number][][] = [];
      const lane = new Map<Bus, number>();
      let cur = 0;
      for (const bus of order) {
        let L = cur;
        while (lanes[L]?.some(([a, b]) => bus.a < b + 8 && a < bus.b + 8)) L++;
        const free = lanes[L];
        if (free) free.push([bus.a, bus.b]);
        else lanes.push([[bus.a, bus.b]]);
        lane.set(bus, L);
        cur = L;
      }
      return { lane, count: lanes.length };
    };
    const evaluate = (order: Bus[]): [number, ReturnType<typeof lanesFor>] => {
      const res = lanesFor(order);
      const bottom = outer(g) ? 1e6 : Math.max(78, LANE_FIRST + LANE_STEP * Math.max(0, res.count - 1) + 30);
      const ly = (L: number) => (g === -1 ? -(BOTTOM_LANE_FIRST + BOTTOM_LANE_STEP * L) : g === last ? BOTTOM_LANE_FIRST + BOTTOM_LANE_STEP * L : LANE_FIRST + LANE_STEP * L);
      const sideY = (t: TableKey, side: Side) => (g === -1 || (box(t).row <= g && side === "bottom") ? 0 : bottom);
      const groups: { id: number; segs: Seg[] }[] = [];
      for (const bus of order) {
        const y = ly(need(res.lane, bus));
        for (const p of bus.bundle.routes) {
          const dx = attachX(`d${p.route.id}`);
          groups.push({ id: bus.bundle.id, segs: [[dx, sideY(p.route.from, p.fromSide), dx, y], [dx, y, bus.trunk, y], [bus.trunk, y, bus.trunk, sideY(bus.bundle.to, bus.bundle.toSide)]] });
        }
      }
      for (const [i, x] of verticals.entries()) groups.push({ id: 1e6 + i, segs: [[x, 0, x, bottom]] });
      return [crossingPairs(groups) * 1000 + res.count * 10, res];
    };
    let best: Bus[] = gb, bestScore = evaluate(gb)[0];
    if (gb.length <= EXHAUSTIVE_BUSES) {
      const permute = (prefix: Bus[], rest: Bus[]) => {
        if (!rest.length) { const s = evaluate(prefix)[0]; if (s < bestScore) { bestScore = s; best = prefix; } return; }
        for (const [i, bus] of rest.entries()) permute([...prefix, bus], [...rest.slice(0, i), ...rest.slice(i + 1)]);
      };
      permute([], gb);
    } else {
      let seq: Bus[] = [];
      for (const bus of [...gb].sort((x, y) => x.trunk - y.trunk || x.bundle.id - y.bundle.id)) {
        let pick = seq, pickScore = Infinity;
        for (let i = 0; i <= seq.length; i++) {
          const cand = [...seq.slice(0, i), bus, ...seq.slice(i)];
          const s = evaluate(cand)[0];
          if (s < pickScore) { pickScore = s; pick = cand; }
        }
        seq = pick;
      }
      if (evaluate(seq)[0] < bestScore) best = seq;
    }
    const res = evaluate(best)[1];
    for (const bus of best) laneOf.set(bus.bundle.id, need(res.lane, bus));
    laneCount.set(g, res.count);
  }

  // Vertical placement: gap height grows with its lane count.
  const lanesIn = (g: number) => laneCount.get(g) ?? 0;
  const topLanes = lanesIn(-1);
  let nextY = TOP + (topLanes ? BOTTOM_LANE_FIRST + BOTTOM_LANE_STEP * (topLanes - 1) + 20 : 0);
  const ys = rows.map((_, g) => {
    const y = nextY;
    nextY += NODE_H + Math.max(78, LANE_FIRST + LANE_STEP * Math.max(0, lanesIn(g) - 1) + 30);
    return y;
  });
  const rowY = (row: number) => itemAt(ys, row);
  const height = rowY(last) + NODE_H + (lanesIn(last) ? BOTTOM_LANE_FIRST + BOTTOM_LANE_STEP * (lanesIn(last) - 1) + 23 : 20);
  const laneY = (gap: number, lane: number) =>
    gap === -1 ? rowY(0) - BOTTOM_LANE_FIRST - BOTTOM_LANE_STEP * lane
      : gap === last ? rowY(last) + NODE_H + BOTTOM_LANE_FIRST + BOTTOM_LANE_STEP * lane : rowY(gap) + NODE_H + LANE_FIRST + LANE_STEP * lane;
  const yOf = (t: TableKey) => rowY(box(t).row);
  const sideY = (t: TableKey, side: Side) => (side === "bottom" ? yOf(t) + NODE_H : yOf(t));

  // Geometry per route.
  const geo = new Map<number, { d: string; segs: [Seg, ...Seg[]]; group: number; bends: number }>();
  for (const p of placed) {
    const { route } = p;
    const a = box(route.from), b = box(route.to);
    if (p.kind === "adjacent") {
      const reverse = placed.some((o) => o !== p && o.kind === "adjacent" && o.route.from === route.to && o.route.to === route.from);
      const y = yOf(route.from) + NODE_H / 2 + (reverse ? (route.from < route.to ? -6 : 6) : 0);
      const toRight = a.x < b.x;
      const x1 = toRight ? a.x + a.w : a.x, x2 = toRight ? b.x - ARROW_GAP : b.x + b.w + ARROW_GAP;
      geo.set(route.id, { d: `M${r(x1)} ${r(y)}H${r(x2)}`, segs: [[r(x1), r(y), r(x2), r(y)]], group: -1 - route.id, bends: 0 });
    } else if (p.kind === "vertical") {
      const x = verticalX(p), up = yOf(route.to) < yOf(route.from);
      const y1 = up ? yOf(route.from) : yOf(route.from) + NODE_H, y2 = up ? yOf(route.to) + NODE_H + ARROW_GAP : yOf(route.to) - ARROW_GAP;
      geo.set(route.id, { d: `M${x} ${y1}V${y2}`, segs: [[x, y1, x, y2]], group: -1 - route.id, bends: 0 });
    } else {
      const bundle = need(bundleOf, route.id);
      const sx = attachX(`d${route.id}`), tx = attachX(`t${bundle.id}`);
      const y1 = sideY(route.from, p.fromSide), lane = r(laneY(p.gap, need(laneOf, bundle.id)));
      const y2 = p.toSide === "bottom" ? yOf(route.to) + NODE_H + ARROW_GAP : yOf(route.to) - ARROW_GAP;
      geo.set(route.id, sx === tx
        ? { d: `M${sx} ${y1}V${y2}`, segs: [[sx, y1, sx, y2]], group: bundle.id, bends: 0 }
        : { d: `M${sx} ${y1}V${lane}H${tx}V${y2}`, segs: [[sx, y1, sx, lane], [sx, lane, tx, lane], [tx, lane, tx, y2]], group: bundle.id, bends: 2 });
    }
  }
  const nodes = [...cells].map(([table, c]) => ({ table, x: c.x, y: rowY(c.row), w: c.w }));
  const nodeBoxes: Box[] = nodes.map((n) => [n.x, n.y, n.x + n.w, n.y + NODE_H]);

  // Labels: one per adjacent or vertical route and one per bundle, always on or beside one of that route's own segments,
  // placed where no other edge crosses them.
  const allSegs = [...geo.values()];
  const labelsPlaced: Box[] = [];
  const labelAt = new Map<number, [number, number]>(); // group -> lx, ly
  let labelHits = 0;
  const conflicts = (b: Box, group: number) => {
    let segHits = 0;
    for (const s of allSegs) if (s.group !== group && s.segs.some((seg) => segHitsBox(seg, b))) segHits++;
    const other = nodeBoxes.filter((n) => boxesOverlap(n, b)).length + labelsPlaced.filter((l) => boxesOverlap(l, b)).length;
    const outside = b[0] < 0 || b[2] > width || b[1] < 0 ? 1 : 0;
    return { segHits, total: segHits * 100 + other * 10 + outside };
  };
  const choose = (group: number, label: string, candidates: [number, number][]) => {
    let best = { x: 0, y: 0, segHits: Infinity, total: Infinity };
    for (const [x, y] of candidates) {
      const k = conflicts(labelBox(x, y, label), group);
      if (k.total < best.total) { best = { x, y, ...k }; if (!k.total) break; }
    }
    labelsPlaced.push(labelBox(best.x, best.y, label));
    labelAt.set(group, [r(best.x), r(best.y)]);
    labelHits += best.segHits;
  };
  /** Centers above/below a horizontal run, inside its x-range, starting at `from` end. */
  const alongRun = (a: number, b: number, y: number, half: number, from: "a" | "b" | "mid", ys: number[]): [number, number][] => {
    const lo = Math.min(a, b) + 2 + half, hi = Math.max(a, b) - 2 - half;
    if (lo > hi) return [];
    const xs: number[] = [];
    if (from === "mid") { const m = (lo + hi) / 2; xs.push(m); for (let d = 4; m - d >= lo || m + d <= hi; d += 4) { if (m - d >= lo) xs.push(m - d); if (m + d <= hi) xs.push(m + d); } }
    else for (let x = from === "b" ? hi : lo; x >= lo && x <= hi; x += from === "b" ? -4 : 4) xs.push(x);
    return ys.flatMap((dy) => xs.map((x) => [x, y + dy] as [number, number]));
  };
  /** Centers left/right of a vertical segment, with the box inside its y-range when it fits. */
  const besideLine = (x: number, y1: number, y2: number, half: number): [number, number][] => {
    const top = Math.min(y1, y2) + 10, bottom = Math.max(y1, y2) - 3, mid = (Math.min(y1, y2) + Math.max(y1, y2)) / 2 + 4;
    const lys = top <= bottom ? [mid, ...Array.from({ length: Math.floor((bottom - top) / 4) + 1 }, (_, i) => top + 4 * i)] : [mid];
    return lys.flatMap((ly) => [[x - 5 - half, ly], [x + 5 + half, ly]] as [number, number][]);
  };
  for (const p of placed) {
    const g = need(geo, p.route.id), label = p.route.label, half = textW(label) / 2;
    if (p.kind === "adjacent") {
      const [x1, y, x2] = g.segs[0];
      choose(g.group, label, alongRun(x1, x2, y, half, "mid", [-8, 14]).concat([[(x1 + x2) / 2, y - 8]]));
    } else if (p.kind === "vertical") {
      const [x, y1, , y2] = g.segs[0];
      choose(g.group, label, besideLine(x, y1, y2, half));
    }
  }
  for (const bus of [...buses].sort((x, y) => x.bundle.gap - y.bundle.gap || need(laneOf, x.bundle.id) - need(laneOf, y.bundle.id) || x.bundle.id - y.bundle.id)) {
    const { bundle } = bus, label = bundle.label, half = textW(label) / 2;
    const ysPref = bundle.gap === last ? [14, -6] : [-6, 14];
    const own = bundle.routes.map((p) => need(geo, p.route.id).segs);
    const runs = own.flatMap((segs) => segs.filter((s) => s[1] === s[3] && s[0] !== s[2])).sort((s, t) => Math.abs(t[2] - t[0]) - Math.abs(s[2] - s[0]) || s[0] - t[0]);
    const verticals = own.flatMap((segs) => segs.filter((s) => s[0] === s[2] && s[1] !== s[3]));
    const trunks = verticals.filter((s) => s[0] === bus.trunk), drops = verticals.filter((s) => s[0] !== bus.trunk);
    const c: [number, number][] = [];
    for (const s of runs) c.push(...alongRun(s[0], s[2], s[1], half, s[2] >= s[0] ? "b" : "a", ysPref)); // start beside the trunk end
    for (const s of [...trunks, ...drops]) c.push(...besideLine(s[0], s[1], s[3], half));
    if (!c.length) c.push([bus.trunk + 5 + half, r(laneY(bundle.gap, need(laneOf, bundle.id))) - 6]);
    choose(bundle.id, label, c);
  }

  // Edges: one entry per ref; labels drawn once per bundle or route.
  const shown = new Set<number>();
  const edges: Edge[] = [];
  for (const p of placed) {
    const g = need(geo, p.route.id), [lx, ly] = need(labelAt, g.group);
    p.route.members.forEach((member, i) => {
      const e: Edge = { from: p.route.from, to: p.route.to, label: i === 0 ? p.route.label : member, poly: p.route.poly, d: g.d, lx, ly };
      if (i > 0 || shown.has(g.group)) e.hideLabel = true;
      shown.add(g.group);
      edges.push(e);
    });
  }
  const crossings = crossingPairs(allSegs.map((s) => ({ id: s.group, segs: s.segs })));
  const lanes = sum([...laneCount.values()]), bends = sum([...geo.values()].map((g) => g.bends));
  return {
    layout: { viewBox: [width, r(height)], nodes, edges, paths: mobilePaths(rows, edges) },
    score: [crossings + labelHits, Math.max(0, width - FIT_W), lanes, bends], crossings, labelHits,
  };
}

/** Barycentric reorder candidates: sweep down and up, each row sorted by the mean position of its neighbours in other rows. */
function barycentricOrders(rows: TableKey[][], routes: Route[]): TableKey[][][] {
  const nbrs = new Map<TableKey, TableKey[]>();
  for (const p of routes) {
    getOrAdd(nbrs, p.from, () => []).push(p.to);
    getOrAdd(nbrs, p.to, () => []).push(p.from);
  }
  const out: TableKey[][][] = [];
  let cur = rows.map((row) => [...row]);
  const pos = (order: TableKey[][]) => {
    const m = new Map<TableKey, [number, number]>();
    for (const [ri, row] of order.entries()) for (const [i, t] of row.entries()) m.set(t, [ri, row.length > 1 ? i / (row.length - 1) : 0.5]);
    return m;
  };
  const sweep = [...rows.keys(), ...[...rows.keys()].reverse()];
  for (let iter = 0; iter < 4; iter++) for (const ri of sweep) {
    const p = pos(cur);
    const key = (t: TableKey) => {
      const others = (nbrs.get(t) ?? []).map((n) => need(p, n)).filter(([row]) => row !== ri);
      return others.length ? others.reduce((s, [, x]) => s + x, 0) / others.length : need(p, t)[1];
    };
    cur = cur.map((row, i) => (i === ri ? row.map((t, at) => ({ t, at, k: key(t) })).sort((a, b) => a.k - b.k || a.at - b.at).map((x) => x.t) : row));
    if (!out.some((o) => JSON.stringify(o) === JSON.stringify(cur))) out.push(cur);
  }
  return out;
}

export function layoutMap(rows: TableKey[][], refs: Ref[], opts: { labels?: Record<ColumnKey, string>; hide?: ColumnKey[] } = {}): MapLayout {
  const seen = new Set<TableKey>();
  const clean = rows.map((row) => row.filter((t) => t && !seen.has(t) && !!seen.add(t))).filter((row) => row.length);
  if (!clean.length) return { viewBox: [0, 0], nodes: [], edges: [], paths: [] };
  const routes = collectRoutes(clean, refs, opts.labels ?? {}, new Set((opts.hide ?? []).map((h) => h.toLowerCase())));
  let best = build(clean, routes), bestRows = clean;
  if (!best.score[0] && !best.score[1]) return best.layout; // the model's order already has no crossings and fits
  const consider = (order: TableKey[][]) => { const b = build(order, routes); if (better(b.score, best.score)) { best = b; bestRows = order; } };
  for (const order of barycentricOrders(clean, routes)) consider(order);
  // Adjacent swaps on the best order until nothing improves.
  for (let pass = 0, improved = true; improved && pass < 4; pass++) {
    improved = false;
    for (const [ri, { length }] of clean.entries()) for (let i = 0; i + 1 < length; i++) {
      const order = bestRows.map((row, at) => (at === ri ? [...row.slice(0, i), ...row.slice(i, i + 2).reverse(), ...row.slice(i + 2)] : row));
      const before = best;
      consider(order);
      if (best !== before) improved = true;
    }
  }
  return best.layout;
}

/** Path cover for the phone fallback: row runs joined by edges; each remaining edge extends an unextended path end, else stands alone. */
function mobilePaths(rows: TableKey[][], edges: MapLayout["edges"]): TableKey[][] {
  const linked = (a: TableKey, b: TableKey) => edges.some((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));
  const paths: { nodes: TableKey[]; head: boolean; tail: boolean }[] = [];
  for (const row of rows) {
    let run: TableKey[] = [];
    const endRun = () => { if (run.length > 1) paths.push({ nodes: run, head: true, tail: true }); };
    for (const t of row) {
      const prev = run.at(-1);
      if (prev === undefined || linked(prev, t)) { run.push(t); continue; }
      endRun();
      run = [t];
    }
    endRun();
  }
  const covered = (e: MapLayout["edges"][number]) => paths.some(({ nodes: p }) => p.some((t, i) => i > 0 && ((p[i - 1] === e.from && t === e.to) || (p[i - 1] === e.to && t === e.from))));
  for (const e of edges) {
    if (covered(e)) continue;
    /** The table this edge adds to a path that ends in `end`, unless the path already has it. */
    const extension = (end: TableKey | undefined, nodes: TableKey[]) => {
      const t = end === e.from ? e.to : end === e.to ? e.from : undefined;
      return t !== undefined && !nodes.includes(t) ? t : undefined;
    };
    const extended = paths.some((p) => {
      const t = p.tail ? extension(p.nodes.at(-1), p.nodes) : undefined;
      if (t !== undefined) { p.nodes.push(t); p.tail = false; }
      return t !== undefined;
    }) || paths.some((p) => {
      const t = p.head ? extension(p.nodes[0], p.nodes) : undefined;
      if (t !== undefined) { p.nodes.unshift(t); p.head = false; }
      return t !== undefined;
    });
    if (extended) continue;
    paths.push({ nodes: [e.from, e.to], head: false, tail: false });
  }
  return paths.map((p) => p.nodes);
}

/** Exposed for tests: crossing pairs and labels crossed by other edges in a finished layout. */
export function mapQuality(map: MapLayout): { crossings: number; labelsCrossed: string[] } {
  const segsOf = (d: string): Seg[] => {
    const out: Seg[] = [];
    let x = 0, y = 0;
    for (const [, op, n = ""] of d.matchAll(/([MHV])\s*(-?\d+(?:\s+-?\d+)?)/g)) {
      const [first = 0, second = 0] = n.split(/\s+/).map(Number);
      if (op === "M") { [x, y] = [first, second]; continue; }
      const nx = op === "H" ? first : x, ny = op === "H" ? y : first;
      out.push([x, y, nx, ny]);
      [x, y] = [nx, ny];
    }
    return out;
  };
  // Edges sharing a visible label position belong to one group (same bundle or table pair).
  const groupKey = (e: Edge) => `${e.lx},${e.ly},${e.to}`;
  const ids = new Map<string, number>();
  const groups = map.edges.map((e) => ({ id: getOrAdd(ids, groupKey(e), () => ids.size), segs: segsOf(e.d), e }));
  const crossings = crossingPairs(groups);
  const labelsCrossed: string[] = [];
  for (const g of groups) {
    if (g.e.hideLabel) continue;
    const b = labelBox(g.e.lx, g.e.ly, g.e.label);
    if (groups.some((o) => o.id !== g.id && o.segs.some((s) => segHitsBox(s, b)))) labelsCrossed.push(g.e.label);
  }
  return { crossings, labelsCrossed };
}
