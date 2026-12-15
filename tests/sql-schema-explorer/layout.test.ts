import { describe, expect, test } from "bun:test";
import { layoutMap, mapQuality, polyLabel } from "../../skills/sql-schema-explorer/scripts/lib/layout";
import type { MapLayout, Ref } from "../../skills/sql-schema-explorer/scripts/lib/types";
import { handRefs, loadFixture } from "./helpers/museum-payload";

const fx = await loadFixture();
const refs = handRefs(fx);
const rows = fx.mapRows;
const labels = { "Tasks.object_id": "object_id (artifact, exhibit, or tour)" };
const hide = ["Artifacts.cover_image"];
const bikes: { rows: string[][]; refs: Ref[]; labels: Record<string, string>; hide: string[] } =
  await Bun.file(new URL("./fixtures/bikeshare-map.json", import.meta.url)).json();
const bikes2: typeof bikes = await Bun.file(new URL("./fixtures/bikeshare2-map.json", import.meta.url)).json();

/** Visible labels that are not on or beside one of their own edges' segments (horizontal: inside its x-range). */
function looseLabels(map: MapLayout, tol = 8): string[] {
  const bad: string[] = [];
  for (const e of map.edges) {
    if (e.hideLabel) continue;
    const half = Math.ceil(e.label.length * 7.2) / 2, b = [e.lx - half, e.ly - 10, e.lx + half, e.ly + 3];
    const own = map.edges.filter((o) => o.lx === e.lx && o.ly === e.ly && o.to === e.to).flatMap((o) => segments(o.d));
    const ok = own.some(([x1, y1, x2, y2]) => y1 === y2
      ? b[0]! >= Math.min(x1, x2) - 1 && b[2]! <= Math.max(x1, x2) + 1 && y1 >= b[1]! - tol && y1 <= b[3]! + tol
      : x1 >= b[0]! - tol && x1 <= b[2]! + tol && b[3]! > Math.min(y1, y2) && b[1]! < Math.max(y1, y2));
    if (!ok) bad.push(`${e.from}->${e.to} "${e.label}" at ${e.lx},${e.ly}`);
  }
  return bad;
}

/** Axis-aligned segments of an M/H/V path. */
function segments(d: string): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  let x = 0, y = 0;
  for (const [, op, n] of d.matchAll(/([MHV])\s*(-?\d+(?:\s+-?\d+)?)/g)) {
    const v = n!.split(/\s+/).map(Number);
    if (op === "M") { [x, y] = v as [number, number]; continue; }
    const [nx, ny]: [number, number] = op === "H" ? [v[0]!, y] : [x, v[0]!];
    out.push([x, y, nx, ny]);
    [x, y] = [nx, ny];
  }
  return out;
}
const crossesBox = ([x1, y1, x2, y2]: number[], n: MapLayout["nodes"][number]) => {
  const [l, r, t, b] = [n.x, n.x + n.w, n.y, n.y + 32];
  if (y1 === y2) return y1! > t && y1! < b && Math.max(x1!, x2!) > l && Math.min(x1!, x2!) < r;
  return x1! > l && x1! < r && Math.max(y1!, y2!) > t && Math.min(y1!, y2!) < b;
};

