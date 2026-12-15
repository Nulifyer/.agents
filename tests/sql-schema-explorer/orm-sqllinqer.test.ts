import { describe, expect, test } from "bun:test";
import { extractSqlLinqer } from "../../skills/sql-schema-explorer/scripts/lib/code/orm-sqllinqer";
import { loadFixture } from "./helpers/museum-payload";

const models: { files: { path: string; text: string }[] } = await Bun.file(new URL("./fixtures/museum-models.json", import.meta.url)).json();
const fx = await loadFixture();
const pairs = (r: ReturnType<typeof extractSqlLinqer>) => r.joins.flatMap((j) => j.from.map(([t, c], i) => `${t}.${c}>${j.to[i]![0]}.${j.to[i]![1]}`));

describe("MUSEUM SqlLinqer models", () => {
  const t0 = performance.now();
  const r = extractSqlLinqer(models.files);
  const ms = performance.now() - t0;

  test("joins score >= 0.98 precision and >= 0.95 recall against the hand references", () => {
    const lc = (s: string) => s.toLowerCase();
    const hand = new Set(fx.schema.tables.map((t) => lc(t.name)));
    const truth = new Set(fx.refs.flatMap((x) => x.to.map((t) => lc(`${x.from}>${t.split(".")[0]}`))));
    const found = new Set(pairs(r).map((p) => { const [f, t] = p.split(">"); return lc(`${f}>${t!.split(".")[0]}`); }).filter((k) => hand.has(k.split(".")[0]!) && hand.has(k.split(">")[1]!)));
    const ok = [...found].filter((k) => truth.has(k)).length;
    const precision = ok / found.size, recall = ok / truth.size;
    console.log(`ORM extractor: ${r.tables.length} tables, ${r.joins.length} joins, precision ${precision.toFixed(3)}, recall ${recall.toFixed(3)}, ${ms.toFixed(0)} ms`);
    expect(precision).toBeGreaterThanOrEqual(0.98);
    expect(recall).toBeGreaterThanOrEqual(0.95);
  });

  test("discriminators are the three polymorphic type columns; the 24 filter constants are ignored", () => {
    expect(r.discriminators.map((d) => [d.column.join("."), d.values])).toEqual([
      ["Approvals.ObjectType", ["imageFile"]],
      ["ChangeLog.object_type", ["artifact", "exhibit", "tour"]],
      ["Tasks.object_type", ["artifact", "exhibit", "tour"]],
    ]);
    for (const d of r.discriminators) expect(d.site.path).toMatch(/\.cs$/);
  });

  test("the crate slot composite carries its SqlConditionTwoColumn companion, main pair first", () => {
    const composite = r.joins.filter((j) => j.from.length > 1);
    expect(composite.map((j) => [j.from, j.to])).toEqual([[[["Crate_Items", "slot"], ["Crate_Items", "crate"]], [["Crate_Slots", "position"], ["Crate_Slots", "crate"]]]]);
  });

  test("tables carry base-class keys and audit columns with raw SQL names", () => {
    const tasks = r.tables.find((t) => t.table === "Tasks")!;
    expect(tasks.cls).toBe("_Task");
    expect(tasks.pk).toBe("id");
    expect(tasks.columns).toMatchObject({ Id: "id", CreatedByID: "created_by", ObjectID: "object_id", ObjectType: "object_type", ParentID: "parent_id" });
    expect(pairs(r)).toContain("Tasks.parent_id>Tasks.id");
    expect(pairs(r)).toContain("Artifact_RelatedArtifact.related_artifact>Artifacts.id");
  });

  test("is deterministic", () => {
    expect(extractSqlLinqer(models.files)).toEqual(r);
  });
});

