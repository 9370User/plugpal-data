/**
 * Builds the offline road graph of a country (roads.bin.gz + roads.json) from the segments
 * extracted by extract_roads.py. See src/routing/roadGraph.ts for the format.
 *
 *   npx tsx scripts/build-roads.ts --country MA --release 2026-12-16.0 \
 *     --in MA.ndjson.gz --out apps/mobile/public/data/v2/MA [--classes motorway,trunk,primary,secondary]
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';

import { buildRoadGraph, parseRoadGraph, ROAD_GRAPH_VERSION, type RoadSegmentInput } from '../src/routing/roadGraph';

const args = Object.fromEntries(
  process.argv.slice(2).reduce<[string, string][]>((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] ?? '']] : acc), []),
);

async function main() {
  const { country, release, in: input, out } = args as Record<string, string>;
  if (!country || !release || !input || !out) throw new Error('usage: --country CC --release R --in file.ndjson.gz --out dir');
  const segments: RoadSegmentInput[] = [];
  const lines = readline.createInterface({ input: fs.createReadStream(input).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  // Optional: only these road classes (e.g. a lighter graph for a large country).
  const classes = args.classes ? new Set(args.classes.split(',')) : null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const seg = JSON.parse(line) as RoadSegmentInput;
    if (!classes || classes.has(seg.c)) segments.push(seg);
  }

  const started = Date.now();
  const { bytes, stats } = buildRoadGraph(segments);
  const gz = zlib.gzipSync(bytes, { level: 9 });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'roads.bin.gz'), gz);
  const meta = {
    version: ROAD_GRAPH_VERSION,
    country,
    source: { name: 'Overture Maps', release, license: 'ODbL-1.0', attribution: '© OpenStreetMap contributors, Overture Maps Foundation' },
    generatedAt: new Date().toISOString(),
    bytes: bytes.byteLength,
    gzBytes: gz.byteLength,
    bbox: parseRoadGraph(bytes).bbox,
    nodes: stats.nodes,
    edges: stats.edges,
  };
  fs.writeFileSync(path.join(out, 'roads.json'), JSON.stringify(meta, null, 2));
  console.log(
    `${country}: ${stats.segments} segments -> ${stats.nodes} nodes, ${stats.edges} edges, ${stats.points} shape points; ` +
      `${(bytes.byteLength / 1e6).toFixed(1)} MB, gzip ${(gz.byteLength / 1e6).toFixed(1)} MB (${((Date.now() - started) / 1000).toFixed(0)} s)`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
