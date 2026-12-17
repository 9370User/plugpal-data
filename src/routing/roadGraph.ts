/**
 * Offline road graph: the drivable roads of a country in a compact binary file, downloaded with
 * the offline map so a route can be planned on the phone without internet.
 *
 * Built every night from Overture Maps road segments (scripts/roads), read on the phone with
 * `parseRoadGraph` and searched with `routeOffline` (offlineRouter.ts).
 *
 * File layout (little endian, every section starts on a 4-byte boundary):
 *   header (64 bytes): magic "EVRG", version, nodeCount, edgeCount, wayCount, pointCount,
 *                      stringCount, stringBytes, bbox (min lat, min lon, max lat, max lon, E6)
 *   nodeLat i32[n], nodeLon i32[n]           node positions (degrees × 1e6)
 *   firstEdge u32[n + 1]                     outgoing edges of node i: firstEdge[i] .. firstEdge[i+1]
 *   edgeTo u32[e], edgeLen f32[e] (m), edgeTime f32[e] (s)
 *   edgeWay u32[e]                           way index; bit 31 set when the edge runs against the way
 *   wayFirstPoint u32[w + 1]                 shape points between the two end nodes
 *   wayName u32[w], wayRef u32[w]            string index + 1 (0 = none)
 *   wayClass u8[w], wayFlags u8[w]           road class index, bit 0 = link (ramp)
 *   pointLat i32[p], pointLon i32[p]
 *   stringOffsets u32[s + 1], strings u8[]  UTF-8
 */
import type { LatLng } from '../geo';

export const ROAD_GRAPH_MAGIC = 0x47525645; // "EVRG"
export const ROAD_GRAPH_VERSION = 1;
const HEADER_BYTES = 64;

export const ROAD_CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street', 'service'] as const;
export type RoadClass = (typeof ROAD_CLASSES)[number];

/** Typical speed (km/h) on a road without a signed limit. */
export const DEFAULT_KMH: Record<RoadClass, number> = {
  motorway: 120,
  trunk: 100,
  primary: 80,
  secondary: 70,
  tertiary: 60,
  unclassified: 50,
  residential: 30,
  living_street: 15,
  service: 20,
};
const LINK_KMH = 50;
/** Driving is slower than the limit on average (bends, junctions, towns, traffic). */
const SPEED_FACTOR = 0.78;
/** Shape points closer than this to the simplified line are dropped. */
const SIMPLIFY_M = 8;

/** One road segment as extracted from Overture (see scripts/roads/extract_roads.py). */
export interface RoadSegmentInput {
  /** Road class (motorway, trunk…). */
  c: string;
  /** 1 for a link (ramp). */
  k: number;
  /** Name ('' when none). */
  n: string;
  /** Route reference such as "A7" ('' when none). */
  r: string;
  /** 1 = only along the geometry, -1 = only against it, 0 = both ways. */
  o: number;
  /** Signed maximum speed (km/h), when known. */
  s: number | null;
  /** Connectors (junction ids) with their position along the segment (0 to 1). */
  x: [string, number][];
  /** Geometry as [lon, lat] pairs. */
  g: [number, number][];
}

export interface RoadGraph {
  nodeCount: number;
  edgeCount: number;
  wayCount: number;
  bbox: { minLat: number; minLon: number; maxLat: number; maxLon: number };
  nodeLat: Int32Array;
  nodeLon: Int32Array;
  firstEdge: Uint32Array;
  edgeTo: Uint32Array;
  edgeLen: Float32Array;
  edgeTime: Float32Array;
  edgeWay: Uint32Array;
  wayFirstPoint: Uint32Array;
  wayName: Uint32Array;
  wayRef: Uint32Array;
  wayClass: Uint8Array;
  wayFlags: Uint8Array;
  pointLat: Int32Array;
  pointLon: Int32Array;
  /** String `i` (0-based), decoded on demand. */
  string(i: number): string;
}

export const REVERSED = 0x80000000;

// ---------------------------------------------------------------- geometry helpers

const R = 6371008.8;
const RAD = Math.PI / 180;

/** Distance in metres (equirectangular: exact enough for the short pieces of a road). */
export function fastDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const x = (lon2 - lon1) * RAD * Math.cos(((lat1 + lat2) / 2) * RAD);
  const y = (lat2 - lat1) * RAD;
  return Math.sqrt(x * x + y * y) * R;
}