describe("hand map rows", () => {
  const map = layoutMap(rows, refs, { labels, hide });

  test("draws exactly the 11 hand-map edges", () => {
    expect(map.edges.map((e) => `${e.from}>${e.to}${e.poly ? " poly" : ""}`).sort()).toEqual([
      "Exhibit_Artifact>Artifacts", "Exhibit_Artifact>Exhibits", "Images>Artifacts", "ScanTracking>Artifacts", "ScanTracking>Images", "Tasks>Artifacts poly",
      "Tour_Exhibit>Exhibits", "Tour_Exhibit>Tours", "Treatments>Artifacts", "Treatments>Images", "Treatments>Tasks",
    ]);
    expect(map.edges.find((e) => e.from === "Tasks")!.label).toBe("object_id (artifact, exhibit, or tour)");
    expect(map.edges.find((e) => e.from === "Treatments" && e.to === "Tasks")!.label).toBe("task");
  });

  test("keeps the hand map's size and two-row shape", () => {
    expect(map.viewBox).toEqual([712, 205]);
    expect(map.nodes.map((n) => n.table)).toEqual(rows.flat());
    expect(new Set(map.nodes.slice(0, 5).map((n) => n.y)).size).toBe(1);
    expect(map.nodes[5]!.y - map.nodes[0]!.y).toBe(110);
  });

  test("nodes do not overlap, stay inside the view box, and no edge crosses a third node", () => {
    for (const n of map.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w).toBeLessThanOrEqual(map.viewBox[0]);
      expect(n.y + 32).toBeLessThanOrEqual(map.viewBox[1]);
    }
    for (const a of map.nodes) for (const b of map.nodes) if (a !== b && a.y === b.y) expect(a.x + a.w <= b.x || b.x + b.w <= a.x).toBe(true);
    for (const e of map.edges) for (const s of segments(e.d)) {
      for (const n of map.nodes) if (n.table !== e.from && n.table !== e.to) expect(crossesBox(s, n)).toBe(false);
      for (const v of [s[0], s[2]]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(map.viewBox[0]); }
      for (const v of [s[1], s[3]]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(map.viewBox[1]); }
    }
  });

  test("arrows end at the referenced table", () => {
    for (const e of map.edges) {
      const segs = segments(e.d), [, , ex, ey] = segs.at(-1)!;
      const t = map.nodes.find((n) => n.table === e.to)!;
      const near = (ex >= t.x - 3 && ex <= t.x + t.w + 3) && (ey >= t.y - 3 && ey <= t.y + 35);
      expect(near).toBe(true);
    }
  });

  test("mobile paths cover every edge", () => {
    for (const e of map.edges) {
      const covered = map.paths.some((p) => p.some((t, i) => i > 0 && ((p[i - 1] === e.from && t === e.to) || (p[i - 1] === e.to && t === e.from))));
      expect(covered).toBe(true);
    }
    expect(map.paths).toEqual([
      ["Tours", "Tour_Exhibit", "Exhibits", "Exhibit_Artifact", "Artifacts", "Images"],
      ["Artifacts", "Tasks", "Treatments", "Images"],
      ["Artifacts", "ScanTracking", "Images"],
      ["Treatments", "Artifacts"],
    ]);
  });

  test("is deterministic", () => {
    expect(layoutMap(rows, refs, { labels, hide })).toEqual(map);
  });

  test("has no crossings and no crossed labels", () => {
    expect(mapQuality(map)).toEqual({ crossings: 0, labelsCrossed: [] });
  });

  test("the 'artifact' edges into Artifacts' bottom share one trunk and one label", () => {
    const into = map.edges.filter((e) => e.to === "Artifacts" && e.label === "artifact" && map.nodes.find((n) => n.table === e.from)!.y > 110);
    expect(into.length).toBe(3);
    const trunkX = (d: string) => Number(d.match(/H(\d+)V\d+$/)?.[1] ?? d.match(/^M(\d+)/)![1]);
    expect(new Set(into.map((e) => trunkX(e.d))).size).toBe(1);
    expect(into.filter((e) => !e.hideLabel).length).toBe(1);
  });
});

describe("Bike share map (bundling, lane order, row order)", () => {
  const map = layoutMap(bikes.rows, bikes.refs, { labels: bikes.labels, hide: bikes.hide });

  test("every ref keeps its own edge entry", () => {
    expect(map.edges.length).toBe(bikes.refs.length);
  });

  test("no edge crosses a third node and no label is crossed by another edge", () => {
    for (const e of map.edges) for (const s of segments(e.d))
      for (const n of map.nodes) if (n.table !== e.from && n.table !== e.to) expect(crossesBox(s, n)).toBe(false);
    const q = mapQuality(map);
    console.log(`Bike share map ${map.viewBox.join("x")}: crossing pairs ${q.crossings}, crossed labels ${q.labelsCrossed.length}`);
    expect(q.labelsCrossed).toEqual([]);
    expect(q.crossings).toBeLessThanOrEqual(2);
  });

  test("riderCode edges from the lower row share one trunk into tblRider with one visible label", () => {
    const toRider = map.edges.filter((e) => e.to === "tblRider" && e.label === "riderCode" && ["tblRiderHistory", "tblRefund", "tblNoticeArchive"].includes(e.from));
    expect(toRider.length).toBe(3);
    const trunk = (d: string) => d.match(/H(\d+)V\d+$/)?.[1] ?? d.match(/^M(\d+)/)![1];
    expect(new Set(toRider.map((e) => trunk(e.d))).size).toBe(1);
    expect(toRider.filter((e) => !e.hideLabel).length).toBe(1);
  });

  test("keeps every table in its model row", () => {
    bikes.rows.forEach((row) => {
      const ys = new Set(map.nodes.filter((n) => row.includes(n.table)).map((n) => n.y));
      expect(ys.size).toBe(1);
    });
    expect(map.nodes.map((n) => n.table).sort()).toEqual(bikes.rows.flat().sort());
  });

  test("mobile paths cover every edge", () => {
    for (const e of map.edges)
      expect(map.paths.some((p) => p.some((t, i) => i > 0 && ((p[i - 1] === e.from && t === e.to) || (p[i - 1] === e.to && t === e.from))))).toBe(true);
  });
});