describe("SqlLinqer semantics (snippets)", () => {
  const base = `public abstract class SaveObjWithPK<TObj, TKey> where TObj : class {
    [SqlPrimaryKey]
    [SqlColumn("id")]
    public virtual TKey Id { get; set; }
  }`;

  test("nameof qualifiers are ignored and members resolve on the joining type; filter conditions are not discriminators", () => {
    const r = extractSqlLinqer([{ path: "m.cs", text: `${base}
      [SqlTable("Photos")] public class _Photo : SaveObjWithPK<_Photo, int> {
        [SqlColumn("active")] public bool IsActive { get; set; }
        [SqlManyToMany(typeof(_Photo_Keyword), nameof(_Photo_Site.PhotoID), nameof(_Photo_Keyword.KeywordID))]
        [SqlConditionChildConstant(nameof(_Keyword.IsActive), true, SqlOp.EQ, 1)]
        public List<_Keyword> _Keywords { get; set; }
      }
      [SqlTable("Photo_Keyword")] public class _Photo_Keyword {
        [SqlColumn("photo")] public int PhotoID { get; set; }
        [SqlColumn("keyword")] public int KeywordID { get; set; }
      }
      [SqlTable("Keywords")] public class _Keyword : SaveObjWithPK<_Keyword, int> {
        [SqlColumn("active")] public bool IsActive { get; set; }
      }` }]);
    expect(pairs(r).sort()).toEqual(["Photo_Keyword.keyword>Keywords.id", "Photo_Keyword.photo>Photos.id"]);
    expect(r.discriminators).toEqual([]);
  });

  test("one-to-one with explicit key, one-to-many with local key, string-table many-to-many, bidirectional, ignore and getters", () => {
    const r = extractSqlLinqer([{ path: "m.cs", text: `${base}
      [SqlTable("Scenes", "dbo")] public class _Scene : SaveObjWithPK<_Scene, int> {
        [SqlColumn("area")] public int? AreaID { get; set; }
        [SqlColumn("code")] public string Code { get; set; }
        [SqlIgnore] public string Display { get; set; }
        public string Computed => Code + "!";
        public string Legacy { get; }
        [SqlOneToOne(nameof(AreaID), nameof(_Area.Number))] public _Area _Area { get; set; }
        [SqlOneToMany(nameof(Code), nameof(_Note.SceneCode))] public IEnumerable<_Note> _Notes { get; set; }
        [SqlManyToMany("dbo", "Scene_Site", "scene", "site")] public List<_Site> _Sites { get; set; }
        [SqlBiDirectionalManyToMany(typeof(_Scene_Link), nameof(_Scene_Link.A), nameof(_Scene_Link.B))] public List<_Scene> _Related { get; set; }
      }
      [SqlTable("Areas")] public class _Area { [SqlColumn("num")] public int Number { get; set; } }
      [SqlTable("Notes")] public class _Note { [SqlColumn("scene_code")] public string SceneCode { get; set; } }
      public class _Site : SaveObjWithPK<_Site, string> { }
      [SqlTable("Scene_Link")] public class _Scene_Link { [SqlColumn("a")] public int A { get; set; } [SqlColumn("b")] public int B { get; set; } }` }]);
    expect(pairs(r).sort()).toEqual([
      "Notes.scene_code>Scenes.code",
      "Scene_Link.a>Scenes.id", "Scene_Link.a>Scenes.id", "Scene_Link.b>Scenes.id", "Scene_Link.b>Scenes.id",
      "Scene_Site.scene>Scenes.id", "Scene_Site.site>_Site.id",
      "Scenes.area>Areas.num",
    ]);
    const scene = r.tables.find((t) => t.table === "Scenes")!;
    expect(scene.schema).toBe("dbo");
    expect(Object.keys(scene.columns)).toEqual(["Id", "AreaID", "Code", "Legacy"]);
  });

  test("discriminators need a type column on the FK side with a string constant; enum casts and const classes resolve", () => {
    const r = extractSqlLinqer([{ path: "m.cs", text: `${base}
      public static class Kinds { public const string Album = "album"; public const string Scene = "scene"; }
      public enum PhotoTypes { Normal, Quiz = 5 }
      [SqlTable("Tasks")] public class _Task : SaveObjWithPK<_Task, int> {
        [SqlColumn("object_type")] public string ObjectType { get; set; }
        [SqlColumn("object_id")] public int? ObjectID { get; set; }
        [SqlColumn("kind")] public int KindID { get; set; }
        [SqlOneToOne(nameof(ObjectID))] [SqlConditionParentConstant(nameof(ObjectType), Kinds.Album, SqlOp.EQ)] public _Album _Album { get; set; }
        [SqlOneToOne(nameof(ObjectID))] [SqlConditionParentConstant(nameof(ObjectType), Kinds.Scene, SqlOp.EQ)] public _SceneX _Scene { get; set; }
        [SqlOneToOne(nameof(ObjectID))] [SqlConditionParentConstant(nameof(KindID), (int)PhotoTypes.Quiz, SqlOp.EQ)] public _Quiz _Quiz { get; set; }
      }
      [SqlTable("Albums")] public class _Album : SaveObjWithPK<_Album, int> { }
      [SqlTable("Scenes")] public class _SceneX : SaveObjWithPK<_SceneX, int> { }
      [SqlTable("Quizzes")] public class _Quiz : SaveObjWithPK<_Quiz, int> { }` }]);
    expect(r.discriminators.map((d) => [d.column, d.values, d.site.line > 1])).toEqual([[["Tasks", "object_type"], ["album", "scene"], true]]);
  });

  test("class summaries become docs", () => {
    const r = extractSqlLinqer([{ path: "m.cs", text: `/// <summary>
      /// Published photo <c>metadata</c>.
      /// </summary>
      [SqlTable("Photos")]
      public class _Photo { [SqlPrimaryKey] [SqlColumn("id")] public int Id { get; set; } }` }]);
    expect(r.docs).toEqual({ Photos: "Published photo metadata." });
  });
});
