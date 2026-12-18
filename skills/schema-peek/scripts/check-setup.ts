// schema-peek needs no packages: Bun provides SQLite, PostgreSQL, MySQL and YAML, and the shared readers in lib/ open XLSX.
const failures: string[] = [];
try {
  const { SQL } = await import("bun");
  if (typeof SQL !== "function") failures.push("Bun.SQL is missing; upgrade Bun for PostgreSQL targets");
  if (typeof Bun.YAML?.parse !== "function") failures.push("Bun.YAML is missing; upgrade Bun for YAML targets");
  await import("../../../lib/zip.ts");
  await import("../../../lib/xml.ts");
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
}
if (failures.length) {
  console.error(`schema-peek setup failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  process.exitCode = 1;
} else console.log("schema-peek setup verified: no packages needed.");