type Pt = [number, number]; // [lon, lat]

function lineLength(pts: Pt[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += fastDistanceM(pts[i - 1]![1], pts[i - 1]![0], pts[i]![1], pts[i]![0]);
  return d;
}

/** The part of a line between two fractions of its length. */
function slice(pts: Pt[], cum: number[], total: number, a: number, b: number): Pt[] {
  const from = a * total;
  const to = b * total;
  const at = (d: number): Pt => {
    let i = 1;
    while (i < cum.length - 1 && cum[i]! < d) i++;
    const seg = cum[i]! - cum[i - 1]!;
    const t = seg > 0 ? (d - cum[i - 1]!) / seg : 0;
    const p = pts[i - 1]!;
    const q = pts[i]!;
    return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  };
  const out: Pt[] = [at(from)];
  for (let i = 0; i < pts.length; i++) if (cum[i]! > from && cum[i]! < to) out.push(pts[i]!);
  out.push(at(to));
  return out;
}

/** Douglas–Peucker, in metres. Keeps both ends. */
function simplify(pts: Pt[], tolM: number): Pt[] {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  const lat0 = pts[0]![1];
  const kx = Math.cos(lat0 * RAD) * RAD * R;
  const ky = RAD * R;
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const ax = pts[i]![0] * kx, ay = pts[i]![1] * ky;
    const bx = pts[j]![0] * kx, by = pts[j]![1] * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1, bestD = tolM;
    for (let k = i + 1; k < j; k++) {
      const px = pts[k]![0] * kx - ax, py = pts[k]![1] * ky - ay;
      const t = len2 > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const ex = px - t * dx, ey = py - t * dy;
      const d = Math.sqrt(ex * ex + ey * ey);
      if (d > bestD) { bestD = d; best = k; }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i, best], [best, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
}

// ---------------------------------------------------------------- build

interface Piece {
  from: number;
  to: number;
  pts: Pt[];
  cls: number;
  link: boolean;
  name: string;
  ref: string;
  /** true = only from → to. */
  oneway: boolean;
  kmh: number;
  alive: boolean;
  /** Position in the piece list. */
  id: number;
}

function sameRoad(a: Piece, b: Piece): boolean {
  return a.cls === b.cls && a.link === b.link && a.name === b.name && a.ref === b.ref && a.kmh === b.kmh && a.oneway === b.oneway;
}

export interface BuildStats {
  segments: number;
  nodes: number;
  edges: number;
  ways: number;
  points: number;
  bytes: number;
}

/**
 * Builds the binary graph from road segments. Junctions shared by two or more segments become
 * nodes; a road running on through a junction with nothing else is joined into one way.
 */
export function buildRoadGraph(segments: Iterable<RoadSegmentInput>): { bytes: Uint8Array; stats: BuildStats } {
  const list = Array.isArray(segments) ? (segments as RoadSegmentInput[]) : [...segments];
  // How many segments use each junction.
  const uses = new Map<string, number>();
  for (const s of list) for (const [id] of s.x) uses.set(id, (uses.get(id) ?? 0) + 1);

  const nodeIndex = new Map<string, number>();
  const nodePos: Pt[] = [];
  const node = (id: string, p: Pt) => {
    let i = nodeIndex.get(id);
    if (i === undefined) {
      i = nodePos.length;
      nodeIndex.set(id, i);
      nodePos.push(p);
    }
    return i;
  };

  const pieces: Piece[] = [];
  for (const s of list) {
    const cls = ROAD_CLASSES.indexOf(s.c as RoadClass);
    if (cls < 0 || s.g.length < 2) continue;
    const link = !!s.k;
    const kmh = Math.max(5, Math.min(s.s ?? (link ? LINK_KMH : DEFAULT_KMH[ROAD_CLASSES[cls]!]), 140));
    const cum = [0];
    for (let i = 1; i < s.g.length; i++) cum.push(cum[i - 1]! + fastDistanceM(s.g[i - 1]![1], s.g[i - 1]![0], s.g[i]![1], s.g[i]![0]));
    const total = cum[cum.length - 1]!;
    if (total <= 0) continue;
    // Junctions where the road meets another (plus both ends), in order along the road.
    const cuts = s.x
      .filter(([id, at]) => at <= 0 || at >= 1 || (uses.get(id) ?? 0) >= 2)
      .sort((a, b) => a[1] - b[1]);
    if (!cuts.length || cuts[0]![1] > 0) cuts.unshift([`start:${s.g[0]![0]},${s.g[0]![1]}`, 0]);
    if (cuts[cuts.length - 1]![1] < 1) cuts.push([`end:${s.g[s.g.length - 1]![0]},${s.g[s.g.length - 1]![1]}`, 1]);
    for (let i = 1; i < cuts.length; i++) {
      const [idA, a] = cuts[i - 1]!;
      const [idB, b] = cuts[i]!;
      if (b <= a || idA === idB) continue;
      let pts = slice(s.g, cum, total, Math.max(0, a), Math.min(1, b));
      let from = node(idA, pts[0]!);
      let to = node(idB, pts[pts.length - 1]!);
      if (s.o === -1) {
        pts = pts.slice().reverse();
        [from, to] = [to, from];
      }
      pieces.push({ from, to, pts, cls, link, name: s.n ?? '', ref: s.r ?? '', oneway: s.o !== 0, kmh, alive: true, id: pieces.length });
    }
  }

  // Join pieces through junctions that only continue the same road.
  const incident: number[][] = nodePos.map(() => []);
  pieces.forEach((p, i) => {
    incident[p.from]!.push(i);
    if (p.to !== p.from) incident[p.to]!.push(i);
  });
  for (let v = 0; v < nodePos.length; v++) {
    const inc = incident[v]!.filter((i) => pieces[i]!.alive);
    if (inc.length !== 2) continue;
    const p = pieces[inc[0]!]!;
    const q = pieces[inc[1]!]!;
    if (p === q || p.from === p.to || q.from === q.to || !sameRoad(p, q)) continue;
    let first: Piece, second: Piece;
    if (p.to === v && q.from === v) [first, second] = [p, q];
    else if (q.to === v && p.from === v) [first, second] = [q, p];
    else if (p.oneway) continue; // one-way roads meeting head to head or tail to tail
    else if (p.to === v && q.to === v) {
      q.pts.reverse();
      [q.from, q.to] = [q.to, q.from];
      [first, second] = [p, q];
    } else {
      p.pts.reverse();
      [p.from, p.to] = [p.to, p.from];
      [first, second] = [p, q];
    }
    if (first.from === second.to) continue; // would close a loop on itself
    first.pts = first.pts.concat(second.pts.slice(1));
    first.to = second.to;
    second.alive = false;
    const other = incident[second.to]!;
    const k = other.indexOf(second.id);
    if (k >= 0) other[k] = first.id;
    incident[v] = [];
  }

  // Keep only used nodes, renumbered.
  const alive = pieces.filter((p) => p.alive);
  const newId = new Int32Array(nodePos.length).fill(-1);
  const nodes: Pt[] = [];
  for (const p of alive)
    for (const v of [p.from, p.to])
      if (newId[v] === -1) {
        newId[v] = nodes.length;
        nodes.push(nodePos[v]!);
      }

  // Ways and directed edges.
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  const str = (s: string) => {
    if (!s) return 0;
    let i = stringIndex.get(s);
    if (i === undefined) {
      i = strings.length;
      stringIndex.set(s, i);
      strings.push(s);
    }
    return i + 1;
  };
  const wayPts: Pt[][] = [];
  const wayName: number[] = [];
  const wayRef: number[] = [];
  const wayClass: number[] = [];
  const wayFlags: number[] = [];
  const edges: { from: number; to: number; len: number; time: number; way: number }[] = [];
  for (const p of alive) {
    const pts = simplify(p.pts, SIMPLIFY_M);
    const len = Math.max(1, lineLength(p.pts));
    const time = len / ((p.kmh * SPEED_FACTOR) / 3.6);
    const w = wayPts.length;
    wayPts.push(pts.slice(1, -1));
    wayName.push(str(p.name));
    wayRef.push(str(p.ref));
    wayClass.push(p.cls);
    wayFlags.push(p.link ? 1 : 0);
    const from = newId[p.from]!;
    const to = newId[p.to]!;
    edges.push({ from, to, len, time, way: w });
    if (!p.oneway) edges.push({ from: to, to: from, len, time, way: (w | REVERSED) >>> 0 });
  }
  edges.sort((a, b) => a.from - b.from);

  const n = nodes.length;
  const e = edges.length;
  const w = wayPts.length;
  const p = wayPts.reduce((s, x) => s + x.length, 0);
  const enc = new TextEncoder();
  const strBytes = strings.map((s) => enc.encode(s));
  const sBytes = strBytes.reduce((s, b) => s + b.length, 0);
  const pad = (x: number) => (x + 3) & ~3;
  const size =
    HEADER_BYTES + 8 * n + 4 * (n + 1) + 16 * e + 4 * (w + 1) + 8 * w + 2 * pad(w) + 8 * p + 4 * (strings.length + 1) + pad(sBytes);
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  let bbox = { minLat: Infinity, minLon: Infinity, maxLat: -Infinity, maxLon: -Infinity };
  for (const [lon, lat] of nodes) {
    bbox = { minLat: Math.min(bbox.minLat, lat), minLon: Math.min(bbox.minLon, lon), maxLat: Math.max(bbox.maxLat, lat), maxLon: Math.max(bbox.maxLon, lon) };
  }
  const e6 = (x: number) => Math.round(x * 1e6);
  [ROAD_GRAPH_MAGIC, ROAD_GRAPH_VERSION, n, e, w, p, strings.length, sBytes].forEach((v, i) => dv.setUint32(i * 4, v, true));
  [bbox.minLat, bbox.minLon, bbox.maxLat, bbox.maxLon].forEach((v, i) => dv.setInt32(32 + i * 4, n ? e6(v) : 0, true));

  let off = HEADER_BYTES;
  const take = <T>(make: (o: number) => T, bytes: number): T => {
    const t = make(off);
    off += bytes;
    return t;
  };
  const nodeLat = take((o) => new Int32Array(buf, o, n), 4 * n);
  const nodeLon = take((o) => new Int32Array(buf, o, n), 4 * n);
  nodes.forEach(([lon, lat], i) => {
    nodeLat[i] = e6(lat);
    nodeLon[i] = e6(lon);
  });
  const firstEdge = take((o) => new Uint32Array(buf, o, n + 1), 4 * (n + 1));
  const edgeTo = take((o) => new Uint32Array(buf, o, e), 4 * e);
  const edgeLen = take((o) => new Float32Array(buf, o, e), 4 * e);
  const edgeTime = take((o) => new Float32Array(buf, o, e), 4 * e);
  const edgeWay = take((o) => new Uint32Array(buf, o, e), 4 * e);
  let k = 0;
  for (let v = 0; v <= n; v++) {
    while (k < e && edges[k]!.from < v) k++;
    firstEdge[v] = k;
  }
  edges.forEach((ed, i) => {
    edgeTo[i] = ed.to;
    edgeLen[i] = ed.len;
    edgeTime[i] = ed.time;
    edgeWay[i] = ed.way;
  });
  const wayFirst = take((o) => new Uint32Array(buf, o, w + 1), 4 * (w + 1));
  const wName = take((o) => new Uint32Array(buf, o, w), 4 * w);
  const wRef = take((o) => new Uint32Array(buf, o, w), 4 * w);
  const wClass = take((o) => new Uint8Array(buf, o, w), pad(w));
  const wFlags = take((o) => new Uint8Array(buf, o, w), pad(w));
  const pLat = take((o) => new Int32Array(buf, o, p), 4 * p);
  const pLon = take((o) => new Int32Array(buf, o, p), 4 * p);
  let q = 0;
  for (let i = 0; i < w; i++) {
    wayFirst[i] = q;
    wName[i] = wayName[i]!;
    wRef[i] = wayRef[i]!;
    wClass[i] = wayClass[i]!;
    wFlags[i] = wayFlags[i]!;
    for (const [lon, lat] of wayPts[i]!) {
      pLat[q] = e6(lat);
      pLon[q] = e6(lon);
      q++;
    }
  }
  wayFirst[w] = q;
  const sOff = take((o) => new Uint32Array(buf, o, strings.length + 1), 4 * (strings.length + 1));
  const sData = take((o) => new Uint8Array(buf, o, sBytes), pad(sBytes));
  let so = 0;
  strBytes.forEach((b, i) => {
    sOff[i] = so;
    sData.set(b, so);
    so += b.length;
  });
  sOff[strings.length] = so;

  return { bytes: new Uint8Array(buf), stats: { segments: list.length, nodes: n, edges: e, ways: w, points: p, bytes: size } };
}

// ---------------------------------------------------------------- read

/** Minimal UTF-8 decoder (TextDecoder is not available on every phone engine). */
function utf8(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  let i = start;
  while (i < end) {
    const c = bytes[i++]!;
    let cp: number;
    if (c < 0x80) cp = c;
    else if (c < 0xe0) cp = ((c & 0x1f) << 6) | (bytes[i++]! & 0x3f);
    else if (c < 0xf0) cp = ((c & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
    else cp = ((c & 0x07) << 18) | ((bytes[i++]! & 0x3f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
    out += String.fromCodePoint(cp);
  }
  return out;
}

/** Reads a graph file. Throws when the file is not a road graph of a known version. */
export function parseRoadGraph(data: Uint8Array | ArrayBuffer): RoadGraph {
  // Typed array views need the data to start on a 4-byte boundary of its own buffer.
  let bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteOffset % 4) bytes = bytes.slice();
  const buf = bytes.buffer as ArrayBuffer;
  const base = bytes.byteOffset;
  const dv = new DataView(buf, base, bytes.byteLength);
  if (bytes.byteLength < HEADER_BYTES || dv.getUint32(0, true) !== ROAD_GRAPH_MAGIC) throw new Error('not a road graph');
  const version = dv.getUint32(4, true);
  if (version !== ROAD_GRAPH_VERSION) throw new Error(`road graph version ${version} not supported`);
  const [n, e, w, p, s, sBytes] = [8, 12, 16, 20, 24, 28].map((o) => dv.getUint32(o, true)) as [number, number, number, number, number, number];
  const bbox = {
    minLat: dv.getInt32(32, true) / 1e6,
    minLon: dv.getInt32(36, true) / 1e6,
    maxLat: dv.getInt32(40, true) / 1e6,
    maxLon: dv.getInt32(44, true) / 1e6,
  };
  const pad = (x: number) => (x + 3) & ~3;
  let off = base + HEADER_BYTES;
  const take = <T>(make: (o: number) => T, size: number): T => {
    const t = make(off);
    off += size;
    return t;
  };
  const g = {
    nodeCount: n,
    edgeCount: e,
    wayCount: w,
    bbox,
    nodeLat: take((o) => new Int32Array(buf, o, n), 4 * n),
    nodeLon: take((o) => new Int32Array(buf, o, n), 4 * n),
    firstEdge: take((o) => new Uint32Array(buf, o, n + 1), 4 * (n + 1)),
    edgeTo: take((o) => new Uint32Array(buf, o, e), 4 * e),
    edgeLen: take((o) => new Float32Array(buf, o, e), 4 * e),
    edgeTime: take((o) => new Float32Array(buf, o, e), 4 * e),
    edgeWay: take((o) => new Uint32Array(buf, o, e), 4 * e),
    wayFirstPoint: take((o) => new Uint32Array(buf, o, w + 1), 4 * (w + 1)),
    wayName: take((o) => new Uint32Array(buf, o, w), 4 * w),
    wayRef: take((o) => new Uint32Array(buf, o, w), 4 * w),
    wayClass: take((o) => new Uint8Array(buf, o, w), pad(w)),
    wayFlags: take((o) => new Uint8Array(buf, o, w), pad(w)),
    pointLat: take((o) => new Int32Array(buf, o, p), 4 * p),
    pointLon: take((o) => new Int32Array(buf, o, p), 4 * p),
  };
  const sOff = take((o) => new Uint32Array(buf, o, s + 1), 4 * (s + 1));
  const sStart = off;
  if (sStart + sBytes > base + bytes.byteLength) throw new Error('road graph is truncated');
  const all = new Uint8Array(buf);
  const cache = new Map<number, string>();
  return {
    ...g,
    string(i: number) {
      let v = cache.get(i);
      if (v === undefined) {
        v = utf8(all, sStart + sOff[i]!, sStart + sOff[i + 1]!);
        cache.set(i, v);
      }
      return v;
    },
  };
}

/** Whether a point lies inside the graph's area (with a margin in degrees). */
export function graphCovers(g: RoadGraph, p: LatLng, marginDeg = 0.05): boolean {
  return (
    p.latitude >= g.bbox.minLat - marginDeg &&
    p.latitude <= g.bbox.maxLat + marginDeg &&
    p.longitude >= g.bbox.minLon - marginDeg &&
    p.longitude <= g.bbox.maxLon + marginDeg
  );
}