describe("row order", () => {
  test("the model order is kept when it already has no crossings", () => {
    expect(layoutMap(rows, refs, { labels, hide }).nodes.map((n) => n.table)).toEqual(rows.flat());
  });
});

describe("labels sit on their own edges", () => {
  const maps: [string, MapLayout][] = [
    ["MUSEUM hand rows", layoutMap(rows, refs, { labels, hide })],
    ["Bike share fixture", layoutMap(bikes.rows, bikes.refs, { labels: bikes.labels, hide: bikes.hide })],
    ["Bike share regenerated rows", layoutMap(bikes2.rows, bikes2.refs, { labels: bikes2.labels, hide: bikes2.hide })],
  ];
  for (const [name, map] of maps) test(`${name}: every visible label touches one of its own segments`, () => {
    expect(looseLabels(map)).toEqual([]);
  });

  test("a merged label stays on tblRider's own run to tblStation", () => {
    const map = maps[2]![1];
    const e = map.edges.find((x) => x.from === "tblRider" && x.to === "tblStation" && !x.hideLabel)!;
    expect(e.label).toBe("HomeStation, BackupStation");
    const run = segments(e.d).find((s) => s[1] === s[3])!;
    const half = Math.ceil(e.label.length * 7.2) / 2;
    expect(e.lx - half).toBeGreaterThanOrEqual(Math.min(run[0], run[2]) - 1);
    expect(e.lx + half).toBeLessThanOrEqual(Math.max(run[0], run[2]) + 1);
  });
});

describe("Bike share regenerated rows (compact width)", () => {
  const map = layoutMap(bikes2.rows, bikes2.refs, { labels: bikes2.labels, hide: bikes2.hide });

  test("fits in 920 px with no crossed labels, no third-node crossings, and no crossings", () => {
    const q = mapQuality(map);
    console.log(`Bike share regenerated map ${map.viewBox.join("x")}: crossing pairs ${q.crossings}, crossed labels ${q.labelsCrossed.length}`);
    expect(map.viewBox[0]).toBeLessThanOrEqual(920);
    expect(q.labelsCrossed).toEqual([]);
    expect(q.crossings).toBe(0);
    for (const e of map.edges) for (const s of segments(e.d))
      for (const n of map.nodes) if (n.table !== e.from && n.table !== e.to) expect(crossesBox(s, n)).toBe(false);
    expect(map.edges.length).toBe(bikes2.refs.length);
  });

  test("never shrinks node widths below the label-derived size", () => {
    for (const n of map.nodes) expect(n.w).toBe(Math.max(72, Math.round(n.table.length * 7 + 20)) + (Math.max(72, Math.round(n.table.length * 7 + 20)) % 2));
  });

  test("adjacent-edge gaps still hold their label", () => {
    for (const e of map.edges) {
      const s = segments(e.d);
      if (s.length !== 1 || s[0]![1] !== s[0]![3] || e.hideLabel) continue;
      expect(Math.abs(s[0]![2] - s[0]![0])).toBeGreaterThanOrEqual(Math.ceil(e.label.length * 7.2));
    }
  });
});

