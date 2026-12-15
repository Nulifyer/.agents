// One small case per tool: the same relationships (books.writer -> authors.id and others) written the way its users write them.
// Expected joins are exact, so a wrong extra join fails too.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type CodeScan, scanCode } from "../../skills/sql-schema-explorer/scripts/lib/code/scan.ts";
import { mini, table } from "./fixtures/mini.ts";

const schema = () => mini([
  table("authors", ["id", "name"]), table("books", ["id", "writer", "author_id", "region", "depot_no", "shelf_ref"]), table("tags", ["id"]),
  table("book_tags", ["book_id", "tag_id"], { primaryKey: ["book_id", "tag_id"] }), table("depots", ["region", "no"], { primaryKey: ["region", "no"] }),
  table("notes", ["id", "subject_type", "subject_id"]),
]);
function scan(files: Record<string, string>): CodeScan {
  const root = mkdtempSync(join(tmpdir(), "sse-readers-"));
  try {
    for (const [name, text] of Object.entries(files)) { const path = join(root, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
    const s = scanCode(schema(), [{ root, label: ".", exclude: [] }]);
    const local = (site: { path: string }) => { site.path = site.path.slice(root.length + 1).replaceAll("\\", "/"); };
    for (const sites of [...s.joins.map((j) => j.sites), ...Object.values(s.mentions), s.unmatched.map((u) => u.site)]) sites.forEach(local);
    return s;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const joins = (s: CodeScan) => [...new Set(s.joins.map((j) => `${j.from.join(" + ")} > ${j.to.join(" + ")}`))].sort();
const WRITER = "books.writer > authors.id", AUTHOR = "books.author_id > authors.id", DEPOT = "books.region + books.depot_no > depots.region + depots.no";
const TAGS = ["book_tags.book_id > books.id", "book_tags.tag_id > tags.id"];

/** [what, files (a string is the text of `file`), expected joins, tool named in the counts] */
type Case = [string, string, string | Record<string, string>, string[], string?];
const run = (cases: Case[]) => {
  for (const [what, file, text, expected, tool] of cases) test(what, () => {
    const s = scan(typeof text === "string" ? { [file]: text } : text);
    expect(joins(s)).toEqual([...expected].sort());
    if (tool) expect(Object.keys(s.stats.tools)).toContain(tool);
  });
};

describe(".NET", () => run([
  ["Dapper: verbatim, raw, and built-up SQL", "Repo.cs", `
    class Repo {
      Task<IEnumerable<Book>> All() => db.QueryAsync<Book, Author, Book>(@"select b.*, a.* from books b
        inner join authors a on a.id = b.writer", (b, a) => b, splitOn: "id");
      void Tags() {
        var sql = new StringBuilder("SELECT t.id FROM tags t ");
        sql.AppendLine("JOIN book_tags bt");
        sql.AppendLine("  ON bt.tag_id = t.id");
        db.Execute("""DELETE FROM book_tags WHERE book_id IN (SELECT id FROM books)""");
      }
    }`, [WRITER, ...TAGS]],
  ["EF attributes on the navigation and on the key property", "Models.cs", `
    public class Db : DbContext { public DbSet<Book> Books { get; set; } public DbSet<Tag> Tags { get; set; } }
    [Table("authors")] public class Person { [Key, Column("id")] public int PersonNo { get; set; } }
    [Table("books")] public class Book { public int Id { get; set; } [Column("writer")] public int WriterNo { get; set; }
      [ForeignKey(nameof(WriterNo))] public Person Writer { get; set; } }
    [Table("book_tags")] public class BookTag { [ForeignKey("Tag")] public int TagId { get; set; } public Tag Tag { get; set; } }
    public class Tag { public int Id { get; set; } }`, [WRITER, TAGS[1] ?? ""], "Entity Framework"],
  ["EF conventions: reference and collection navigations", "Models.cs", `
    public class Db : DbContext { public DbSet<Author> Authors => Set<Author>(); public DbSet<BookTag> BookTags { get; set; } }
    public class Author { public int Id { get; set; } public List<Book> Books { get; } = new(); }
    public class Book { public int Id { get; set; } public int AuthorId { get; set; } }
    public class BookTag { public int BookId { get; set; } public virtual Book? Book { get; set; } public string TagId { get; set; } }`, [AUTHOR, TAGS[0] ?? ""], "Entity Framework"],
  ["EF fluent block with table and column names", "Db.cs", `
    public class Writer { public int Key { get; set; } } public class Novel { public int By { get; set; } public Writer Author { get; set; } public string R { get; set; } public int D { get; set; } public Depot Depot { get; set; } }
    public class Depot { public string Region { get; set; } public int No { get; set; } }
    class Db : DbContext { protected override void OnModelCreating(ModelBuilder modelBuilder) {
      modelBuilder.Entity<Writer>(e => { e.ToTable("authors"); e.Property(x => x.Key).HasColumnName("id"); });
      modelBuilder.Entity<Novel>(entity => {
        entity.ToTable("books", "dbo"); // the old name was novels
        entity.Property(e => e.By).HasColumnName("writer");
        entity.Property(e => e.R).HasColumnName("region").IsRequired(); entity.Property(e => e.D).HasColumnName("depot_no");
        entity.HasOne(d => d.Author).WithMany(p => p.Novels).HasForeignKey(d => d.By).HasConstraintName("FK_x");
        entity.HasOne(d => d.Depot).WithMany().HasForeignKey(d => new { d.R, d.D }).HasPrincipalKey(d => new { d.Region, d.No });
      }); } }`, [WRITER, DEPOT], "Entity Framework"],
  ["EF configuration class in its own file", "", {
    "Book.cs": "public class Book { public int Writer { get; set; } public Author By { get; set; } } public class Author { public int Id { get; set; } public ICollection<Book> Works { get; set; } }",
    "BookConfiguration.cs": `class BookConfiguration : IEntityTypeConfiguration<Book> { public void Configure(EntityTypeBuilder<Book> builder) {
      builder.HasKey(b => b.Id); builder.HasOne(b => b.By).WithMany(a => a.Works).HasForeignKey(b => b.Writer).OnDelete(DeleteBehavior.Cascade); } }`,
  }, [WRITER], "Entity Framework"],
  ["EF fluent chains without a block, from both ends, with another principal key", "Db.cs", `
    public class Author { public int Id { get; set; } public List<Book> Books { get; set; } } public class Book { public int Writer { get; set; } public int Id { get; set; } } public class Book_Tag { public int Book_Id { get; set; } public Book Book { get; set; } }
    class Db : DbContext { void M(ModelBuilder modelBuilder) {
      modelBuilder.Entity<Author>().HasMany(p => p.Books).WithOne().HasForeignKey(v => v.Writer).HasPrincipalKey(p => p.Id);
      modelBuilder.Entity<Book_Tag>().HasOne(r => r.Book).WithMany().HasForeignKey(r => r.Book_Id); } }`, [WRITER, TAGS[0] ?? ""], "Entity Framework"],
  ["EF model snapshot and migrations", "Migrations/Snapshot.cs", `
    partial class S { void B(ModelBuilder modelBuilder) {
      modelBuilder.Entity("Shop.Author", b => { b.Property<int>("Id").HasColumnName("id"); b.ToTable("authors"); });
      modelBuilder.Entity("Shop.Book", b => { b.Property<int>("WriterId").HasColumnName("writer"); b.ToTable("books"); });
      modelBuilder.Entity("Shop.Book", b => { b.HasOne("Shop.Author", "Writer").WithMany("Books").HasForeignKey("WriterId").IsRequired(); }); }
      void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.CreateTable(name: "book_tags", columns: table => new { BookId = table.Column<int>(name: "book_id", nullable: false) },
          constraints: table => { table.ForeignKey(name: "FK", column: x => x.BookId, principalTable: "books", principalColumn: "id"); });
        migrationBuilder.AddForeignKey(name: "FK2", table: "book_tags", column: "tag_id", principalTable: "tags", principalColumn: "id"); } }`, [WRITER, ...TAGS], "EF migrations"],
  ["LINQ query joins, composite keys, where joins, and method joins", "Q.cs", `
    class Db : DbContext { public DbSet<Book> Novels { get; set; } public DbSet<Author> People { get; set; } }
    class Q { void Run() {
      var a = from b in db.Novels
              join p in db.People on b.Writer equals p.Id
              join d in db.Depots on new { R = b.Region, N = b.DepotNo } equals new { R = d.Region, N = d.No } into ds
              where b.Id == filter.Id select b;
      var t = db.BookTags.Where(x => x.TagId > 3).Join(db.Tags, l => new { User = userId, l.TagId }, r => new { User = r.Name, TagId = r.Id }, (l, r) => r);
      var e = from bt in db.BookTags from b in db.Novels where bt.BookId == b.Id select b; } }`, [WRITER, DEPOT, ...TAGS], "LINQ"],
  ["linq2db and ServiceStack", "M.cs", `
    [Table(Name = "books")] public class Book { [Column("writer")] public int By { get; set; } [Association(ThisKey = nameof(By), OtherKey = nameof(Author.Id), CanBeNull = false)] public Author Author { get; set; } }
    [Table(Name = "authors")] public class Author { [Column(Name = "id")] public int Id { get; set; } }
    [Alias("book_tags")] public class Link { [Alias("tag_id")] [References(typeof(Tag))] public int T { get; set; } }`, [WRITER, TAGS[1] ?? ""], "linq2db"],
  ["Fluent NHibernate and FluentMigrator", "M.cs", `
    class Book { public virtual Author Author { get; set; } }
    class BookMap : ClassMap<Book> { public BookMap() { Table("books"); Id(x => x.Id); References(x => x.Author).Column("writer"); } }
    class M : Migration { void Up() { Create.ForeignKey("fk").FromTable("book_tags").ForeignColumn("book_id").ToTable("books").PrimaryColumn("id");
      Create.Table("book_tags").WithColumn("book_id").AsInt32().WithColumn("tag_id").AsInt32().ForeignKey("tags", "id"); } }`, [WRITER, ...TAGS], "FluentMigrator"],
  ["SqlKata", "Q.cs", `class Q { void R() { db.Query("books as b").Join("authors as a", "a.id", "b.writer").Where("a.id", id); } }`, [WRITER], "SqlKata"],
  ["LINQ to SQL designer file", "Shop.dbml", `<?xml version="1.0"?><Database Name="Shop"><Table Name="dbo.books" Member="Books"><Type Name="Book">
    <Column Name="writer" Member="WriterNo" Type="System.Int32"/><Association Name="A_B" Member="Author" ThisKey="WriterNo" OtherKey="Id" Type="Author" IsForeignKey="true"/></Type></Table>
    <Table Name="dbo.authors" Member="Authors"><Type Name="Author"><Column Name="id" Member="Id"/><Association Name="A_B" Member="Books" ThisKey="Id" OtherKey="WriterNo" Type="Book"/></Type></Table></Database>`, [WRITER], "LINQ to SQL"],
]));

describe("JavaScript and TypeScript", () => run([
  ["Prisma", "schema.prisma", `
    /// People who write books for us.
    model Person { no Int @id @map("id")
      books Book[]
      @@map("authors") }
    model Book {
      id Int @id
      writerNo Int @map("writer") // person
      writer Person @relation("by", fields: [writerNo], references: [no], onDelete: Cascade)
      @@map("books")
    }`, [WRITER], "Prisma"],
  ["Drizzle: references, composite key, relations, and eq", "schema.ts", `
    import { pgTable, integer, foreignKey } from 'drizzle-orm/pg-core';
    export const people = pgTable('authors', { id: integer('id').primaryKey() });
    export const depots = pgTable('depots', { region: integer(), no: integer() });
    export const tags = pgTable("tags", { id: integer() });
    export const novels = pgTable('books', { id: integer(), by: integer('writer').notNull().references(() => people.id, { onDelete: 'cascade' }), region: integer(), depotNo: integer('depot_no') },
      (t) => [foreignKey({ columns: [t.region, t.depotNo], foreignColumns: [depots.region, depots.no] })]);
    export const links = pgTable('book_tags', { bookId: integer('book_id'), tagId: integer('tag_id') });
    export const linkRelations = relations(links, ({ one }) => ({ tag: one(tags, { fields: [links.tagId], references: [tags.id] }) }));
    const q = db.select().from(links).innerJoin(novels, eq(links.bookId, novels.id)).where(eq(novels.id, params.id));`, [WRITER, DEPOT, ...TAGS], "Drizzle"],
  ["TypeORM", "book.entity.ts", `
    @Entity('authors') export class Author { @PrimaryGeneratedColumn() id: number; @OneToMany(() => Book, (b) => b.author) books: Book[]; }
    @Entity({ name: 'books' }) export class Book {
      @PrimaryColumn() id: number;
      @ManyToOne(() => Author, (a) => a.books, { nullable: false })
      @JoinColumn({ name: 'writer', referencedColumnName: 'id' })
      author: Author;
      @ManyToOne(type => Depot) @JoinColumn([{ name: 'region', referencedColumnName: 'region' }, { name: 'depot_no', referencedColumnName: 'no' }]) depot: Depot;
      @ManyToMany(() => Tag) @JoinTable({ name: 'book_tags', joinColumn: { name: 'book_id' }, inverseJoinColumn: { name: 'tag_id' } }) tags: Tag[];
      title() { return this.id === other.id; }
    }
    @Entity() export class Depot { @PrimaryColumn() region: string; @PrimaryColumn() no: number; }`, [WRITER, DEPOT, ...TAGS], "TypeORM"],
  ["MikroORM and sequelize-typescript", "", {
    "a.ts": "import { Entity } from '@mikro-orm/core';\n@Entity({ tableName: 'books' }) export class Book { @ManyToOne() author!: Author; }\n@Entity() export class Author { @PrimaryKey() id!: number; }",
    "b.ts": "import { Table } from 'sequelize-typescript';\n@Table({ tableName: 'book_tags' }) export class BookTag extends Model { @ForeignKey(() => Tag) @Column({ field: 'tag_id' }) tagId: number; @BelongsTo(() => Tag) tag: Tag; }\n@Table class Tag extends Model {}",
  }, [AUTHOR, TAGS[1] ?? ""], "MikroORM"],
  ["Sequelize: define, init, associations, and migrations", "models.js", `
    const Person = sequelize.define('Person', { id: DataTypes.INTEGER }, { tableName: 'authors', timestamps: false });
    class Book extends Model { static associate(models) { Book.belongsTo(models.Person, { foreignKey: 'writerNo', as: 'by' }); } }
    Book.init({ writerNo: { type: DataTypes.INTEGER, field: 'writer' } }, { sequelize, tableName: 'books' });
    module.exports = { up: (queryInterface, Sequelize) => queryInterface.createTable('book_tags', { book_id: { type: Sequelize.INTEGER, references: { model: 'books', key: 'id' } } })
      .then(() => queryInterface.addConstraint('book_tags', { fields: ['tag_id'], type: 'foreign key', references: { table: 'tags', field: 'id' } })) };`, [WRITER, ...TAGS], "Sequelize"],
  ["Objection", "book.js", `
    class Book extends Model { static get tableName() { return 'books'; } static get relationMappings() { return {
      by: { relation: Model.BelongsToOneRelation, modelClass: Author, join: { from: 'books.writer', to: 'authors.id' } },
      tags: { relation: Model.ManyToManyRelation, modelClass: Tag, join: { from: 'books.id', through: { from: 'book_tags.book_id', to: 'book_tags.tag_id' }, to: 'tags.id' } } }; } }`, [WRITER, ...TAGS], "Objection"],
  ["Knex and Kysely: joins with aliases and migrations", "q.ts", `
    knex('books as b').leftJoin('authors as a', 'a.id', '=', 'b.writer').select('a.name');
    db.selectFrom('book_tags').innerJoin('tags as t', 't.id', 'book_tags.tag_id').selectAll();
    exports.up = (knex) => knex.schema.createTable('book_tags', (table) => { table.integer('book_id').unsigned().references('id').inTable('books').onDelete('CASCADE'); });
    await db.schema.createTable('books').addColumn('id', 'integer').addColumn('author_id', 'integer', (col) => col.references('authors.id').onDelete('cascade')).execute();`, [WRITER, AUTHOR, ...TAGS], "query builder"],
  ["SQL in template literals, += pieces, and arrays of lines", "q.mjs", `
    const a = sql\`select * from books b join authors a on a.id = b.writer where b.id = \${id}\`;
    let q = 'select * from book_tags bt ';
    q += 'join tags t on t.id = bt.tag_id';
    const r = ['select *', 'from book_tags bt', 'join books b on b.id = bt.book_id'].join(' ');
    const r2 = [
      'select * from book_tags bt',
      'join books b on b.id = bt.book_id',
    ].join('\\n');`, [WRITER, ...TAGS]],
]));

describe("Python", () => run([
  ["SQLAlchemy models, composite keys, filters, and tables", "models.py", `
class Author(Base):
    """People. class Fake(Base): writer = ForeignKey('books.id')"""
    __tablename__ = "authors"
    id: Mapped[int] = mapped_column(primary_key=True)

class Book(Base):
    __tablename__ = 'books'
    __table_args__ = (ForeignKeyConstraint(['region', 'depot_no'], ['depots.region', 'depots.no']), {"schema": "dbo"})
    writer_no: Mapped[int] = mapped_column("writer", ForeignKey("authors.id", ondelete="CASCADE"))

book_tags = Table("book_tags", Base.metadata, Column("book_id", ForeignKey(Book.id)), Column("tag_id", Integer))
tags = Table("tags", Base.metadata, Column("id", Integer))
q = select(Book).join(Author, Book.writer_no == Author.id).where(tags.c.id == book_tags.c.tag_id, Book.id == form.id)
`, [WRITER, DEPOT, ...TAGS], "SQLAlchemy"],
  ["SQLModel and Alembic", "", {
    "m.py": "from sqlmodel import SQLModel, Field\nclass Book(SQLModel, table=True):\n    __tablename__ = 'books'\n    author_id: int | None = Field(default=None, foreign_key=\"authors.id\")\n",
    "versions/1.py": "from alembic import op\ndef upgrade():\n    op.create_table('book_tags', sa.Column('book_id', sa.Integer(), nullable=False), sa.ForeignKeyConstraint(['book_id'], ['books.id'], ))\n    op.create_foreign_key(None, 'book_tags', 'tags', ['tag_id'], ['id'])\n",
  }, [AUTHOR, ...TAGS], "Alembic"],
  ["Django", "library/models.py", `
from django.db import models
class Author(models.Model):
    name = models.CharField(max_length=9)
    class Meta:
        db_table = "authors"

class Book(models.Model):
    author = models.ForeignKey(Author, on_delete=models.CASCADE)
    by = models.ForeignKey("library.Author", models.PROTECT, db_column="writer", related_name="+")
    tags = models.ManyToManyField("Tag", db_table="book_tags")
    class Meta:
        db_table = "books"
class Tag(models.Model):
    name = models.CharField(max_length=9)
`, [AUTHOR, WRITER, ...TAGS], "Django"],
  ["Peewee", "m.py", "class Book(Model):\n    author = ForeignKeyField(Author, backref='books')\n    by = ForeignKeyField(Author, column_name='writer')\n    class Meta:\n        table_name = 'books'\n", [AUTHOR, WRITER], "Peewee"],
  ["SQL in a notebook", "x.ipynb", JSON.stringify({ cells: [{ cell_type: "code", source: ["q = \"\"\"select *\n", "from books b\n", "join authors a on a.id = b.writer\"\"\"\n"] }] }, null, 1), [WRITER]],
]));

describe("JVM", () => run([
  ["JPA with join columns, composite keys, and join tables", "Book.java", `
    /** A published book in the catalog. */
    @Entity
    @Table(name = "books", schema = "dbo")
    public class Book {
      @Id private Long id;
      @ManyToOne(fetch = FetchType.LAZY) @JoinColumn(name = "writer", referencedColumnName = "id", nullable = false)
      private Author writtenBy;
      @ManyToOne @JoinColumns({ @JoinColumn(name = "region", referencedColumnName = "region"), @JoinColumn(name = "depot_no", referencedColumnName = "no") })
      private Depot depot;
      @ManyToMany
      @JoinTable(name = "book_tags", joinColumns = @JoinColumn(name = "book_id"), inverseJoinColumns = @JoinColumn(name = "tag_id"))
      private Set<Tag> tags = new HashSet<>();
      public Author getWrittenBy() { return writtenBy; }
    }`, [WRITER, DEPOT, ...TAGS], "JPA"],
  ["Kotlin JPA and Exposed", "", {
    "Book.kt": "@Entity\n@Table(name = \"books\")\nclass Book(\n  @Id val id: Long,\n  @ManyToOne val author: Author,\n  @ManyToOne @JoinColumn(name = \"writer\") var by: Author? = null\n)",
    "Tables.kt": "import org.jetbrains.exposed.sql.Table\nobject Links : Table(\"book_tags\") { val book = reference(\"book_id\", Books); val tagId = integer(\"tag_id\").references(Tags.id) }\nobject Books : IntIdTable(\"books\") { val x = text(\"x\") }\nobject Tags : IntIdTable() { val y = text(\"y\") }",
  }, [AUTHOR, WRITER, ...TAGS], "Exposed"],
  ["MyBatis mapper XML and Hibernate XML; other XML is not read", "", {
    "BookMapper.xml": "<mapper namespace=\"x\"><select id=\"all\" resultType=\"Book\">\n select * from books b <if test=\"a != null\">join authors a on a.id = b.writer</if> where b.id &lt;= #{id}</select></mapper>",
    "Tag.hbm.xml": "<hibernate-mapping><class name=\"x.BookTag\" table=\"book_tags\"><many-to-one name=\"tag\" class=\"x.Tag\" column=\"tag_id\"/></class></hibernate-mapping>",
    "pom.xml": "<project>select * from book_tags t join books b on b.id = t.book_id</project>",
  }, [WRITER, TAGS[1] ?? ""], "Hibernate XML"],
  ["jOOQ", "Q.java", "import org.jooq.*; class Q { void r() { var a = AUTHORS.as(\"a\"); Authors p = AUTHORS.as(\"p\"); ctx.select().from(BOOKS).join(p).on(BOOKS.WRITER.eq(p.ID)).where(BOOKS.ID.eq(id)); } }", [WRITER], "jOOQ"],
]));

describe("PHP, Ruby, Go, and Rust", () => run([
  ["Eloquent models, migrations, and query builder", "", {
    "Book.php": "<?php\nclass Book extends Model {\n  public function author(): BelongsTo { return $this->belongsTo(Author::class); }\n  public function by() { return $this->belongsTo(\\App\\Models\\Author::class, 'writer', 'id'); }\n  public function tags() { return $this->belongsToMany(Tag::class, 'book_tags'); }\n}",
    "2020_create.php": "<?php Schema::create('books', function (Blueprint $table) { $table->id(); $table->foreignId('author_id')->constrained()->cascadeOnDelete(); $table->foreign(['region', 'depot_no'])->references(['region', 'no'])->on('depots'); });",
  }, [AUTHOR, WRITER, DEPOT, ...TAGS], "Laravel migrations"],
  ["PHP strings over several lines, heredocs, and page text with apostrophes", "page.php", `<p>Don't read "this</p>
<?php
$q = "select * from books b
  join authors a on a.id = b.writer";
$r = <<<SQL
  select * from book_tags bt
  join tags t on t.id = bt.tag_id
  SQL;
DB::table('book_tags')->join('books as b', 'b.id', '=', 'book_tags.book_id');
?>
<p>It's done</p>`, [WRITER, ...TAGS], "PHP query builder"],
  ["Doctrine attributes and annotations", "", {
    "Book.php": "<?php\n#[ORM\\Entity]\n#[ORM\\Table(name: 'books')]\nclass Book {\n  #[ORM\\ManyToOne(targetEntity: Author::class)]\n  #[ORM\\JoinColumn(name: 'writer', referencedColumnName: 'id')]\n  private ?Author $by = null;\n  #[ORM\\ManyToOne]\n  private Author $author;\n}",
    "BookTag.php": "<?php\n/**\n * @ORM\\Entity\n * @ORM\\Table(name=\"book_tags\")\n */\nclass BookTag {\n  /**\n   * @ORM\\ManyToOne(targetEntity=\"App\\Entity\\Tag\")\n   * @ORM\\JoinColumn(name=\"tag_id\", referencedColumnName=\"id\")\n   */\n  private $label;\n}",
  }, [AUTHOR, WRITER, TAGS[1] ?? ""], "Doctrine"],
  ["Active Record and Rails migrations", "", {
    "app/models/book.rb": "class Book < ApplicationRecord\n  belongs_to :author, optional: true\n  belongs_to :by, class_name: 'Author', foreign_key: :writer # people\n  has_many :book_tags, dependent: :destroy\n  has_many :tags, through: :book_tags\n  belongs_to :owner, polymorphic: true\nend",
    "db/schema.rb": "create_table \"book_tags\" do |t|\n  t.references :tag, foreign_key: true\nend\nadd_foreign_key \"books\", \"authors\", column: \"writer\"\n",
    "app/q.rb": "q = <<~SQL\n  select * from books b join depots d\n    on d.region = b.region and d.no = b.depot_no\nSQL\n",
  }, [AUTHOR, WRITER, DEPOT, ...TAGS], "Active Record"],
  ["GORM", "", {
    "m.go": "package m\nimport \"gorm.io/gorm\"\ntype Author struct {\n\tID int\n\tBooks []Book\n}\ntype Book struct {\n\tID int\n\tAuthorID int\n\tWriterNo int `gorm:\"column:writer\"`\n\tBy Author `gorm:\"foreignKey:WriterNo;references:ID\"`\n\tTags []Tag `gorm:\"many2many:book_tags;\"`\n}\ntype Tag struct {\n\tID int\n}\n",
  }, [AUTHOR, WRITER, ...TAGS], "GORM"],
  ["Bun", "m.go", "type Book struct {\n\tbun.BaseModel `bun:\"table:books,alias:b\"`\n\tWriterID int64 `bun:\"writer\"`\n\tAuthor *Person `bun:\"rel:belongs-to,join:writer=id\"`\n}\ntype Person struct {\n\tbun.BaseModel `bun:\"table:authors\"`\n\tID int64\n}\n", [WRITER], "Bun"],
  ["Diesel and SeaORM", "", {
    "schema.rs": "diesel::joinable!(books -> authors (writer));\n",
    "entity/book_tag.rs": "use sea_orm::entity::prelude::*;\n#[sea_orm(table_name = \"book_tags\")]\npub struct Model {}\n#[sea_orm(belongs_to = \"super::tag::Entity\", from = \"Column::TagId\", to = \"super::tag::Column::Id\")]\nTag,\n",
    "q.rs": "let q = sqlx::query(r#\"select * from book_tags t\n join books b on b.id = t.book_id\"#); let x: &'static str = \"\";",
  }, [WRITER, ...TAGS], "Diesel"],
]));

describe("SQL forms and schema files", () => run([
  ["foreign keys in DDL, also when the database has none", "schema.sql", `
    CREATE TABLE [dbo].[books] (id int PRIMARY KEY, [writer] int NOT NULL CONSTRAINT fk REFERENCES dbo.authors, region char(2), depot_no int, -- REFERENCES tags (id)
      CONSTRAINT fk2 FOREIGN KEY (region, depot_no) REFERENCES depots (region, [no]));
    ALTER TABLE ONLY public.book_tags ADD CONSTRAINT fk3 FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE;
    CREATE TABLE IF NOT EXISTS \`book_tags\` (\`book_id\` int, KEY k (\`book_id\`), FOREIGN KEY (\`book_id\`) REFERENCES \`books\` (\`id\`));`, [WRITER, DEPOT, ...TAGS], "SQL DDL"],
  ["IN and NOT IN subqueries, USING", "q.sql", `
    SELECT * FROM books b WHERE b.writer IN (SELECT a.id FROM authors a WHERE a.name = 'x');
    DELETE FROM book_tags WHERE tag_id NOT IN (SELECT DISTINCT id FROM tags);
    SELECT * FROM books JOIN depots USING (region);`, [WRITER, TAGS[1] ?? "", "books.region > depots.region"]],
  ["dbt models", "models/a.sql", "{{ config(materialized='view') }}\nselect * from {{ ref('books') }} b\njoin {{ source('raw', \"authors\") }} a on a.id = b.writer\n{% if x %} where b.id = {{ var('y') }} {% endif %}", [WRITER]],
  ["dbdiagram", "db.dbml", "Table books as B {\n  id int [pk]\n  writer int [not null, ref: > authors.id]\n}\nRef: book_tags.tag_id > tags.id // links\nRef: books.id < book_tags.book_id\nRef: books.(region, depot_no) > depots.(region, no)", [WRITER, DEPOT, ...TAGS], "DBML"],
  ["PowerShell, shell, and Kotlin strings", "", {
    "a.ps1": "# it's a script\n$q = @\"\nselect * from books b\njoin authors a on a.id = b.writer\n\"@\n",
    "b.sh": "# don't stop\npsql <<SQL\nselect * from book_tags t join tags g on g.id = t.tag_id\nSQL\n",
    "c.kt": "val q = \"\"\"select * from book_tags t\n  join books b on b.id = t.book_id\"\"\"",
  }, [WRITER, ...TAGS]],
]));

describe("join conditions as strings", () => run([
  ["TypeORM query builder and Doctrine DBAL", "", {
    "a.ts": "repo.createQueryBuilder('b').from(Book, 'b').innerJoin(Author, 'a', 'a.id = b.writer').getMany();",
    "b.php": "<?php $qb->select('*')->from('book_tags', 'l')->innerJoin('l', 'tags', 't', 't.id = l.tag_id'); $this->db->from('books')->join('book_tags', 'books.id = book_tags.book_id');",
  }, [WRITER, ...TAGS], "PHP query builder"],
  ["xorm, GORM, and Dapper's SqlBuilder", "", {
    "a.go": "sess.Table(\"book_tags\").Join(\"INNER\", \"tags\", \"`tags`.id = `book_tags`.tag_id\")\ndb.Table(\"books b\").Joins(\"left join authors a on a.id = b.writer\").Scan(&r)",
    "b.cs": "class Q { void R() { var b = new SqlBuilder(); var t = b.AddTemplate(\"select * from book_tags bt /**innerjoin**/\"); b.InnerJoin(\"books b on b.id = bt.book_id\"); } }",
  }, [WRITER, ...TAGS], "query builder"],
]));

describe("what is not a join", () => run([
  ["comparisons of other values, unknown tables, and names that fit two tables", "x.ts", `
    if (book.id === author.id) {} ; on('click.a', 'b.c'); items.join('a.b', 'c.d');
    knex('nope as n').join('authors as a', 'a.id', 'n.writer');`, []],
  ["commented-out models", "m.cs", `
    class Db : DbContext { public DbSet<Book> Books { get; set; } }
    public class Author { public int Id { get; set; } }
    public class Book { public int Id { get; set; } /* [ForeignKey("Writer")] public Author By { get; set; } public int AuthorId { get; set; } */ }`, []],
]));

describe("leads", () => {
  test("a stated relationship whose column is unknown is reported with its site", () => {
    const s = scan({ "m.py": "from django.db import models\nclass Book(models.Model):\n    editor = models.ForeignKey('Author', models.CASCADE)\n" });
    expect(joins(s)).toEqual([]);
    expect(s.unmatched).toEqual([{ text: "Django: books (editor_id) -> authors", site: { path: "m.py", line: 3 } }]);
    expect(s.stats.tools["Django"]).toEqual({ stated: 1, matched: 0 });
  });
  test("models name the targets of a polymorphic column", () => {
    const s = scan({
      "book.rb": "class Book < ApplicationRecord\n  has_many :notes, as: :subject\nend",
      "Author.php": "<?php class Author extends Model { public function notes() { return $this->morphMany(Note::class, 'subject'); } }",
    });
    expect(s.polymorphic).toEqual({ "notes.subject_id": ["authors", "books"] });
  });
  test("Rails: shared options, namespaces, concerns, and nested classes", () => {
    const s = scan({
      "a.rb": "class Shop::Book < ApplicationRecord\n  self.table_name = :books\n  class Draft < Base\n  end\n  with_options class_name: 'Author', optional: true do\n    belongs_to :writer, foreign_key: :writer\n  end\nend",
      "b.rb": "module Tag::Associations\n  extend ActiveSupport::Concern\n  included do\n    has_many :book_tags, inverse_of: :tag\n  end\nend",
    });
    expect(joins(s)).toEqual([TAGS[1] ?? "", WRITER]);
  });
  test("mentions: the most telling line of each file, in any spelling", () => {
    const s = scan({
      "a.js": "const shelfRef = 1;\nshelves.find((s) => s.id === book.shelfRef);\n",
      "b.py": "shelf_ref = None\n",
      "c.cs": "var x = books.Join(shelves, b => b.ShelfRef, s => s.Id);\n",
    });
    expect(s.mentions["shelfref"]).toEqual([{ path: "c.cs", line: 1 }, { path: "a.js", line: 2 }, { path: "b.py", line: 1 }]);
  });
  test("class comments become descriptions; model classes count as use of the table", () => {
    const s = scan({ "Book.java": "/** A published book in the catalog. */\n@Entity @Table(name = \"books\")\npublic class Book { @Id Long id; }", "s.prisma": "/// People who write books.\nmodel Author {\n  id Int @id\n}" });
    expect(s.docs).toEqual({ authors: "People who write books.", books: "A published book in the catalog." });
    expect(s.usage).toMatchObject({ books: 1, authors: 1, tags: 0 });
  });
});
