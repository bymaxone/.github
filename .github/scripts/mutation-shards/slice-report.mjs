// Trims a warm shard's report to the shard's own slice. Layer: CI tooling for mutation-pr.yml.
//
//   node slice-report.mjs --report <file> --plan plan.json --index N
//
// A shard of the per-pull-request run starts from the whole merged baseline, and Stryker writes the
// incremental file back with every file the baseline held, not only the slice it just ran. The merge
// refuses a file from outside a shard's slice, and keeps that refusal: it is what catches a partition
// that overlaps. So the report is cut down to the slice first. A file the baseline held that the slice
// no longer lists (deleted or renamed since) is dropped, which keeps the next baseline to the tree.
// A slice file the report lacks is an error: that shard did not measure it.
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, readJson } from './lib.mjs';

/** The report with only the files of `slice`, and the names of the files it dropped. */
export function sliceReport(report, slice) {
  // A file cut into line ranges sits in `ranges`, not in `files`; the shard still reports it whole.
  const listed = [...new Set([...slice.files, ...(slice.ranges ?? []).map((r) => r.file)])];
  const wanted = new Set(listed);
  const present = Object.keys(report.files ?? {});
  const missing = listed.filter((file) => !present.includes(file));
  if (missing.length > 0) throw new Error(`Shard ${slice.index} did not report ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}, which its slice lists.`);
  const files = Object.fromEntries(Object.entries(report.files).filter(([file]) => wanted.has(file)));
  return { report: { ...report, files }, dropped: present.filter((file) => !wanted.has(file)) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const plan = readJson(args.plan);
  const slice = plan.shards.find((s) => s.index === Number(args.index));
  if (!slice) throw new Error(`The plan has no shard ${args.index}.`);
  const { report, dropped } = sliceReport(readJson(args.report), slice);
  writeFileSync(args.report, JSON.stringify(report));
  console.log(`Shard ${slice.index}: kept ${Object.keys(report.files).length} files, dropped ${dropped.length} from the restored baseline.`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation shards::${error.message}`);
    process.exit(1);
  });
}