describe("options and edge cases", () => {
  test("hidden refs disappear; without the hide list the 12th edge appears", () => {
    const all = layoutMap(rows, refs, { labels });
    expect(all.edges.length).toBe(12);
    expect(all.edges.some((e) => e.from === "Artifacts" && e.to === "Images" && e.label === "cover_image")).toBe(true);
  });

  test("polymorphic labels are generated from all targets", () => {
    expect(polyLabel("object_id", ["Artifacts", "Exhibits", "Tours"])).toBe("object_id (artifact, exhibit, or tour)");
    expect(polyLabel("ObjectId", ["Files"])).toBe("ObjectId (file)");
    expect(polyLabel("ref", ["Visitor_Group", "Sites"])).toBe("ref (visitor group or site)");
    const auto = layoutMap(rows, refs, { hide });
    expect(auto.edges.find((e) => e.from === "Tasks")!.label).toBe("object_id (artifact, exhibit, or tour)");
  });

  test("empty rows give an empty map", () => {
    expect(layoutMap([], refs, {})).toEqual({ viewBox: [0, 0], nodes: [], edges: [], paths: [] });
  });

  test("wide rows grow the view box instead of overlapping", () => {
    const wide = [["ConservationTreatmentPhotograph", "ConservationTreatmentMaterial", "ConservationTreatment", "ConservationLaboratoryBooking", "ConservationEquipment", "ConservationRequestQueue"]];
    const map = layoutMap(wide, [], {});
    expect(map.viewBox[0]).toBeGreaterThan(712);
    const ns = map.nodes;
    for (let i = 1; i < ns.length; i++) expect(ns[i]!.x).toBeGreaterThanOrEqual(ns[i - 1]!.x + ns[i - 1]!.w + 40);
  });

  test("more than six buses in one gap use the greedy order deterministically, without crossing nodes", () => {
    const top = ["T1", "T2", "T3", "T4", "T5", "T6", "T7"], bottom = ["S7", "S6", "S5", "S4", "S3", "S2", "S1"];
    const many: Ref[] = bottom.map((s, i) => ({ from: [s, `c${i}`], to: [[top[(i + 3) % 7]!, "id"]], kind: "confirmed" }));
    const a = layoutMap([top, bottom], many, {}), b = layoutMap([top, bottom], many, {});
    expect(a).toEqual(b);
    expect(a.edges.length).toBe(7);
    for (const e of a.edges) for (const s of segments(e.d)) for (const n of a.nodes)
      if (n.table !== e.from && n.table !== e.to) expect(crossesBox(s, n)).toBe(false);
  });

  test("same-row skips and three rows route through lanes without crossing nodes", () => {
    const r3 = [["Tours", "Tour_Exhibit", "Exhibits"], ["Tasks", "Treatments", "Images"], ["ScanTracking", "Artifacts"]];
    const map = layoutMap(r3, refs, { hide });
    for (const e of map.edges) for (const s of segments(e.d)) for (const n of map.nodes)
      if (n.table !== e.from && n.table !== e.to && Math.abs(map.nodes.find((m) => m.table === e.from)!.y - map.nodes.find((m) => m.table === e.to)!.y) <= 110)
        expect(crossesBox(s, n)).toBe(false);
  });
});

describe("composite refs", () => {
  const rowsC = [["tblRider"], ["tblTrip", "tblNotices", "tblTransfer"]];
  const refsC: Ref[] = [
    { from: ["tblTrip", "riderCode"], to: [["tblRider", "riderCode"]], kind: "code", with: [["Region", "Region"]] },
    { from: ["tblNotices", "Code"], to: [["tblRider", "riderCode"]], kind: "code", with: [["userID", "AgentID"]] },
    { from: ["tblTransfer", "riderCode"], to: [["tblRider", "riderCode"]], kind: "confirmed" },
  ];
  const map = layoutMap(rowsC, refsC, {});

  test("map labels read main + companions with from-side names", () => {
    expect(map.edges.map((e) => [e.from, e.label])).toEqual([
      ["tblTrip", "riderCode + Region"], ["tblNotices", "Code + userID"], ["tblTransfer", "riderCode"],
    ]);
  });

  test("composite and plain refs into the same target do not share a trunk, and labels stay on their own edges", () => {
    expect(map.edges.every((e) => !e.hideLabel)).toBe(true);
    const trunk = (d: string) => d.match(/H(\d+)V\d+$/)?.[1] ?? d.match(/^M(\d+)/)![1];
    expect(new Set(map.edges.map((e) => trunk(e.d))).size).toBe(3);
    expect(looseLabels(map)).toEqual([]);
    expect(mapQuality(map).labelsCrossed).toEqual([]);
  });

  test("an explicit label still overrides the composite label", () => {
    expect(layoutMap(rowsC, refsC, { labels: { "tblTrip.riderCode": "Code" } }).edges[0]!.label).toBe("Code");
  });
});
