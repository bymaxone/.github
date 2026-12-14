// Says how close each shard came to running out of memory, from its reports/shard-N.resources.
// Usage: node memory.mjs <shard-N.resources>...
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WARN_BELOW_MIB = 1024;

// The lowest available memory, the most swap in use, and the largest resident set one process of
// each role reached. A field a line does not carry is skipped, never read as zero.
export function readSamples(text) {
  let lowest = null;
  let swap = null;
  const largest = new Map();
  for (const line of text.split('\n')) {
    const available = /\savail_mib=(\d+)(?:\s|$)/.exec(line);
    if (available) lowest = Math.min(lowest ?? Infinity, Number(available[1]));
    const used = /\sswap_used_mib=(\d+)(?:\s|$)/.exec(line);
    if (used) swap = Math.max(swap ?? 0, Number(used[1]));
    for (const [, role, mib] of (/\sprocs=(\S+)/.exec(line)?.[1] ?? '').matchAll(/([a-z]+):(\d+)/g)) {
      largest.set(role, Math.max(largest.get(role) ?? 0, Number(mib)));
    }
  }
  return { lowest, swap, largest };
}

export function summaryLines(label, { lowest, swap, largest }) {
  if (lowest === null) return [`- ${label}: no memory sample was recorded.`];
  const roles = [...largest.keys()].sort().map((role) => `${role} ${largest.get(role)} MiB`);
  const lines = [
    `- ${label}: lowest available memory ${lowest} MiB` +
      (swap === null ? '' : `, most swap used ${swap} MiB`) +
      (roles.length === 0 ? '' : `; largest process: ${roles.join(', ')}`),
  ];
  if (lowest < WARN_BELOW_MIB) lines.push(`  - Warning: ${label} went under 1 GiB of available memory (${lowest} MiB).`);
  return lines;
}

const shardNumber = (path) => Number(/shard-(\d+)\.resources$/.exec(path)?.[1] ?? Infinity);

function main(paths) {
  if (paths.length === 0) {
    console.error('Usage: node memory.mjs <shard-N.resources>...');
    process.exit(2);
  }
  for (const path of [...paths].sort((a, b) => shardNumber(a) - shardNumber(b))) {
    const number = shardNumber(path);
    // A name that is not a shard's is printed into a markdown summary, so only plain characters stay.
    const label = Number.isFinite(number) ? `shard ${number}` : basename(path).replace(/[^A-Za-z0-9._-]/g, '') || 'shard ?';
    console.log(summaryLines(label, readSamples(readFileSync(path, 'utf8'))).join('\n'));
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
