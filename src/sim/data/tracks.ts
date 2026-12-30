/**
 * TOKYO ATOS-23 — Track Topology, Block Sections & Electronic Interlocking Layouts
 * (src/sim/data/tracks.ts)
 *
 * All coordinates, segment distances, speeds, line station sequences, and depot metadata
 * are derived dynamically from `STATIONS`, `DEPOTS` (`./stations`) and `LINES`, `LINE_LIST`
 * (`./lines`) inside `buildTrackNetwork()` so zero duplicate constants drift out of sync.
 *
 * === Direction Convention ===
 * - `JY` (Yamanote loop):
 *   - `CW` (外回り / outer loop): ascending station index `(i + 1) % N`
 *     (`osaki -> shibuya -> shinjuku -> ikebukuro -> ueno -> tokyo -> shinagawa -> osaki`)
 *   - `CCW` (内回り / inner loop): descending station index `(i - 1 + N) % N`
 * - All other 10 lines (`JK`, `JC`, `JB`, `JO`, `JT`, `JJ`, `JL`, `JA`, `JS`, `JE`):
 *   - `DOWN`: ascending array index order `0 -> 1 -> ... -> n-1`
 *   - `UP`: descending array index order `n-1 -> ... -> 1 -> 0`
 *
 * === Shared Physical Corridors ===
 * Shared tracks are keyed by the physical travel pair `(fromStationId, toStationId)` so
 * trains on contending lines always occupy and lock the exact same `BlockSection` objects
 * regardless of whether the lines' station arrays are ordered in the same or opposite direction:
 * - `JA` & `JS`: `ikebukuro` <-> `shinjuku` <-> `shibuya` <-> `ebisu` <-> `osaki` (`JA_JS:*`)
 * - `JT` & `JJ`: `ueno` <-> `tokyo` <-> `shimbashi` <-> `shinagawa` (`JT_JJ:*`)
 * - `JO` & `JS`: `hebikubo-jn` <-> `nishi-oi` (`JO_JS:*`)
 *
 * === Block ID Conventions ===
 * - Inter-station blocks: `${corridorId}:B${orderIndex}` (e.g. `JY:CW:tokyo->yurakucho:B0`)
 * - Station platform track circuits: `PLAT:${stationId}:${platformId}`
 *
 * Every call to `buildTrackNetwork()` constructs a completely fresh mutable object graph.
 */

import type {
  BlockSection,
  DepotId,
  DepotRuntimeState,
  DirectionId,
  InterlockingRouteDef,
  LineDef,
  LineId,
  LineSegmentMeta,
  PlatformTrack,
  SectionKeyEntry,
  StationDepotLink,
  StationLayout,
  StationLayoutAnnotation,
  StationLayoutTrack,
  StationSignalDef,
  TrackNetwork,
  TurnoutDef,
} from '../types';
import { DEPOTS, STATIONS } from './stations';
import { LINE_LIST, LINES } from './lines';

// ============================================================================
// 1. Constants & Shared Corridor Specifications
// ============================================================================

const VIEWBOX_W = 1100;
const VIEWBOX_H = 440;
const TARGET_BLOCK_LENGTH_M = 350;
const MIN_SEGMENT_BLOCKS = 2;
const MAX_SEGMENT_BLOCKS = 7;
const TRACK_LEFT_OFFSET_PX = 1.8;

const MAJOR_HUB_IDS_SET = new Set<string>([
  'tokyo',
  'shinjuku',
  'shinagawa',
  'ueno',
  'ikebukuro',
  'osaki',
  'akabane',
  'ochanomizu',
  'nakano',
  'kinshicho',
  'higashi-jujo',
  'kamata',
  'oku',
  'shin-kiba',
  'hebikubo-jn',
]);

interface SharedCorridorGroup {
  prefix: string;
  lineIds: LineId[];
  /** Ordered south/outbound station chain defining canonical `DOWN` direction. */
  stations: string[];
}

const SHARED_CORRIDOR_GROUPS: readonly SharedCorridorGroup[] = [
  {
    prefix: 'JA_JS',
    lineIds: ['JA', 'JS'],
    stations: ['ikebukuro', 'shinjuku', 'shibuya', 'ebisu', 'osaki'],
  },
  {
    prefix: 'JT_JJ',
    lineIds: ['JT', 'JJ'],
    stations: ['ueno', 'tokyo', 'shimbashi', 'shinagawa'],
  },
  {
    prefix: 'JO_JS',
    lineIds: ['JO', 'JS'],
    stations: ['hebikubo-jn', 'nishi-oi'],
  },
];

interface CorridorResolution {
  corridorId: string;
  canonicalDirection: DirectionId;
  lineIds: LineId[];
  sharedGroupPrefix: string | null;
}

/** Records each line's traversal direction across every registered corridor. */
interface CorridorBinding {
  corridorId: string;
  fromStationId: string;
  toStationId: string;
  lineDirMap: Map<LineId, DirectionId>;
  blockIds: string[];
}

// ============================================================================
// 2. Geometry & Corridor Resolution Helpers
// ============================================================================

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function addUniqueLine(list: LineId[], value: LineId): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function addUniqueDir(list: DirectionId[], value: DirectionId): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

/**
 * Checks whether `(lineId, fromId, toId)` belongs to one of the three shared physical
 * corridors and returns the canonical corridor key independent of line array ordering.
 */
function resolveCorridor(
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction: DirectionId,
): CorridorResolution {
  for (const group of SHARED_CORRIDOR_GROUPS) {
    if (!group.lineIds.includes(lineId)) continue;
    const fromIdx = group.stations.indexOf(fromStationId);
    const toIdx = group.stations.indexOf(toStationId);
    if (fromIdx === -1 || toIdx === -1 || Math.abs(fromIdx - toIdx) !== 1) continue;
    const canonicalDirection: DirectionId = toIdx > fromIdx ? 'DOWN' : 'UP';
    return {
      corridorId: `${group.prefix}:${canonicalDirection}:${fromStationId}->${toStationId}`,
      canonicalDirection,
      lineIds: [...group.lineIds],
      sharedGroupPrefix: group.prefix,
    };
  }
  return {
    corridorId: `${lineId}:${direction}:${fromStationId}->${toStationId}`,
    canonicalDirection: direction,
    lineIds: [lineId],
    sharedGroupPrefix: null,
  };
}

/**
 * Returns a shared-corridor pair key if `(lineA, lineB)` share physical tracks at `stationId`.
 * Used by auto-generated station layouts so e.g. `shimbashi` renders `JT/JJ` as a single track pair.
 */
function getPhysicalTrackGroupKey(lineId: LineId, stationId: string): string {
  for (const group of SHARED_CORRIDOR_GROUPS) {
    if (group.lineIds.includes(lineId) && group.stations.includes(stationId)) {
      return group.prefix;
    }
  }
  return lineId;
}

/**
 * Finds the segment metadata between two adjacent stations in either orientation.
 */
function findSegmentMeta(
  line: LineDef,
  fromStationId: string,
  toStationId: string,
): LineSegmentMeta | undefined {
  return line.segments.find(
    (seg) =>
      (seg.fromStationId === fromStationId && seg.toStationId === toStationId) ||
      (seg.fromStationId === toStationId && seg.toStationId === fromStationId),
  );
}

/** Fallback Euclidean estimate (meters) used only if a line segment omits metadata. */
function estimateDistanceM(fromStationId: string, toStationId: string): number {
  const a = STATIONS[fromStationId];
  const b = STATIONS[toStationId];
  if (!a || !b) return 1050;
  const pxDist = Math.hypot(b.x - a.x, b.y - a.y);
  return Math.max(600, Math.min(3500, Math.round(pxDist * 20)));
}

function computeBlockCount(distanceM: number): number {
  const raw = Math.round(distanceM / TARGET_BLOCK_LENGTH_M);
  return Math.max(MIN_SEGMENT_BLOCKS, Math.min(MAX_SEGMENT_BLOCKS, raw));
}

/**
 * Computes Japanese left-hand-running (`左側通行`) lateral offset coordinates in SVG space
 * (y-axis pointing downward): left normal of unit vector `(ux, uy)` is `(uy, -ux)`.
 */
function offsetTrackEndpoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  offsetPx: number,
): { sx: number; sy: number; ex: number; ey: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4 || offsetPx === 0) {
    return { sx: x1, sy: y1, ex: x2, ey: y2 };
  }
  const nx = dy / len;
  const ny = -dx / len;
  return {
    sx: x1 + nx * offsetPx,
    sy: y1 + ny * offsetPx,
    ex: x2 + nx * offsetPx,
    ey: y2 + ny * offsetPx,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Determines which `DirectionId` a line uses at `stationId` for a physical travel flow
 * heading toward `toCandidates` (or arriving from `fromCandidates`).
 */
function resolveLineFlowDirection(
  lineId: LineId,
  stationId: string,
  toCandidates: readonly string[],
  fromCandidates: readonly string[],
): DirectionId | null {
  const line = LINES[lineId];
  if (!line) return null;
  const list = line.stations;
  const n = list.length;
  const idx = list.indexOf(stationId);
  if (idx === -1 || n < 2) return null;

  if (line.isLoop) {
    const nextCW = list[(idx + 1) % n];
    const prevCW = list[(idx - 1 + n) % n];
    for (const t of toCandidates) {
      if (t === nextCW) return 'CW';
      if (t === prevCW) return 'CCW';
    }
    for (const f of fromCandidates) {
      if (f === prevCW) return 'CW';
      if (f === nextCW) return 'CCW';
    }
    // Fall back to shorter arc direction along loop
    for (const t of toCandidates) {
      const ti = list.indexOf(t);
      if (ti === -1) continue;
      const cwDist = (ti - idx + n) % n;
      const ccwDist = (idx - ti + n) % n;
      return cwDist <= ccwDist ? 'CW' : 'CCW';
    }
    return 'CW';
  }

  for (const t of toCandidates) {
    const ti = list.indexOf(t);
    if (ti !== -1 && ti !== idx) {
      return ti > idx ? 'DOWN' : 'UP';
    }
  }
  for (const f of fromCandidates) {
    const fi = list.indexOf(f);
    if (fi !== -1 && fi !== idx) {
      return idx > fi ? 'DOWN' : 'UP';
    }
  }
  return null;
}

/**
 * Computes deduplicated `DirectionId[]` for a set of lines sharing a physical flow at `stationId`.
 */
function resolveFlowDirs(
  lineIds: readonly LineId[],
  stationId: string,
  toCandidates: readonly string[],
  fromCandidates: readonly string[],
  fallbackDirs: readonly DirectionId[],
): DirectionId[] {
  const dirs: DirectionId[] = [];
  for (const lid of lineIds) {
    const d = resolveLineFlowDirection(lid, stationId, toCandidates, fromCandidates);
    if (d) addUniqueDir(dirs, d);
  }
  if (dirs.length === 0) {
    for (const fd of fallbackDirs) addUniqueDir(dirs, fd);
  }
  return dirs;
}

interface CorridorRouteEntry {
  blockId: string;
  corridorId: string;
  lineIds: LineId[];
  direction: DirectionId;
  primaryLineId: LineId;
  fromStationId: string;
  toStationId: string;
  lineDirPairs: Array<{ lineId: LineId; direction: DirectionId }>;
}

/** Returns structured adjacent corridor entries for a platform respecting exact `(lineId, direction)` pairs. */
function getAdjacentCorridorEntriesForStation(
  stationId: string,
  bindings: readonly CorridorBinding[],
  lineIds: readonly LineId[],
  directions: readonly DirectionId[],
  kind: 'INCOMING' | 'OUTGOING',
  exactAllowedPairs?: ReadonlyArray<{ lineId: LineId; direction: DirectionId }>,
): CorridorRouteEntry[] {
  const allowedSet = exactAllowedPairs && exactAllowedPairs.length > 0
    ? new Set(exactAllowedPairs.map((p) => `${p.lineId}:${p.direction}`))
    : null;
  const primaryLine = lineIds[0];
  const primaryDir = directions[0];
  const seenBlocks = new Set<string>();
  const result: CorridorRouteEntry[] = [];

  for (const binding of bindings) {
    if (kind === 'INCOMING' && binding.toStationId !== stationId) continue;
    if (kind === 'OUTGOING' && binding.fromStationId !== stationId) continue;
    if (binding.blockIds.length === 0) continue;

    const matchedPairs: Array<{ lineId: LineId; direction: DirectionId }> = [];
    for (const lid of lineIds) {
      const dir = binding.lineDirMap.get(lid);
      if (!dir) continue;
      if (allowedSet) {
        if (allowedSet.has(`${lid}:${dir}`)) {
          matchedPairs.push({ lineId: lid, direction: dir });
        }
      } else if (directions.includes(dir)) {
        matchedPairs.push({ lineId: lid, direction: dir });
      }
    }
    if (matchedPairs.length === 0) continue;

    const blkId =
      kind === 'INCOMING'
        ? binding.blockIds[binding.blockIds.length - 1]
        : binding.blockIds[0];
    if (seenBlocks.has(blkId)) continue;
    seenBlocks.add(blkId);

    const matchedLines = Array.from(new Set(matchedPairs.map((p) => p.lineId)));
    const repPair =
      matchedPairs.find((p) => p.lineId === primaryLine && p.direction === primaryDir) ??
      matchedPairs.find((p) => p.lineId === primaryLine) ??
      matchedPairs.find((p) => p.direction === primaryDir) ??
      matchedPairs[0];

    result.push({
      blockId: blkId,
      corridorId: binding.corridorId,
      lineIds: matchedLines,
      direction: repPair.direction,
      primaryLineId: repPair.lineId,
      fromStationId: binding.fromStationId,
      toStationId: binding.toStationId,
      lineDirPairs: matchedPairs,
    });
  }

  result.sort((a, b) => {
    const score = (e: CorridorRouteEntry): number => {
      let s = 0;
      if (e.lineDirPairs.some((p) => p.lineId === primaryLine && p.direction === primaryDir)) s += 100;
      else if (e.lineDirPairs.some((p) => p.lineId === primaryLine)) s += 50;
      if (e.direction === primaryDir) s += 25;
      if (e.lineIds[0] === primaryLine) s += 10;
      return s;
    };
    return score(b) - score(a);
  });

  return result;
}

/** Returns neighbor station IDs for a line at a given station. */
function getAdjacentCorridorBlocksForStation(
  stationId: string,
  bindings: readonly CorridorBinding[],
  lineIds: readonly LineId[],
  directions: readonly DirectionId[],
  kind: 'INCOMING' | 'OUTGOING',
  exactAllowedPairs?: ReadonlyArray<{ lineId: LineId; direction: DirectionId }>,
): string[] {
  return getAdjacentCorridorEntriesForStation(
    stationId,
    bindings,
    lineIds,
    directions,
    kind,
    exactAllowedPairs,
  ).map((e) => e.blockId);
}

/** Finds boundary block ID for a specific `(fromStationId, toStationId)` directed edge. */
function findBoundaryBlock(
  bindingsByPair: Map<string, CorridorBinding[]>,
  fromStationId: string,
  toStationId: string,
  lineId: LineId | null,
  pick: 'FIRST' | 'LAST',
): string | null {
  const list = bindingsByPair.get(`${fromStationId}->${toStationId}`);
  if (!list || list.length === 0) return null;
  const binding =
    (lineId ? list.find((b) => b.lineDirMap.has(lineId)) : undefined) ?? list[0];
  if (!binding || binding.blockIds.length === 0) return null;
  return pick === 'FIRST'
    ? binding.blockIds[0]
    : binding.blockIds[binding.blockIds.length - 1];
}

/** Computes platform length (m) based on rolling stock serving the platform lines. */
function computePlatformLengthM(lineIds: readonly LineId[]): number {
  if (
    lineIds.includes('JT') ||
    lineIds.includes('JO') ||
    lineIds.includes('JS') ||
    lineIds.includes('JJ')
  ) {
    return 310; // 15-car capable
  }
  if (lineIds.includes('JY')) {
    return 240; // 11-car Yamanote
  }
  if (lineIds.includes('JC')) {
    return 250; // 12-car Chuo / E353 Limited Express (240m)
  }
  return 220; // 10-car standard
}

/** Returns standard line color hint for SVG annotations. */
function getLineColor(lineId: LineId): string {
  return LINES[lineId]?.color ?? '#9aa4b2';
}

/** Returns the depots attached to a station (including explicit Tamachi/Shinagawa cross-link). */
function getStationDepotIds(stationId: string): DepotId[] {
  const result: DepotId[] = [];
  const depotEntries = Object.values(DEPOTS);
  for (const depot of depotEntries) {
    if (depot.stationId === stationId && !result.includes(depot.id)) {
      result.push(depot.id);
    }
  }
  if (
    (stationId === 'shinagawa' || stationId === 'tamachi') &&
    DEPOTS['depot-tamachi'] &&
    !result.includes('depot-tamachi')
  ) {
    result.push('depot-tamachi');
  }
  return result;
}

// ============================================================================
// 3. Public Helper: getSegmentBlocks
// ============================================================================

/**
 * Returns the ordered inter-station `BlockSection` chain along a corridor segment
 * between two adjacent stations. Automatically resolves shared physical corridors
 * (`JA`/`JS`, `JT`/`JJ`, `JO`/`JS`) so callers receive the exact contended track blocks.
 */
export function getSegmentBlocks(
  network: TrackNetwork,
  lineId: LineId,
  fromStationId: string,
  toStationId: string,
  direction: DirectionId,
): BlockSection[] {
  const resolved = resolveCorridor(lineId, fromStationId, toStationId, direction);
  const exactIds = network.corridorBlocks[resolved.corridorId];
  if (exactIds) {
    return exactIds
      .map((id) => network.blocks[id])
      .filter((b): b is BlockSection => b !== undefined);
  }

  const directKey = `${lineId}:${direction}:${fromStationId}->${toStationId}`;
  const directIds = network.corridorBlocks[directKey];
  if (directIds) {
    return directIds
      .map((id) => network.blocks[id])
      .filter((b): b is BlockSection => b !== undefined);
  }

  // Fallback scan by endpoint pair and line membership (preferring matching direction).
  const suffix = `:${fromStationId}->${toStationId}`;
  let fallback: BlockSection[] = [];
  for (const [corridorId, blockIds] of Object.entries(network.corridorBlocks)) {
    if (!corridorId.endsWith(suffix) || blockIds.length === 0) continue;
    const first = network.blocks[blockIds[0]];
    if (!first || !first.lineIds.includes(lineId)) continue;
    const resolvedBlocks = blockIds
      .map((id) => network.blocks[id])
      .filter((b): b is BlockSection => b !== undefined);
    if (first.direction === direction) {
      return resolvedBlocks;
    }
    if (fallback.length === 0) {
      fallback = resolvedBlocks;
    }
  }
  return fallback;
}

// ============================================================================
// 4. Station Layout Builder & Interlocking Consistency Finalizer
// ============================================================================

interface PlatformSpec {
  id: string;
  label: string;
  lineIds: LineId[];
  directions: DirectionId[];
  y: number;
  x?: number;
  width?: number;
  lengthM?: number;
  isTurnback?: boolean;
  isThroughTrack?: boolean;
  isUnderground?: boolean;
  isGroundTerminal?: boolean;
  isDepotLink?: boolean;
  stubSide?: 'LEFT' | 'RIGHT';
  baseSpeedLimitKmh?: number;
  drawTrackLine?: boolean;
  leftExtendX?: number;
  rightExtendX?: number;
  svgLineId?: LineId;
  /** Optional exact `(lineId, direction)` filter for physical block-graph edges when shared platforms carry lines with opposite array orders. */
  allowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
  /** Optional exact `(lineId, direction)` filter for arriving edges and HOME routes. */
  entryAllowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
  /** Optional exact `(lineId, direction)` filter for departing edges and STARTER routes (overrides turnback reverse expansion). */
  exitAllowedLineDirs?: Array<{ lineId: LineId; direction: DirectionId }>;
}

interface LayoutContext {
  blocks: Record<string, BlockSection>;
  stationBindings: CorridorBinding[];
  bindingsByPair: Map<string, CorridorBinding[]>;
  platformAllowedLineDirs: Map<string, Set<string>>;
  platformEntryAllowedLineDirs: Map<string, Set<string>>;
  platformExitAllowedLineDirs: Map<string, Set<string>>;
}

class StationLayoutBuilder {
  readonly stationId: string;
  readonly nameJa: string;
  readonly isMajorHub: boolean;
  readonly tracks: StationLayoutTrack[] = [];
  readonly platforms: PlatformTrack[] = [];
  readonly turnouts: TurnoutDef[] = [];
  readonly signals: StationSignalDef[] = [];
  readonly routes: InterlockingRouteDef[] = [];
  readonly depotLinks: StationDepotLink[] = [];
  readonly annotations: StationLayoutAnnotation[] = [];

  private readonly ctx: LayoutContext;
  private readonly explicitConflicts: Array<[string, string]> = [];
  private readonly addedDepotIds = new Set<DepotId>();
  private trackSeq = 0;

  constructor(stationId: string, isMajorHub: boolean, ctx: LayoutContext) {
    const st = STATIONS[stationId];
    this.stationId = stationId;
    this.nameJa = st?.nameJa ?? stationId;
    this.isMajorHub = isMajorHub;
    this.ctx = ctx;
  }

  addPlatform(spec: PlatformSpec): PlatformTrack {
    const st = STATIONS[this.stationId];
    const x = spec.x ?? 290;
    const width = spec.width ?? 520;
    const blockId = `PLAT:${this.stationId}:${spec.id}`;
    const lineIds = [...spec.lineIds];
    const directions = [...spec.directions];
    const lengthM = spec.lengthM ?? computePlatformLengthM(lineIds);
    const baseSpeedLimitKmh =
      spec.baseSpeedLimitKmh ??
      (spec.isThroughTrack ? 85 : spec.isDepotLink ? 35 : spec.isTurnback ? 45 : 65);

    const block: BlockSection = {
      id: blockId,
      corridorId: `STATION:${this.stationId}`,
      lineIds,
      fromStationId: this.stationId,
      toStationId: this.stationId,
      direction: directions[0] ?? 'DOWN',
      orderIndex: this.platforms.length,
      lengthM,
      baseSpeedLimitKmh,
      tsrSpeedKmh: null,
      suspended: false,
      signalFailed: false,
      occupiedByTrainIds: [],
      aspect: 'G',
      atcLimitKmh: baseSpeedLimitKmh,
      nextBlockIds: [],
      prevBlockIds: [],
      startProgress: 0,
      endProgress: 1,
      startX: st?.x ?? 0,
      startY: st?.y ?? 0,
      endX: st?.x ?? 0,
      endY: st?.y ?? 0,
      isWindProne: false,
    };
    this.ctx.blocks[blockId] = block;
    if (spec.allowedLineDirs && spec.allowedLineDirs.length > 0) {
      this.ctx.platformAllowedLineDirs.set(
        blockId,
        new Set(spec.allowedLineDirs.map((ld) => `${ld.lineId}:${ld.direction}`)),
      );
    }
    if (spec.entryAllowedLineDirs && spec.entryAllowedLineDirs.length > 0) {
      this.ctx.platformEntryAllowedLineDirs.set(
        blockId,
        new Set(spec.entryAllowedLineDirs.map((ld) => `${ld.lineId}:${ld.direction}`)),
      );
    }
    if (spec.exitAllowedLineDirs && spec.exitAllowedLineDirs.length > 0) {
      this.ctx.platformExitAllowedLineDirs.set(
        blockId,
        new Set(spec.exitAllowedLineDirs.map((ld) => `${ld.lineId}:${ld.direction}`)),
      );
    }

    const platform: PlatformTrack = {
      id: spec.id,
      label: spec.label,
      lineIds,
      directions,
      lengthM,
      x,
      y: spec.y,
      width,
      isTurnback: Boolean(spec.isTurnback),
      isThroughTrack: Boolean(spec.isThroughTrack),
      isUnderground: spec.isUnderground,
      isGroundTerminal: spec.isGroundTerminal,
      isDepotLink: spec.isDepotLink,
      occupiedByTrainId: null,
      lockedRouteId: null,
      held: false,
      faulted: false,
      blockId,
      allowedLineDirs: spec.allowedLineDirs ? spec.allowedLineDirs.map((ld) => ({ ...ld })) : undefined,
      entryAllowedLineDirs: spec.entryAllowedLineDirs ? spec.entryAllowedLineDirs.map((ld) => ({ ...ld })) : undefined,
      exitAllowedLineDirs: spec.exitAllowedLineDirs ? spec.exitAllowedLineDirs.map((ld) => ({ ...ld })) : undefined,
    };
    this.platforms.push(platform);

    if (spec.drawTrackLine !== false) {
      const lx = spec.leftExtendX ?? (spec.stubSide === 'LEFT' ? x - 18 : 50);
      const rx = spec.rightExtendX ?? (spec.stubSide === 'RIGHT' ? x + width + 18 : 1050);
      this.addTrackPath(`TRK_${spec.id}`, `M ${lx} ${spec.y} L ${rx} ${spec.y}`, {
        blockId,
        lineId: spec.svgLineId ?? lineIds[0],
        isUnderground: spec.isUnderground,
        isGround: spec.isGroundTerminal,
        label: spec.label,
      });

      // Buffer stop glyph for stub-end terminal tracks
      if (spec.stubSide === 'LEFT') {
        this.addTrackPath(
          `BUF_${spec.id}`,
          `M ${lx} ${spec.y - 7} L ${lx} ${spec.y + 7}`,
          {
            lineId: spec.svgLineId ?? lineIds[0],
            isUnderground: spec.isUnderground,
            isGround: spec.isGroundTerminal,
          },
        );
      } else if (spec.stubSide === 'RIGHT') {
        this.addTrackPath(
          `BUF_${spec.id}`,
          `M ${rx} ${spec.y - 7} L ${rx} ${spec.y + 7}`,
          {
            lineId: spec.svgLineId ?? lineIds[0],
            isUnderground: spec.isUnderground,
            isGround: spec.isGroundTerminal,
          },
        );
      }
    }

    return platform;
  }

  addTrackPath(
    id: string,
    d: string,
    opts?: {
      blockId?: string;
      lineId?: LineId;
      isUnderground?: boolean;
      isGround?: boolean;
      label?: string;
    },
  ): void {
    this.trackSeq += 1;
    this.tracks.push({
      id: id || `TRK_${this.trackSeq}`,
      d,
      blockId: opts?.blockId,
      lineId: opts?.lineId,
      isUnderground: opts?.isUnderground,
      isGround: opts?.isGround,
      label: opts?.label,
    });
  }

  addTurnout(spec: {
    id: string;
    label: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    branchX: number;
    branchY: number;
    linkedBlockId?: string;
    lineId?: LineId;
    isUnderground?: boolean;
    drawBranch?: boolean;
  }): void {
    this.turnouts.push({
      id: spec.id,
      label: spec.label,
      x1: spec.x1,
      y1: spec.y1,
      x2: spec.x2,
      y2: spec.y2,
      branchX: spec.branchX,
      branchY: spec.branchY,
      position: 'NORMAL',
      locked: false,
      lockedByRouteId: null,
      linkedBlockId: spec.linkedBlockId,
    });
    if (spec.drawBranch !== false) {
      this.addTrackPath(
        `SW_${spec.id}`,
        `M ${spec.x1} ${spec.y1} L ${spec.branchX} ${spec.branchY}`,
        {
          blockId: spec.linkedBlockId,
          lineId: spec.lineId,
          isUnderground: spec.isUnderground,
        },
      );
    }
  }

  /**
   * Adds a single-track crossover or double-scissor pair linking `yA` and `yB`
   * between `xLeft` and `xRight`. Returns created turnout IDs.
   */
  addCrossover(
    prefix: string,
    yA: number,
    yB: number,
    xLeft: number,
    xRight: number,
    lineId: LineId,
    opts?: {
      doubleScissor?: boolean;
      linkedBlockId?: string;
      isUnderground?: boolean;
    },
  ): string[] {
    const ids: string[] = [];
    const t1 = `${prefix}_A`;
    this.addTurnout({
      id: t1,
      label: t1,
      x1: xLeft,
      y1: yA,
      x2: xRight,
      y2: yA,
      branchX: xRight,
      branchY: yB,
      linkedBlockId: opts?.linkedBlockId,
      lineId,
      isUnderground: opts?.isUnderground,
    });
    ids.push(t1);

    if (opts?.doubleScissor) {
      const t2 = `${prefix}_B`;
      this.addTurnout({
        id: t2,
        label: t2,
        x1: xLeft,
        y1: yB,
        x2: xRight,
        y2: yB,
        branchX: xRight,
        branchY: yA,
        linkedBlockId: opts?.linkedBlockId,
        lineId,
        isUnderground: opts?.isUnderground,
      });
      ids.push(t2);
    }
    return ids;
  }

  addSignal(spec: {
    id: string;
    label: string;
    kind: 'HOME' | 'STARTER' | 'SHUNT';
    lineId: LineId;
    direction: DirectionId;
    x: number;
    y: number;
    linkedPlatformId?: string;
  }): void {
    this.signals.push({
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      lineId: spec.lineId,
      direction: spec.direction,
      x: spec.x,
      y: spec.y,
      aspect: 'G',
      heldByDispatcher: false,
      linkedPlatformId: spec.linkedPlatformId,
      routeIds: [],
    });
  }

  addRoute(spec: {
    id: string;
    label: string;
    fromId: string;
    toId: string;
    signalId: string;
    lineIds: LineId[];
    direction: DirectionId;
    blockIds: string[];
    turnoutSettings?: Array<{ turnoutId: string; position: 'NORMAL' | 'REVERSE' }>;
    conflictingRouteIds?: string[];
    isDiamondCrossing?: boolean;
    crossingGroup?: 'JO' | 'JS';
  }): void {
    this.routes.push({
      id: spec.id,
      label: spec.label,
      fromId: spec.fromId,
      toId: spec.toId,
      signalId: spec.signalId,
      lineIds: [...spec.lineIds],
      direction: spec.direction,
      blockIds: spec.blockIds.filter((id) => Boolean(this.ctx.blocks[id])),
      turnoutSettings: spec.turnoutSettings ? spec.turnoutSettings.map((ts) => ({ ...ts })) : [],
      conflictingRouteIds: spec.conflictingRouteIds ? [...spec.conflictingRouteIds] : [],
      locked: false,
      lockedByTrainId: null,
      isDiamondCrossing: spec.isDiamondCrossing,
      crossingGroup: spec.crossingGroup,
    });
  }

  addExplicitConflict(routeIdA: string, routeIdB: string): void {
    this.explicitConflicts.push([routeIdA, routeIdB]);
  }

  addDepotLink(depotId: DepotId, x: number, y: number, connectFrom?: { x: number; y: number; lineId?: LineId }): void {
    const def = DEPOTS[depotId];
    if (!def || this.addedDepotIds.has(depotId)) return;
    this.addedDepotIds.add(depotId);
    this.depotLinks.push({
      depotId,
      label: def.nameJa,
      x,
      y,
      supportedLines: [...def.supportedLines],
    });
    if (connectFrom) {
      this.addTrackPath(
        `DEP_${depotId}`,
        `M ${connectFrom.x} ${connectFrom.y} L ${x} ${y}`,
        { lineId: connectFrom.lineId ?? def.supportedLines[0], label: def.nameJa },
      );
    }
  }

  addNote(x: number, y: number, text: string, color?: string): void {
    this.annotations.push({ x, y, text, color });
  }

  /**
   * Adds standard HOME + STARTER signals and matching per-corridor entry/exit routes
   * for a platform track, respecting exact `allowedLineDirs`, `entryAllowedLineDirs`,
   * `exitAllowedLineDirs`, `stubSide` buffer stops, and `isTurnback` reverse departures.
   */
  addStandardPlatformInterlocking(
    platform: PlatformTrack,
    opts?: {
      flowLeftToRight?: boolean;
      stubSide?: 'LEFT' | 'RIGHT';
      includeTurnoutSettings?: Array<{ turnoutId: string; position: 'NORMAL' | 'REVERSE' }>;
      labelPrefix?: string;
    },
  ): void {
    const primaryLine = platform.lineIds[0];
    const primaryDir = platform.directions[0] ?? 'DOWN';
    const leftToRight = opts?.flowLeftToRight ?? true;
    const prefix = opts?.labelPrefix ?? platform.id;
    const turnoutSettings = opts?.includeTurnoutSettings ?? [];
    const sigY = Math.max(16, platform.y - 10);

    const entryFilter = platform.entryAllowedLineDirs ?? platform.allowedLineDirs;
    const exitBaseFilter = platform.exitAllowedLineDirs ?? platform.allowedLineDirs;

    const incomingEntries = getAdjacentCorridorEntriesForStation(
      this.stationId,
      this.ctx.stationBindings,
      platform.lineIds,
      platform.directions,
      'INCOMING',
      entryFilter,
    );

    // For outgoing routes:
    // - Explicit exitAllowedLineDirs (e.g. stub-end terminals ueno:GND, ryogoku:JB_3) are strictly enforced.
    // - Otherwise, if platform.isTurnback is true, include BOTH directions for each line served so turnbacks
    //   never deadlock on a forward suspended corridor.
    let exitDirs: DirectionId[] = [...platform.directions];
    let exitFilter = exitBaseFilter;
    if (!platform.exitAllowedLineDirs && platform.isTurnback) {
      const expandedDirs = new Set<DirectionId>(platform.directions);
      for (const lid of platform.lineIds) {
        const line = LINES[lid];
        if (line) {
          expandedDirs.add(line.directions[0]);
          expandedDirs.add(line.directions[1]);
        }
      }
      exitDirs = Array.from(expandedDirs);
      exitFilter = undefined;
    }

    const outgoingEntries = getAdjacentCorridorEntriesForStation(
      this.stationId,
      this.ctx.stationBindings,
      platform.lineIds,
      exitDirs,
      'OUTGOING',
      exitFilter,
    );

    const homeX = leftToRight
      ? Math.max(85, platform.x - 95)
      : Math.min(1015, platform.x + platform.width + 95);
    const starterX = leftToRight
      ? Math.min(1015, platform.x + platform.width + 45)
      : Math.max(85, platform.x - 45);

    const homeSigId = `SIG_H_${platform.id}`;
    const starterSigId = `SIG_S_${platform.id}`;

    const usedRouteIds = new Set(this.routes.map((r) => r.id));
    const uniqueRouteId = (baseId: string): string => {
      if (!usedRouteIds.has(baseId)) {
        usedRouteIds.add(baseId);
        return baseId;
      }
      let n = 2;
      while (usedRouteIds.has(`${baseId}_${n}`)) n += 1;
      const picked = `${baseId}_${n}`;
      usedRouteIds.add(picked);
      return picked;
    };

    // Entry HOME signal (skip only on the closed side of a stub terminal)
    if (opts?.stubSide !== (leftToRight ? 'LEFT' : 'RIGHT')) {
      const firstIn = incomingEntries[0];
      const homeDir = firstIn?.direction ?? primaryDir;
      this.addSignal({
        id: homeSigId,
        label: `場内 ${prefix}`,
        kind: 'HOME',
        lineId: primaryLine,
        direction: homeDir,
        x: homeX,
        y: sigY,
        linkedPlatformId: platform.id,
      });

      if (incomingEntries.length === 0) {
        this.addRoute({
          id: uniqueRouteId(`R_IN_${platform.id}`),
          label: `${prefix} 進入`,
          fromId: `${this.stationId}:APPROACH_${platform.id}`,
          toId: platform.id,
          signalId: homeSigId,
          lineIds: platform.lineIds,
          direction: primaryDir,
          blockIds: [platform.blockId],
          turnoutSettings,
        });
      } else {
        incomingEntries.forEach((entry, idx) => {
          const id =
            idx === 0
              ? uniqueRouteId(`R_IN_${platform.id}`)
              : uniqueRouteId(`R_IN_${platform.id}_${entry.primaryLineId}_${entry.direction}`);
          const fromSt = STATIONS[entry.fromStationId]?.nameJa;
          const label =
            idx === 0
              ? `${prefix} 進入`
              : `${prefix} 進入(${fromSt ? `${fromSt}発` : entry.primaryLineId})`;
          this.addRoute({
            id,
            label,
            fromId: `${this.stationId}:APPROACH_${platform.id}`,
            toId: platform.id,
            signalId: homeSigId,
            lineIds: entry.lineIds,
            direction: entry.direction,
            blockIds: [platform.blockId, entry.blockId],
            turnoutSettings,
          });
        });
      }
    }

    // Departure STARTER signal (on closed stub side, reverse departure opens toward the non-buffer side)
    const isStubClosedExit = opts?.stubSide === (leftToRight ? 'RIGHT' : 'LEFT');
    if (!isStubClosedExit || platform.isTurnback || platform.isGroundTerminal) {
      const firstOut = outgoingEntries[0];
      const starterDir = isStubClosedExit
        ? (firstOut?.direction ?? platform.exitAllowedLineDirs?.[0]?.direction ?? platform.directions[1] ?? primaryDir)
        : (firstOut?.direction ?? primaryDir);
      const sx = isStubClosedExit
        ? (opts?.stubSide === 'RIGHT'
            ? Math.max(85, platform.x - 45)
            : Math.min(1015, platform.x + platform.width + 45))
        : starterX;
      const sy = isStubClosedExit ? Math.min(VIEWBOX_H - 16, platform.y + 8) : sigY;

      this.addSignal({
        id: starterSigId,
        label: `出発 ${prefix}`,
        kind: 'STARTER',
        lineId: primaryLine,
        direction: starterDir,
        x: sx,
        y: sy,
        linkedPlatformId: platform.id,
      });

      if (outgoingEntries.length === 0) {
        this.addRoute({
          id: uniqueRouteId(`R_OUT_${platform.id}`),
          label: isStubClosedExit ? `${prefix} 折返出発` : `${prefix} 出発`,
          fromId: platform.id,
          toId: `${this.stationId}:EXIT_${platform.id}`,
          signalId: starterSigId,
          lineIds: platform.lineIds,
          direction: starterDir,
          blockIds: [platform.blockId],
          turnoutSettings,
        });
      } else {
        outgoingEntries.forEach((entry, idx) => {
          const id =
            idx === 0
              ? uniqueRouteId(`R_OUT_${platform.id}`)
              : uniqueRouteId(`R_OUT_${platform.id}_${entry.primaryLineId}_${entry.direction}`);
          const toSt = STATIONS[entry.toStationId]?.nameJa;
          const label =
            idx === 0
              ? (isStubClosedExit ? `${prefix} 折返出発` : `${prefix} 出発`)
              : `${prefix} 出発(${toSt ? `${toSt}方面` : entry.primaryLineId})`;
          this.addRoute({
            id,
            label,
            fromId: platform.id,
            toId: `${this.stationId}:EXIT_${platform.id}`,
            signalId: starterSigId,
            lineIds: entry.lineIds,
            direction: entry.direction,
            blockIds: [platform.blockId, entry.blockId],
            turnoutSettings,
          });
        });
      }
    }
  }

  /**
   * Finalizes interlocking invariants:
   * - Validates all route turnout references and block IDs
   * - Computes automatic block-sharing & opposing-turnout conflicts
   * - Applies explicit diamond/crossover conflicts
   * - Enforces exact symmetry on `conflictingRouteIds` (no self-references)
   * - Syncs `signal.routeIds` strictly from existing routes
   * - Ensures every depot attached to this station appears in `depotLinks`
   */
  finalize(): StationLayout {
    // Guarantee every depot bound to this station is linked visually
    const attachedDepots = getStationDepotIds(this.stationId);
    attachedDepots.forEach((depotId, idx) => {
      if (!this.addedDepotIds.has(depotId)) {
        const y = Math.min(VIEWBOX_H - 36, 360 + idx * 34);
        this.addDepotLink(depotId, 960, y);
      }
    });

    const turnoutIds = new Set(this.turnouts.map((t) => t.id));
    const signalIds = new Set(this.signals.map((s) => s.id));
    const routeMap = new Map<string, InterlockingRouteDef>();

    for (const r of this.routes) {
      r.turnoutSettings = r.turnoutSettings.filter((ts) => turnoutIds.has(ts.turnoutId));
      r.blockIds = Array.from(new Set(r.blockIds.filter((bid) => Boolean(this.ctx.blocks[bid]))));
      if (!signalIds.has(r.signalId) && this.signals.length > 0) {
        r.signalId = this.signals[0].id;
      }
      routeMap.set(r.id, r);
    }

    const addConflictPair = (idA: string, idB: string): void => {
      if (idA === idB) return;
      const a = routeMap.get(idA);
      const b = routeMap.get(idB);
      if (!a || !b) return;
      addUnique(a.conflictingRouteIds, idB);
      addUnique(b.conflictingRouteIds, idA);
    };

    // Apply explicit conflicts (e.g., Hebikubo diamond crossing, Ochanomizu crossovers)
    for (const [idA, idB] of this.explicitConflicts) {
      addConflictPair(idA, idB);
    }

    // Detect shared-block & opposing-turnout conflicts automatically
    for (let i = 0; i < this.routes.length; i += 1) {
      const a = this.routes[i];
      for (let j = i + 1; j < this.routes.length; j += 1) {
        const b = this.routes[j];
        // Shared block conflict (excluding identical approach/exit same-direction pair when both are IN+OUT on same platform? Wait: real interlocking locks the track circuit exclusively per route!)
        const sharesBlock = a.blockIds.some((bid) => b.blockIds.includes(bid));
        const opposingTurnout = a.turnoutSettings.some((ta) =>
          b.turnoutSettings.some((tb) => tb.turnoutId === ta.turnoutId && tb.position !== ta.position),
        );
        if (sharesBlock || opposingTurnout) {
          addConflictPair(a.id, b.id);
        }
      }
    }

    // Enforce symmetry & strip invalid/self references on pre-seeded conflictingRouteIds
    for (const r of this.routes) {
      const cleaned: string[] = [];
      for (const cid of r.conflictingRouteIds) {
        if (cid !== r.id && routeMap.has(cid)) {
          addUnique(cleaned, cid);
          const peer = routeMap.get(cid)!;
          addUnique(peer.conflictingRouteIds, r.id);
        }
      }
      r.conflictingRouteIds = cleaned;
    }

    // Sync signals strictly with routes belonging to each signal
    for (const sig of this.signals) {
      sig.routeIds = this.routes.filter((r) => r.signalId === sig.id).map((r) => r.id);
    }

    return {
      stationId: this.stationId,
      nameJa: this.nameJa,
      isMajorHub: this.isMajorHub,
      viewBoxWidth: VIEWBOX_W,
      viewBoxHeight: VIEWBOX_H,
      tracks: this.tracks,
      platforms: this.platforms,
      turnouts: this.turnouts,
      signals: this.signals,
      routes: this.routes,
      depotLinks: this.depotLinks,
      annotations: this.annotations,
    };
  }
}

// ============================================================================
// 5. Detailed Layouts for All 15 Major Interlocking Hubs
// ============================================================================

function buildTokyoLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('tokyo', true, ctx);
  const jcStubDirs: DirectionId[] = ['UP', 'DOWN'];
  const jyCwDirs = resolveFlowDirs(['JY'], 'tokyo', ['yurakucho'], ['kanda'], ['CW']);
  const jyCcwDirs = resolveFlowDirs(['JY'], 'tokyo', ['kanda'], ['yurakucho'], ['CCW']);
  const jkSouthDirs = resolveFlowDirs(['JK'], 'tokyo', ['yurakucho'], ['kanda'], ['DOWN']);
  const jkNorthDirs = resolveFlowDirs(['JK'], 'tokyo', ['kanda'], ['yurakucho'], ['UP']);
  const jtJjSouthDirs = resolveFlowDirs(['JT', 'JJ'], 'tokyo', ['shimbashi'], ['ueno'], ['DOWN', 'UP']);
  const jtJjNorthDirs = resolveFlowDirs(['JT', 'JJ'], 'tokyo', ['ueno'], ['shimbashi'], ['UP', 'DOWN']);
  const joSouthDirs = resolveFlowDirs(['JO'], 'tokyo', ['shinagawa'], ['shin-nihombashi'], ['DOWN']);
  const joNorthDirs = resolveFlowDirs(['JO'], 'tokyo', ['shin-nihombashi'], ['shinagawa'], ['UP']);
  const jeStubDirs: DirectionId[] = ['UP', 'DOWN'];

  // JC 1-2 (High-level stub end with double scissor crossover)
  b.addNote(290, 20, '中央快速 高架 1-2番線 (頭端式・両渡り線)', getLineColor('JC'));
  const jc1 = b.addPlatform({
    id: 'JC_1', label: '1番線 (中央快速)', lineIds: ['JC'], directions: jcStubDirs,
    y: 36, x: 320, width: 470, stubSide: 'RIGHT', isTurnback: true, isThroughTrack: false,
  });
  const jc2 = b.addPlatform({
    id: 'JC_2', label: '2番線 (中央快速)', lineIds: ['JC'], directions: jcStubDirs,
    y: 54, x: 320, width: 470, stubSide: 'RIGHT', isTurnback: true, isThroughTrack: false,
  });
  const jcSw = b.addCrossover('T_JC', 36, 54, 210, 275, 'JC', { doubleScissor: true });
  b.addStandardPlatformInterlocking(jc1, { flowLeftToRight: true, stubSide: 'RIGHT', includeTurnoutSettings: [{ turnoutId: jcSw[0], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(jc2, { flowLeftToRight: true, stubSide: 'RIGHT', includeTurnoutSettings: [{ turnoutId: jcSw[1], position: 'NORMAL' }] });

  // JY / JK 3-6 (Directional quad track)
  b.addNote(290, 69, '京浜東北・山手 3-6番線 (方向別複々線)', getLineColor('JK'));
  const jk3 = b.addPlatform({ id: 'JK_3', label: '3番線 (京浜東北 北行)', lineIds: ['JK'], directions: jkNorthDirs, y: 84, isTurnback: false, isThroughTrack: true });
  const jy4 = b.addPlatform({ id: 'JY_4', label: '4番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcwDirs, y: 102, isTurnback: false, isThroughTrack: true });
  const jy5 = b.addPlatform({ id: 'JY_5', label: '5番線 (山手 外回り)', lineIds: ['JY'], directions: jyCwDirs, y: 120, isTurnback: false, isThroughTrack: true });
  const jk6 = b.addPlatform({ id: 'JK_6', label: '6番線 (京浜東北 南行)', lineIds: ['JK'], directions: jkSouthDirs, y: 138, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JYJK_N', 84, 102, 165, 225, 'JK');
  b.addCrossover('T_JYJK_S', 120, 138, 860, 920, 'JK');
  b.addStandardPlatformInterlocking(jk3, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy4, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy5, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jk6, { flowLeftToRight: true });

  // JT / JJ 7-10 (Ueno-Tokyo Line shared tracks)
  b.addNote(290, 153, '上野東京ライン (東海道・常磐快速) 7-10番線', getLineColor('JT'));
  const jt7 = b.addPlatform({ id: 'JT_7', label: '7番線 (上野東京 北行)', lineIds: ['JT', 'JJ'], directions: jtJjNorthDirs, y: 168, isTurnback: true, isThroughTrack: true });
  const jt8 = b.addPlatform({ id: 'JT_8', label: '8番線 (上野東京 北行/折返)', lineIds: ['JT', 'JJ'], directions: Array.from(new Set([...jtJjNorthDirs, ...jtJjSouthDirs])), y: 186, isTurnback: true, isThroughTrack: true });
  const jt9 = b.addPlatform({ id: 'JT_9', label: '9番線 (上野東京 南行)', lineIds: ['JT', 'JJ'], directions: jtJjSouthDirs, y: 204, isTurnback: true, isThroughTrack: true });
  const jt10 = b.addPlatform({ id: 'JT_10', label: '10番線 (上野東京 南行)', lineIds: ['JT', 'JJ'], directions: jtJjSouthDirs, y: 222, isTurnback: false, isThroughTrack: true });
  const jtSw = b.addCrossover('T_JT', 186, 204, 175, 240, 'JT', { doubleScissor: true });
  b.addStandardPlatformInterlocking(jt7, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jt8, { flowLeftToRight: false, includeTurnoutSettings: [{ turnoutId: jtSw[0], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(jt9, { flowLeftToRight: true, includeTurnoutSettings: [{ turnoutId: jtSw[1], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(jt10, { flowLeftToRight: true });

  // JO Underground 1-4 (Sobu/Yokosuka tunnel)
  b.addNote(290, 246, '地下 横須賀・総武快速線 1-4番線 (B5F)', getLineColor('JO'));
  const jo1 = b.addPlatform({ id: 'JO_U1', label: '地下1番線 (横須賀 下り)', lineIds: ['JO'], directions: joSouthDirs, y: 262, isUnderground: true, isTurnback: true, isThroughTrack: true });
  const jo2 = b.addPlatform({ id: 'JO_U2', label: '地下2番線 (横須賀 折返)', lineIds: ['JO'], directions: Array.from(new Set([...joSouthDirs, ...joNorthDirs])), y: 280, isUnderground: true, isTurnback: true, isThroughTrack: true });
  const jo3 = b.addPlatform({ id: 'JO_U3', label: '地下3番線 (総武快速 上り)', lineIds: ['JO'], directions: joNorthDirs, y: 298, isUnderground: true, isTurnback: true, isThroughTrack: true });
  const jo4 = b.addPlatform({ id: 'JO_U4', label: '地下4番線 (総武快速 上り)', lineIds: ['JO'], directions: joNorthDirs, y: 316, isUnderground: true, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JO_U', 262, 280, 170, 235, 'JO', { doubleScissor: true, isUnderground: true });
  b.addCrossover('T_JO_UE', 280, 298, 860, 925, 'JO', { doubleScissor: true, isUnderground: true });
  b.addStandardPlatformInterlocking(jo1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jo2, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jo3, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jo4, { flowLeftToRight: false });

  // JE Underground 1-4 (Keiyo stub end)
  b.addNote(290, 338, '地下 京葉線 1-4番線 (頭端式 B4F)', getLineColor('JE'));
  const jeYs = [354, 372, 390, 408];
  const jeSw = b.addCrossover('T_JE_U', 372, 390, 825, 890, 'JE', { doubleScissor: true, isUnderground: true });
  jeYs.forEach((y, i) => {
    const p = b.addPlatform({
      id: `JE_U${i + 1}`,
      label: `京葉地下${i + 1}番線`,
      lineIds: ['JE'],
      directions: jeStubDirs,
      y,
      x: 320,
      width: 470,
      stubSide: 'LEFT',
      isUnderground: true,
      isTurnback: true,
      isThroughTrack: false,
    });
    const ts =
      i === 1
        ? [{ turnoutId: jeSw[0], position: 'NORMAL' as const }]
        : i === 2
          ? [{ turnoutId: jeSw[1], position: 'NORMAL' as const }]
          : [];
    b.addStandardPlatformInterlocking(p, { flowLeftToRight: false, stubSide: 'LEFT', includeTurnoutSettings: ts });
  });

  // JC emergency turnback cross-route
  const incomingJcUp = findBoundaryBlock(ctx.bindingsByPair, 'kanda', 'tokyo', 'JC', 'LAST');
  const jcCrossSig = 'SIG_H_JC_1';
  b.addRoute({
    id: 'R_JC_XOVER_1TO2',
    label: '中央快速 1→2 渡り進路',
    fromId: 'tokyo:APPROACH_JC_1',
    toId: 'JC_2',
    signalId: jcCrossSig,
    lineIds: ['JC'],
    direction: jcStubDirs[0],
    blockIds: incomingJcUp ? [incomingJcUp, jc2.blockId] : [jc2.blockId],
    turnoutSettings: [
      { turnoutId: jcSw[0], position: 'REVERSE' },
      { turnoutId: jcSw[1], position: 'REVERSE' },
    ],
  });

  return b.finalize();
}

function buildShinjukuLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('shinjuku', true, ctx);
  const jaJsSouth = resolveFlowDirs(['JA', 'JS'], 'shinjuku', ['shibuya'], ['ikebukuro'], ['DOWN', 'UP']);
  const jaJsNorth = resolveFlowDirs(['JA', 'JS'], 'shinjuku', ['ikebukuro'], ['shibuya'], ['UP', 'DOWN']);
  const jcWest = resolveFlowDirs(['JC'], 'shinjuku', ['nakano'], ['yotsuya'], ['DOWN']);
  const jcEast = resolveFlowDirs(['JC'], 'shinjuku', ['yotsuya'], ['nakano'], ['UP']);
  const jbWest = resolveFlowDirs(['JB'], 'shinjuku', ['okubo'], ['yoyogi'], ['DOWN']);
  const jbEast = resolveFlowDirs(['JB'], 'shinjuku', ['yoyogi'], ['okubo'], ['UP']);
  const jyCw = resolveFlowDirs(['JY'], 'shinjuku', ['shin-okubo'], ['yoyogi'], ['CW']);
  const jyCcw = resolveFlowDirs(['JY'], 'shinjuku', ['yoyogi'], ['shin-okubo'], ['CCW']);

  // JA / JS 1-4
  b.addNote(290, 26, '埼京・湘南新宿ライン 1-4番線', getLineColor('JS'));
  const p1 = b.addPlatform({ id: 'JA_JS_1', label: '1番線 (埼京・湘南新宿 南行)', lineIds: ['JA', 'JS'], directions: jaJsSouth, y: 42, isTurnback: true, isThroughTrack: true });
  const p2 = b.addPlatform({ id: 'JA_JS_2', label: '2番線 (埼京 折返/南行)', lineIds: ['JA', 'JS'], directions: Array.from(new Set([...jaJsSouth, ...jaJsNorth])), y: 62, isTurnback: true, isThroughTrack: true });
  const p3 = b.addPlatform({ id: 'JA_JS_3', label: '3番線 (埼京・湘南新宿 北行)', lineIds: ['JA', 'JS'], directions: jaJsNorth, y: 82, isTurnback: true, isThroughTrack: true });
  const p4 = b.addPlatform({ id: 'JA_JS_4', label: '4番線 (埼京・湘南新宿 北行)', lineIds: ['JA', 'JS'], directions: jaJsNorth, y: 102, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JS_S', 42, 62, 180, 240, 'JS', { doubleScissor: true });
  b.addCrossover('T_JS_N', 62, 82, 860, 920, 'JA');
  [p1, p2].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));
  [p3, p4].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));

  // LtdExp 5-6 (Narita Express / Chuo Limited Express)
  b.addNote(290, 118, '特急専用 5-6番線 (成田・中央特急)', '#e11d48');
  const p5 = b.addPlatform({
    id: 'EXP_5', label: '5番線 (特急)', lineIds: ['JS', 'JC'],
    directions: Array.from(new Set([...jaJsSouth, ...jcEast])), y: 134,
    isTurnback: true, isThroughTrack: true, svgLineId: 'JS',
    allowedLineDirs: [
      ...jaJsSouth.map((direction) => ({ lineId: 'JS' as const, direction })),
      ...jcEast.map((direction) => ({ lineId: 'JC' as const, direction })),
    ],
  });
  const p6 = b.addPlatform({
    id: 'EXP_6', label: '6番線 (特急)', lineIds: ['JS', 'JC'],
    directions: Array.from(new Set([...jaJsNorth, ...jcWest])), y: 154,
    isTurnback: true, isThroughTrack: true, svgLineId: 'JS',
    allowedLineDirs: [
      ...jaJsNorth.map((direction) => ({ lineId: 'JS' as const, direction })),
      ...jcWest.map((direction) => ({ lineId: 'JC' as const, direction })),
    ],
  });
  b.addStandardPlatformInterlocking(p5, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p6, { flowLeftToRight: false });

  // JC 7-12 (with middle turnback/siding 9-10)
  b.addNote(290, 170, '中央線快速 7-12番線 (9-10 折返中線)', getLineColor('JC'));
  const jc7 = b.addPlatform({ id: 'JC_7', label: '7番線 (中央快速 上り)', lineIds: ['JC'], directions: jcEast, y: 186, isTurnback: false, isThroughTrack: true });
  const jc8 = b.addPlatform({ id: 'JC_8', label: '8番線 (中央快速 上り)', lineIds: ['JC'], directions: jcEast, y: 206, isTurnback: true, isThroughTrack: true });
  const jc9 = b.addPlatform({ id: 'JC_9', label: '9番線 (中央 特急・折返)', lineIds: ['JC'], directions: ['UP', 'DOWN'], y: 226, isTurnback: true, isThroughTrack: false });
  const jc10 = b.addPlatform({ id: 'JC_10', label: '10番線 (中央 特急・折返)', lineIds: ['JC'], directions: ['UP', 'DOWN'], y: 246, isTurnback: true, isThroughTrack: false });
  const jc11 = b.addPlatform({ id: 'JC_11', label: '11番線 (中央快速 下り)', lineIds: ['JC'], directions: jcWest, y: 266, isTurnback: true, isThroughTrack: true });
  const jc12 = b.addPlatform({ id: 'JC_12', label: '12番線 (中央快速 下り)', lineIds: ['JC'], directions: jcWest, y: 286, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JC_MID', 206, 226, 175, 240, 'JC', { doubleScissor: true });
  b.addCrossover('T_JC_W', 246, 266, 860, 925, 'JC', { doubleScissor: true });
  [jc7, jc8, jc9].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));
  [jc10, jc11, jc12].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));

  // JB / JY 13-16 (Directional cross-platform interchange)
  b.addNote(290, 304, '中央・総武各駅 / 山手線 13-16番線 (方向別対面乗換)', getLineColor('JB'));
  const jb13 = b.addPlatform({ id: 'JB_13', label: '13番線 (総武各駅 東行)', lineIds: ['JB'], directions: jbEast, y: 320, isTurnback: true, isThroughTrack: true });
  const jy14 = b.addPlatform({ id: 'JY_14', label: '14番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcw, y: 340, isTurnback: true, isThroughTrack: true });
  const jy15 = b.addPlatform({ id: 'JY_15', label: '15番線 (山手 外回り)', lineIds: ['JY'], directions: jyCw, y: 360, isTurnback: true, isThroughTrack: true });
  const jb16 = b.addPlatform({ id: 'JB_16', label: '16番線 (総武各駅 西行)', lineIds: ['JB'], directions: jbWest, y: 380, isTurnback: true, isThroughTrack: true });
  b.addStandardPlatformInterlocking(jb13, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy14, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy15, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jb16, { flowLeftToRight: true });

  return b.finalize();
}

function buildShinagawaLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('shinagawa', true, ctx);
  const jyCw = resolveFlowDirs(['JY'], 'shinagawa', ['osaki'], ['takanawa-gateway'], ['CW']);
  const jyCcw = resolveFlowDirs(['JY'], 'shinagawa', ['takanawa-gateway'], ['osaki'], ['CCW']);
  const jkSouth = resolveFlowDirs(['JK'], 'shinagawa', ['oimachi'], ['takanawa-gateway'], ['DOWN']);
  const jkNorth = resolveFlowDirs(['JK'], 'shinagawa', ['takanawa-gateway'], ['oimachi'], ['UP']);
  const jtJjSouth = resolveFlowDirs(['JT', 'JJ'], 'shinagawa', ['oimachi', 'kamata'], ['shimbashi'], ['DOWN', 'UP']);
  const jtJjNorth = resolveFlowDirs(['JT', 'JJ'], 'shinagawa', ['shimbashi'], ['oimachi', 'kamata'], ['UP', 'DOWN']);
  const joSouth = resolveFlowDirs(['JO'], 'shinagawa', ['hebikubo-jn'], ['tokyo'], ['DOWN']);
  const joNorth = resolveFlowDirs(['JO'], 'shinagawa', ['tokyo'], ['hebikubo-jn'], ['UP']);

  // JY 1-3 (track 2 turnback)
  b.addNote(290, 28, '山手線 1-3番線 (2番線 折返中線)', getLineColor('JY'));
  const jy1 = b.addPlatform({ id: 'JY_1', label: '1番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcw, y: 44, isTurnback: false, isThroughTrack: true });
  const jy2 = b.addPlatform({ id: 'JY_2', label: '2番線 (山手 折返中線)', lineIds: ['JY'], directions: ['CW', 'CCW'], y: 66, isTurnback: true, isThroughTrack: false });
  const jy3 = b.addPlatform({ id: 'JY_3', label: '3番線 (山手 外回り)', lineIds: ['JY'], directions: jyCw, y: 88, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JY_M1', 44, 66, 175, 240, 'JY');
  b.addCrossover('T_JY_M2', 66, 88, 860, 925, 'JY');
  b.addStandardPlatformInterlocking(jy1, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy2, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jy3, { flowLeftToRight: true });

  // JK 4-5
  b.addNote(290, 105, '京浜東北線 4-5番線', getLineColor('JK'));
  const jk4 = b.addPlatform({ id: 'JK_4', label: '4番線 (京浜東北 北行)', lineIds: ['JK'], directions: jkNorth, y: 120, isTurnback: true, isThroughTrack: true });
  const jk5 = b.addPlatform({ id: 'JK_5', label: '5番線 (京浜東北 南行)', lineIds: ['JK'], directions: jkSouth, y: 142, isTurnback: true, isThroughTrack: true });
  b.addStandardPlatformInterlocking(jk4, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jk5, { flowLeftToRight: true });

  // JT / JJ 6-12 (Tamachi depot link)
  b.addNote(290, 160, '東海道・上野東京ライン 6-12番線 (田町電留連絡)', getLineColor('JT'));
  const jt6 = b.addPlatform({ id: 'JT_6', label: '6番線 (東海道 北行)', lineIds: ['JT', 'JJ'], directions: jtJjNorth, y: 176, isTurnback: false, isThroughTrack: true });
  const jt7 = b.addPlatform({ id: 'JT_7', label: '7番線 (東海道 北行/折返)', lineIds: ['JT', 'JJ'], directions: Array.from(new Set([...jtJjNorth, ...jtJjSouth])), y: 196, isTurnback: true, isThroughTrack: true });
  const jt8 = b.addPlatform({ id: 'JT_8', label: '8番線 (常磐・折返)', lineIds: ['JT', 'JJ'], directions: Array.from(new Set([...jtJjNorth, ...jtJjSouth])), y: 216, isTurnback: true, isThroughTrack: true });
  const jt9 = b.addPlatform({ id: 'JT_9', label: '9番線 (常磐・東海道 折返)', lineIds: ['JT', 'JJ'], directions: Array.from(new Set([...jtJjNorth, ...jtJjSouth])), y: 236, isTurnback: true, isThroughTrack: true });
  const jt10 = b.addPlatform({ id: 'JT_10', label: '10番線 (常磐 折返)', lineIds: ['JT', 'JJ'], directions: Array.from(new Set([...jtJjNorth, ...jtJjSouth])), y: 256, isTurnback: true, isThroughTrack: false });
  const jt11 = b.addPlatform({ id: 'JT_11', label: '11番線 (東海道 南行)', lineIds: ['JT', 'JJ'], directions: jtJjSouth, y: 276, isTurnback: true, isThroughTrack: true });
  const jt12 = b.addPlatform({ id: 'JT_12', label: '12番線 (東海道 南行・入区)', lineIds: ['JT', 'JJ'], directions: jtJjSouth, y: 296, isTurnback: false, isThroughTrack: true, isDepotLink: true });
  b.addCrossover('T_JT_SH', 216, 236, 175, 240, 'JT', { doubleScissor: true });
  b.addCrossover('T_JT_S2', 256, 276, 860, 925, 'JT');
  b.addStandardPlatformInterlocking(jt6, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jt7, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jt8, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jt9, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jt10, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jt11, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jt12, { flowLeftToRight: true });

  b.addDepotLink('depot-tamachi', 965, 296, { x: 810, y: 296, lineId: 'JT' });

  // JO 13-15 (track 14 turnback)
  b.addNote(290, 320, '横須賀線 13-15番線 (14番線 折返中線)', getLineColor('JO'));
  const jo13 = b.addPlatform({ id: 'JO_13', label: '13番線 (横須賀 上り)', lineIds: ['JO'], directions: joNorth, y: 336, isTurnback: false, isThroughTrack: true });
  const jo14 = b.addPlatform({ id: 'JO_14', label: '14番線 (横須賀 折返中線)', lineIds: ['JO'], directions: Array.from(new Set([...joNorth, ...joSouth])), y: 358, isTurnback: true, isThroughTrack: false });
  const jo15 = b.addPlatform({ id: 'JO_15', label: '15番線 (横須賀 下り)', lineIds: ['JO'], directions: joSouth, y: 380, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_JO_SH', 336, 358, 175, 240, 'JO', { doubleScissor: true });
  b.addCrossover('T_JO_SH2', 358, 380, 860, 925, 'JO');
  b.addStandardPlatformInterlocking(jo13, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jo14, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jo15, { flowLeftToRight: true });

  return b.finalize();
}

function buildUenoLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('ueno', true, ctx);
  const jyCw = resolveFlowDirs(['JY'], 'ueno', ['okachimachi'], ['uguisudani'], ['CW']);
  const jyCcw = resolveFlowDirs(['JY'], 'ueno', ['uguisudani'], ['okachimachi'], ['CCW']);
  const jkSouth = resolveFlowDirs(['JK'], 'ueno', ['okachimachi'], ['uguisudani'], ['DOWN']);
  const jkNorth = resolveFlowDirs(['JK'], 'ueno', ['uguisudani'], ['okachimachi'], ['UP']);
  const jtJjSouth = resolveFlowDirs(['JT', 'JJ'], 'ueno', ['tokyo'], ['oku', 'nippori'], ['DOWN', 'UP']);
  const jtJjNorth = resolveFlowDirs(['JT', 'JJ'], 'ueno', ['oku', 'nippori'], ['tokyo'], ['UP', 'DOWN']);

  // JY / JK 1-4
  b.addNote(290, 22, '京浜東北・山手 1-4番線', getLineColor('JK'));
  const jk1 = b.addPlatform({ id: 'JK_1', label: '1番線 (京浜東北 北行)', lineIds: ['JK'], directions: jkNorth, y: 38, isTurnback: true, isThroughTrack: true });
  const jy2 = b.addPlatform({ id: 'JY_2', label: '2番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcw, y: 56, isTurnback: true, isThroughTrack: true });
  const jy3 = b.addPlatform({ id: 'JY_3', label: '3番線 (山手 外回り)', lineIds: ['JY'], directions: jyCw, y: 74, isTurnback: true, isThroughTrack: true });
  const jk4 = b.addPlatform({ id: 'JK_4', label: '4番線 (京浜東北 南行)', lineIds: ['JK'], directions: jkSouth, y: 92, isTurnback: true, isThroughTrack: true });
  b.addStandardPlatformInterlocking(jk1, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy2, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jy3, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jk4, { flowLeftToRight: true });

  // JT / JJ elevated 5-12
  b.addNote(290, 108, '高架 上野東京ライン・常磐快速 5-12番線', getLineColor('JT'));
  for (let i = 0; i < 8; i += 1) {
    const num = 5 + i;
    const isJJMain = num >= 9 && num <= 12;
    const lineIds: LineId[] = isJJMain ? ['JJ', 'JT'] : ['JT', 'JJ'];
    const isSouth = num === 7 || num === 8 || num === 11 || num === 12;
    const p = b.addPlatform({
      id: `JT_JJ_${num}`,
      label: `${num}番線 (${isJJMain ? '常磐/UTL' : '宇都宮・高崎/UTL'} ${isSouth ? '南行' : '北行'})`,
      lineIds,
      directions: isSouth ? jtJjSouth : jtJjNorth,
      y: 124 + i * 18,
      isTurnback: num === 6 || num === 9 || num === 10,
      isThroughTrack: true,
    });
    b.addStandardPlatformInterlocking(p, { flowLeftToRight: isSouth });
  }
  b.addCrossover('T_UTL_U', 160, 178, 175, 240, 'JT', { doubleScissor: true });
  b.addCrossover('T_JJ_U', 196, 214, 860, 925, 'JJ', { doubleScissor: true });

  // Ground terminal 13-17 (stub-end at Tokyo side: arrive DOWN from north, depart UP to north)
  b.addNote(290, 276, '地平ホーム 13-17番線 (頭端式・折返専用)', getLineColor('JJ'));
  for (let i = 0; i < 5; i += 1) {
    const num = 13 + i;
    const lineIds: LineId[] = num >= 16 ? ['JJ', 'JT'] : ['JT', 'JJ'];
    const p = b.addPlatform({
      id: `GND_${num}`,
      label: `${num}番線 (地平頭端)`,
      lineIds,
      directions: ['DOWN', 'UP'],
      entryAllowedLineDirs: [
        { lineId: 'JT', direction: 'DOWN' },
        { lineId: 'JJ', direction: 'DOWN' },
      ],
      exitAllowedLineDirs: [
        { lineId: 'JT', direction: 'UP' },
        { lineId: 'JJ', direction: 'UP' },
      ],
      y: 294 + i * 20,
      x: 310,
      width: 470,
      stubSide: 'RIGHT',
      isTurnback: true,
      isGroundTerminal: true,
      isThroughTrack: false,
    });
    b.addStandardPlatformInterlocking(p, { flowLeftToRight: true, stubSide: 'RIGHT' });
  }

  return b.finalize();
}

function buildIkebukuroLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('ikebukuro', true, ctx);
  const jaJsSouth = resolveFlowDirs(['JA', 'JS'], 'ikebukuro', ['shinjuku'], ['itabashi', 'akabane'], ['DOWN', 'UP']);
  const jaJsNorth = resolveFlowDirs(['JA', 'JS'], 'ikebukuro', ['itabashi', 'akabane'], ['shinjuku'], ['UP', 'DOWN']);
  const jyCw = resolveFlowDirs(['JY'], 'ikebukuro', ['otsuka'], ['mejiro'], ['CW']);
  const jyCcw = resolveFlowDirs(['JY'], 'ikebukuro', ['mejiro'], ['otsuka'], ['CCW']);

  b.addNote(290, 52, '埼京・湘南新宿ライン 1-4番線', getLineColor('JA'));
  const ja1 = b.addPlatform({ id: 'JA_JS_1', label: '1番線 (埼京・湘南新宿 南行)', lineIds: ['JA', 'JS'], directions: jaJsSouth, y: 80, isTurnback: true, isThroughTrack: true });
  const ja2 = b.addPlatform({ id: 'JA_JS_2', label: '2番線 (埼京 折返/南行)', lineIds: ['JA', 'JS'], directions: Array.from(new Set([...jaJsSouth, ...jaJsNorth])), y: 112, isTurnback: true, isThroughTrack: true });
  const ja3 = b.addPlatform({ id: 'JA_JS_3', label: '3番線 (埼京・湘南新宿 北行)', lineIds: ['JA', 'JS'], directions: jaJsNorth, y: 144, isTurnback: true, isThroughTrack: true });
  const ja4 = b.addPlatform({ id: 'JA_JS_4', label: '4番線 (埼京・湘南新宿 北行)', lineIds: ['JA', 'JS'], directions: jaJsNorth, y: 176, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_IK_JA', 112, 144, 175, 240, 'JA', { doubleScissor: true });
  [ja1, ja2].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));
  [ja3, ja4].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));

  b.addNote(290, 224, '山手線 5-8番線 (6-7 折返・電留連絡)', getLineColor('JY'));
  const jy5 = b.addPlatform({ id: 'JY_5', label: '5番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcw, y: 252, isTurnback: false, isThroughTrack: true });
  const jy6 = b.addPlatform({ id: 'JY_6', label: '6番線 (山手 内回り/折返)', lineIds: ['JY'], directions: ['CCW', 'CW'], y: 284, isTurnback: true, isThroughTrack: false });
  const jy7 = b.addPlatform({ id: 'JY_7', label: '7番線 (山手 外回り/折返)', lineIds: ['JY'], directions: ['CW', 'CCW'], y: 316, isTurnback: true, isThroughTrack: false, isDepotLink: true });
  const jy8 = b.addPlatform({ id: 'JY_8', label: '8番線 (山手 外回り)', lineIds: ['JY'], directions: jyCw, y: 348, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_IK_JY', 284, 316, 860, 925, 'JY', { doubleScissor: true });
  [jy5, jy6].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));
  [jy7, jy8].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));

  b.addDepotLink('depot-ikebukuro', 965, 392, { x: 810, y: 316, lineId: 'JY' });
  return b.finalize();
}

function buildOsakiLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('osaki', true, ctx);
  const jyCw = resolveFlowDirs(['JY'], 'osaki', ['gotanda'], ['shinagawa'], ['CW']);
  const jyCcw = resolveFlowDirs(['JY'], 'osaki', ['shinagawa'], ['gotanda'], ['CCW']);
  const jaJsSouth = resolveFlowDirs(['JA', 'JS'], 'osaki', ['hebikubo-jn'], ['ebisu'], ['DOWN', 'UP']);
  const jaJsNorth = resolveFlowDirs(['JA', 'JS'], 'osaki', ['ebisu'], ['hebikubo-jn'], ['UP', 'DOWN']);

  b.addNote(290, 52, '山手線 1-4番線 (東京総合車両センター連絡)', getLineColor('JY'));
  const jy1 = b.addPlatform({ id: 'JY_1', label: '1番線 (山手 内回り)', lineIds: ['JY'], directions: jyCcw, y: 80, isTurnback: false, isThroughTrack: true });
  const jy2 = b.addPlatform({ id: 'JY_2', label: '2番線 (山手 折返/入出区)', lineIds: ['JY'], directions: ['CCW', 'CW'], y: 112, isTurnback: true, isThroughTrack: false, isDepotLink: true });
  const jy3 = b.addPlatform({ id: 'JY_3', label: '3番線 (山手 外回り)', lineIds: ['JY'], directions: jyCw, y: 144, isTurnback: true, isThroughTrack: true });
  const jy4 = b.addPlatform({ id: 'JY_4', label: '4番線 (山手 外回り/入出区)', lineIds: ['JY'], directions: jyCw, y: 176, isTurnback: true, isThroughTrack: true, isDepotLink: true });
  b.addCrossover('T_OS_JY', 112, 144, 175, 240, 'JY', { doubleScissor: true });
  [jy1, jy2].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));
  [jy3, jy4].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));

  b.addNote(290, 224, '埼京・湘南新宿・りんかい直通 5-8番線', getLineColor('JS'));
  const ja5 = b.addPlatform({ id: 'JA_JS_5', label: '5番線 (湘南新宿 南行)', lineIds: ['JS', 'JA'], directions: jaJsSouth, y: 252, isTurnback: true, isThroughTrack: true });
  const ja6 = b.addPlatform({ id: 'JA_JS_6', label: '6番線 (埼京 折返/りんかい)', lineIds: ['JA', 'JS'], directions: Array.from(new Set([...jaJsSouth, ...jaJsNorth])), y: 284, isTurnback: true, isThroughTrack: true });
  const ja7 = b.addPlatform({ id: 'JA_JS_7', label: '7番線 (埼京 始発/北行)', lineIds: ['JA', 'JS'], directions: Array.from(new Set([...jaJsNorth, ...jaJsSouth])), y: 316, isTurnback: true, isThroughTrack: true });
  const ja8 = b.addPlatform({ id: 'JA_JS_8', label: '8番線 (湘南新宿 北行)', lineIds: ['JS', 'JA'], directions: jaJsNorth, y: 348, isTurnback: false, isThroughTrack: true });
  b.addCrossover('T_OS_JA', 284, 316, 860, 925, 'JA', { doubleScissor: true });
  [ja5, ja6].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: true }));
  [ja7, ja8].forEach((p) => b.addStandardPlatformInterlocking(p, { flowLeftToRight: false }));

  b.addDepotLink('depot-osaki', 965, 176, { x: 810, y: 176, lineId: 'JY' });
  return b.finalize();
}

function buildAkabaneLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('akabane', true, ctx);
  const jkSouth = resolveFlowDirs(['JK'], 'akabane', ['higashi-jujo'], [], ['DOWN']);
  const jkNorth = resolveFlowDirs(['JK'], 'akabane', [], ['higashi-jujo'], ['UP']);
  const jtSouth = resolveFlowDirs(['JT'], 'akabane', ['oku'], [], ['DOWN']);
  const jtNorth = resolveFlowDirs(['JT'], 'akabane', [], ['oku'], ['UP']);
  const jsSouth = resolveFlowDirs(['JS'], 'akabane', ['ikebukuro'], [], ['DOWN']);
  const jsNorth = resolveFlowDirs(['JS'], 'akabane', [], ['ikebukuro'], ['UP']);
  const jaSouth = resolveFlowDirs(['JA'], 'akabane', ['jujo'], ['kita-akabane'], ['DOWN', 'UP']);
  const jaNorth = resolveFlowDirs(['JA'], 'akabane', ['kita-akabane'], ['jujo'], ['UP', 'DOWN']);

  b.addNote(290, 42, '京浜東北線 1-2番線', getLineColor('JK'));
  const jk1 = b.addPlatform({ id: 'JK_1', label: '1番線 (京浜東北 南行)', lineIds: ['JK'], directions: jkSouth, y: 68, isTurnback: true, isThroughTrack: true });
  const jk2 = b.addPlatform({ id: 'JK_2', label: '2番線 (京浜東北 北行)', lineIds: ['JK'], directions: jkNorth, y: 102, isTurnback: true, isThroughTrack: true });
  b.addCrossover('T_AK_JK', 68, 102, 175, 235, 'JK');
  b.addStandardPlatformInterlocking(jk1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jk2, { flowLeftToRight: false });

  b.addNote(290, 134, '宇都宮・高崎線 (上野東京ライン) 3-4番線', getLineColor('JT'));
  const jt3 = b.addPlatform({ id: 'JT_3', label: '3番線 (上野東京 南行)', lineIds: ['JT'], directions: jtSouth, y: 160, isTurnback: true, isThroughTrack: true });
  const jt4 = b.addPlatform({ id: 'JT_4', label: '4番線 (上野東京 北行)', lineIds: ['JT'], directions: jtNorth, y: 194, isTurnback: true, isThroughTrack: true });
  b.addStandardPlatformInterlocking(jt3, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(jt4, { flowLeftToRight: false });

  b.addNote(290, 226, '湘南新宿ライン 5-6番線', getLineColor('JS'));
  const js5 = b.addPlatform({ id: 'JS_5', label: '5番線 (湘南新宿 南行)', lineIds: ['JS'], directions: jsSouth, y: 252, isTurnback: true, isThroughTrack: true });
  const js6 = b.addPlatform({ id: 'JS_6', label: '6番線 (湘南新宿 北行)', lineIds: ['JS'], directions: jsNorth, y: 286, isTurnback: true, isThroughTrack: true });
  b.addStandardPlatformInterlocking(js5, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(js6, { flowLeftToRight: false });

  b.addNote(290, 318, '埼京線 7-8番線', getLineColor('JA'));
  const ja7 = b.addPlatform({ id: 'JA_7', label: '7番線 (埼京 南行)', lineIds: ['JA'], directions: jaSouth, y: 344, isTurnback: true, isThroughTrack: true });
  const ja8 = b.addPlatform({ id: 'JA_8', label: '8番線 (埼京 北行)', lineIds: ['JA'], directions: jaNorth, y: 378, isTurnback: true, isThroughTrack: true });
  b.addCrossover('T_AK_JA', 344, 378, 865, 925, 'JA');
  b.addStandardPlatformInterlocking(ja7, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(ja8, { flowLeftToRight: false });

  return b.finalize();
}

function buildOchanomizuLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('ochanomizu', true, ctx);
  const jcEast = resolveFlowDirs(['JC'], 'ochanomizu', ['kanda'], ['yotsuya'], ['UP']);
  const jcWest = resolveFlowDirs(['JC'], 'ochanomizu', ['yotsuya'], ['kanda'], ['DOWN']);
  const jbEast = resolveFlowDirs(['JB'], 'ochanomizu', ['akihabara'], ['suidobashi'], ['DOWN', 'UP']);
  const jbWest = resolveFlowDirs(['JB'], 'ochanomizu', ['suidobashi'], ['akihabara'], ['UP', 'DOWN']);

  b.addNote(290, 82, '方向別複々線 1-4番線 ＋ 緊急緩急渡り線 (OCHANOMIZU_CROSSOVER)', getLineColor('JC'));

  const westPairs = [
    ...jcWest.map((direction) => ({ lineId: 'JC' as const, direction })),
    ...jbWest.map((direction) => ({ lineId: 'JB' as const, direction })),
  ];
  const eastPairs = [
    ...jbEast.map((direction) => ({ lineId: 'JB' as const, direction })),
    ...jcEast.map((direction) => ({ lineId: 'JC' as const, direction })),
  ];
  const p1 = b.addPlatform({ id: 'JC_1', label: '1番線 (中央快速 高尾方面)', lineIds: ['JC', 'JB'], directions: Array.from(new Set([...jcWest, ...jbWest])), y: 126, isTurnback: true, isThroughTrack: true, svgLineId: 'JC', allowedLineDirs: westPairs });
  const p2 = b.addPlatform({ id: 'JB_2', label: '2番線 (総武各駅 三鷹方面)', lineIds: ['JB', 'JC'], directions: Array.from(new Set([...jbWest, ...jcWest])), y: 174, isTurnback: true, isThroughTrack: true, svgLineId: 'JB', allowedLineDirs: westPairs });
  const p3 = b.addPlatform({ id: 'JB_3', label: '3番線 (総武各駅 千葉方面)', lineIds: ['JB', 'JC'], directions: Array.from(new Set([...jbEast, ...jcEast])), y: 266, isTurnback: true, isThroughTrack: true, svgLineId: 'JB', allowedLineDirs: eastPairs });
  const p4 = b.addPlatform({ id: 'JC_4', label: '4番線 (中央快速 東京方面)', lineIds: ['JC', 'JB'], directions: Array.from(new Set([...jcEast, ...jbEast])), y: 314, isTurnback: true, isThroughTrack: true, svgLineId: 'JC', allowedLineDirs: eastPairs });

  // Emergency express <-> local crossover turnouts (west & east throats)
  const wWest = b.addCrossover('T_OC_W_OUT', 126, 174, 155, 240, 'JC', { doubleScissor: true });
  const wEast = b.addCrossover('T_OC_E_IN', 266, 314, 860, 945, 'JC', { doubleScissor: true });
  const wMid = b.addCrossover('T_OC_MID', 174, 266, 190, 260, 'JB');

  b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true, includeTurnoutSettings: [{ turnoutId: wWest[0], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(p2, { flowLeftToRight: true, includeTurnoutSettings: [{ turnoutId: wWest[1], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(p3, { flowLeftToRight: false, includeTurnoutSettings: [{ turnoutId: wEast[0], position: 'NORMAL' }] });
  b.addStandardPlatformInterlocking(p4, { flowLeftToRight: false, includeTurnoutSettings: [{ turnoutId: wEast[1], position: 'NORMAL' }] });

  const incomingJcDown = findBoundaryBlock(ctx.bindingsByPair, 'kanda', 'ochanomizu', 'JC', 'LAST');
  const incomingJbDown = findBoundaryBlock(ctx.bindingsByPair, 'suidobashi', 'ochanomizu', 'JB', 'LAST');
  const outgoingJbDown = findBoundaryBlock(ctx.bindingsByPair, 'ochanomizu', 'akihabara', 'JB', 'FIRST');

  // Explicit emergency crossover routes (JC <-> JB diversion)
  b.addRoute({
    id: 'R_OC_EMERG_JC1_JB2',
    label: '緩急渡り: 快速1→各駅2',
    fromId: 'ochanomizu:APPROACH_JC_1',
    toId: 'JB_2',
    signalId: 'SIG_H_JC_1',
    lineIds: ['JC', 'JB'],
    direction: jcWest[0] ?? 'DOWN',
    blockIds: incomingJcDown ? [incomingJcDown, p2.blockId] : [p1.blockId, p2.blockId],
    turnoutSettings: [{ turnoutId: wWest[0], position: 'REVERSE' }],
  });
  b.addRoute({
    id: 'R_OC_EMERG_JB3_JC4',
    label: '緩急渡り: 各駅3→快速4',
    fromId: 'ochanomizu:APPROACH_JB_3',
    toId: 'JC_4',
    signalId: 'SIG_H_JB_3',
    lineIds: ['JB', 'JC'],
    direction: jbEast[0] ?? 'DOWN',
    blockIds: incomingJbDown ? [incomingJbDown, p4.blockId] : [p3.blockId, p4.blockId],
    turnoutSettings: [{ turnoutId: wEast[0], position: 'REVERSE' }],
  });
  b.addRoute({
    id: 'R_OC_EMERG_JB2_JB3',
    label: '緊急折返: 2→3渡り',
    fromId: 'JB_2',
    toId: 'JB_3',
    signalId: 'SIG_S_JB_2',
    lineIds: ['JB'],
    direction: jbEast[0] ?? 'DOWN',
    blockIds: outgoingJbDown ? [p2.blockId, outgoingJbDown] : [p2.blockId, p3.blockId],
    turnoutSettings: [{ turnoutId: wMid[0], position: 'REVERSE' }],
  });

  b.addNote(155, 224, '緊急渡り線', '#f59e0b');
  b.addNote(860, 294, '緩急振替', '#f59e0b');
  return b.finalize();
}

function buildNakanoLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('nakano', true, ctx);
  const jcWest = resolveFlowDirs(['JC'], 'nakano', ['koenji'], ['shinjuku'], ['DOWN']);
  const jcEast = resolveFlowDirs(['JC'], 'nakano', ['shinjuku'], ['koenji'], ['UP']);
  const jbWest = resolveFlowDirs(['JB'], 'nakano', ['koenji'], ['higashi-nakano'], ['DOWN']);
  const jbEast = resolveFlowDirs(['JB'], 'nakano', ['higashi-nakano'], ['koenji'], ['UP']);

  b.addNote(290, 40, '中央快速・総武各駅 1-8番線 (中線折返・待避・中野電車区)', getLineColor('JB'));
  const specs: Array<{ id: string; label: string; lineIds: LineId[]; dirs: DirectionId[]; turn: boolean; thru: boolean; l2r: boolean }> = [
    { id: 'JB_1', label: '1番線 (総武各駅 西行)', lineIds: ['JB'], dirs: jbWest, turn: false, thru: true, l2r: true },
    { id: 'JB_2', label: '2番線 (総武各駅 折返中線)', lineIds: ['JB'], dirs: ['UP', 'DOWN'], turn: true, thru: false, l2r: true },
    { id: 'JB_3', label: '3番線 (東西線直通/折返)', lineIds: ['JB'], dirs: ['UP', 'DOWN'], turn: true, thru: false, l2r: false },
    { id: 'JB_4', label: '4番線 (東西線直通/折返)', lineIds: ['JB'], dirs: ['UP', 'DOWN'], turn: true, thru: false, l2r: false },
    { id: 'JB_5', label: '5番線 (総武各駅 東行)', lineIds: ['JB'], dirs: jbEast, turn: true, thru: true, l2r: false },
    { id: 'JC_6', label: '6番線 (中央快速 下り)', lineIds: ['JC'], dirs: jcWest, turn: true, thru: true, l2r: true },
    { id: 'JC_7', label: '7番線 (中央快速 待避/中線)', lineIds: ['JC'], dirs: ['UP', 'DOWN'], turn: true, thru: true, l2r: false },
    { id: 'JC_8', label: '8番線 (中央快速 上り)', lineIds: ['JC'], dirs: jcEast, turn: false, thru: true, l2r: false },
  ];
  specs.forEach((s, idx) => {
    const p = b.addPlatform({
      id: s.id,
      label: s.label,
      lineIds: s.lineIds,
      directions: s.dirs,
      y: 66 + idx * 38,
      isTurnback: s.turn,
      isThroughTrack: s.thru,
      isDepotLink: s.id === 'JB_2' || s.id === 'JC_7',
    });
    b.addStandardPlatformInterlocking(p, { flowLeftToRight: s.l2r });
  });
  b.addCrossover('T_NK_JB', 104, 142, 175, 240, 'JB', { doubleScissor: true });
  b.addCrossover('T_NK_JC', 256, 294, 860, 925, 'JC', { doubleScissor: true });
  b.addDepotLink('depot-nakano', 965, 392, { x: 810, y: 294, lineId: 'JC' });

  return b.finalize();
}

function buildKinshichoLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('kinshicho', true, ctx);
  const jbEast = resolveFlowDirs(['JB'], 'kinshicho', ['kameido'], ['ryogoku'], ['DOWN', 'UP']);
  const jbWest = resolveFlowDirs(['JB'], 'kinshicho', ['ryogoku'], ['kameido'], ['UP', 'DOWN']);
  const joEast = resolveFlowDirs(['JO'], 'kinshicho', ['shin-koiwa'], ['bakurocho'], ['UP', 'DOWN']);
  const joWest = resolveFlowDirs(['JO'], 'kinshicho', ['bakurocho'], ['shin-koiwa'], ['DOWN', 'UP']);

  b.addNote(290, 74, '総武各駅 1-2番線', getLineColor('JB'));
  const jb1 = b.addPlatform({ id: 'JB_1', label: '1番線 (総武各駅 西行)', lineIds: ['JB'], directions: jbWest, y: 112, isTurnback: true, isThroughTrack: true });
  const jb2 = b.addPlatform({ id: 'JB_2', label: '2番線 (総武各駅 東行)', lineIds: ['JB'], directions: jbEast, y: 158, isTurnback: true, isThroughTrack: true });
  b.addCrossover('T_KS_JB', 112, 158, 175, 235, 'JB');
  b.addStandardPlatformInterlocking(jb1, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jb2, { flowLeftToRight: true });

  b.addNote(290, 214, '総武快速線 3-4番線 (錦糸町電留線連絡)', getLineColor('JO'));
  const jo3 = b.addPlatform({ id: 'JO_3', label: '3番線 (総武快速 東京方面)', lineIds: ['JO'], directions: joWest, y: 252, isTurnback: true, isThroughTrack: true, isDepotLink: true });
  const jo4 = b.addPlatform({ id: 'JO_4', label: '4番線 (総武快速 千葉方面)', lineIds: ['JO'], directions: joEast, y: 298, isTurnback: true, isThroughTrack: true, isDepotLink: true });
  const joDep = b.addPlatform({
    id: 'JO_DEP',
    label: '錦糸町電留線 (出区・折返)',
    lineIds: ['JO'],
    directions: ['DOWN', 'UP'],
    y: 368,
    x: 340,
    width: 420,
    isTurnback: true,
    isThroughTrack: false,
    isDepotLink: true,
  });
  b.addCrossover('T_KS_JO', 252, 298, 855, 920, 'JO', { doubleScissor: true });
  b.addCrossover('T_KS_DEP', 298, 368, 830, 895, 'JO');
  b.addStandardPlatformInterlocking(jo3, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(jo4, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(joDep, { flowLeftToRight: false });

  b.addDepotLink('depot-kinshicho', 960, 368, { x: 760, y: 368, lineId: 'JO' });
  return b.finalize();
}

function buildHigashiJujoLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('higashi-jujo', true, ctx);
  const jkSouth = resolveFlowDirs(['JK'], 'higashi-jujo', ['oji'], ['akabane'], ['DOWN']);
  const jkNorth = resolveFlowDirs(['JK'], 'higashi-jujo', ['akabane'], ['oji'], ['UP']);

  b.addNote(290, 86, '京浜東北線 1-4番線 (2-3番線 折返中線)', getLineColor('JK'));
  const p1 = b.addPlatform({ id: 'JK_1', label: '1番線 (南行 本線)', lineIds: ['JK'], directions: jkSouth, y: 132, isTurnback: false, isThroughTrack: true });
  const p2 = b.addPlatform({ id: 'JK_2', label: '2番線 (南行・折返中線)', lineIds: ['JK'], directions: ['DOWN', 'UP'], y: 192, isTurnback: true, isThroughTrack: false });
  const p3 = b.addPlatform({ id: 'JK_3', label: '3番線 (北行・折返中線)', lineIds: ['JK'], directions: ['UP', 'DOWN'], y: 252, isTurnback: true, isThroughTrack: false });
  const p4 = b.addPlatform({ id: 'JK_4', label: '4番線 (北行 本線)', lineIds: ['JK'], directions: jkNorth, y: 312, isTurnback: false, isThroughTrack: true });

  b.addCrossover('T_HJ_W', 132, 192, 165, 235, 'JK');
  b.addCrossover('T_HJ_MID', 192, 252, 855, 920, 'JK', { doubleScissor: true });
  b.addCrossover('T_HJ_E', 252, 312, 165, 235, 'JK');
  b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p2, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p3, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(p4, { flowLeftToRight: false });

  return b.finalize();
}

function buildKamataLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('kamata', true, ctx);
  const jkSouth = resolveFlowDirs(['JK'], 'kamata', [], ['omori'], ['DOWN']);
  const jkNorth = resolveFlowDirs(['JK'], 'kamata', ['omori'], [], ['UP']);

  b.addNote(290, 82, '京浜東北線 1-4番線 (2-3 折返中線・蒲田電留線連絡)', getLineColor('JK'));
  const p1 = b.addPlatform({ id: 'JK_1', label: '1番線 (南行 本線)', lineIds: ['JK'], directions: jkSouth, y: 124, isTurnback: false, isThroughTrack: true });
  const p2 = b.addPlatform({ id: 'JK_2', label: '2番線 (折返中線)', lineIds: ['JK'], directions: ['DOWN', 'UP'], y: 184, isTurnback: true, isThroughTrack: false, isDepotLink: true });
  const p3 = b.addPlatform({ id: 'JK_3', label: '3番線 (折返中線)', lineIds: ['JK'], directions: ['UP', 'DOWN'], y: 244, isTurnback: true, isThroughTrack: false, isDepotLink: true });
  const p4 = b.addPlatform({ id: 'JK_4', label: '4番線 (北行 本線)', lineIds: ['JK'], directions: jkNorth, y: 304, isTurnback: false, isThroughTrack: true });

  b.addCrossover('T_KM_W', 124, 184, 165, 235, 'JK');
  b.addCrossover('T_KM_M', 184, 244, 855, 920, 'JK', { doubleScissor: true });
  b.addCrossover('T_KM_E', 244, 304, 165, 235, 'JK');
  b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p2, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p3, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(p4, { flowLeftToRight: false });

  b.addDepotLink('depot-kamata', 960, 368, { x: 810, y: 304, lineId: 'JK' });
  return b.finalize();
}

function buildOkuLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('oku', true, ctx);
  const jtSouth = resolveFlowDirs(['JT'], 'oku', ['ueno'], ['akabane'], ['DOWN']);
  const jtNorth = resolveFlowDirs(['JT'], 'oku', ['akabane'], ['ueno'], ['UP']);

  b.addNote(290, 96, '東北本線 (上野東京ライン) 1-2番線 ＋ 尾久車両センター入出区線', getLineColor('JT'));
  const p1 = b.addPlatform({ id: 'JT_1', label: '1番線 (南行 上野・東京方面)', lineIds: ['JT'], directions: jtSouth, y: 146, isTurnback: false, isThroughTrack: true });
  const p2 = b.addPlatform({ id: 'JT_2', label: '2番線 (北行 大宮方面)', lineIds: ['JT'], directions: jtNorth, y: 206, isTurnback: false, isThroughTrack: true });
  const s1 = b.addPlatform({ id: 'DEP_IN', label: '車両センター入区線', lineIds: ['JT'], directions: ['DOWN', 'UP'], y: 280, x: 350, width: 420, isTurnback: true, isThroughTrack: false, isDepotLink: true });
  const s2 = b.addPlatform({ id: 'DEP_OUT', label: '車両センター出区線', lineIds: ['JT'], directions: ['DOWN', 'UP'], y: 332, x: 350, width: 420, isTurnback: true, isThroughTrack: false, isDepotLink: true });

  b.addCrossover('T_OK_DEP', 206, 280, 175, 250, 'JT');
  b.addCrossover('T_OK_OUT', 280, 332, 830, 895, 'JT');
  b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p2, { flowLeftToRight: false });
  b.addStandardPlatformInterlocking(s1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(s2, { flowLeftToRight: false });

  b.addDepotLink('depot-oku', 955, 332, { x: 770, y: 332, lineId: 'JT' });
  return b.finalize();
}

function buildShinKibaLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('shin-kiba', true, ctx);
  const jeEast = resolveFlowDirs(['JE'], 'shin-kiba', ['kasai-rinkai-koen'], ['shiomi'], ['DOWN']);
  const jeWest = resolveFlowDirs(['JE'], 'shin-kiba', ['shiomi'], ['kasai-rinkai-koen'], ['UP']);

  b.addNote(290, 96, '京葉線 1-2番線 ＋ 中線折返設備', getLineColor('JE'));
  const p1 = b.addPlatform({ id: 'JE_1', label: '1番線 (下り 蘇我方面)', lineIds: ['JE'], directions: jeEast, y: 148, isTurnback: true, isThroughTrack: true });
  const mid = b.addPlatform({ id: 'JE_M', label: '中線 (折返・留置)', lineIds: ['JE'], directions: ['DOWN', 'UP'], y: 220, x: 330, width: 440, isTurnback: true, isThroughTrack: false });
  const p2 = b.addPlatform({ id: 'JE_2', label: '2番線 (上り 東京方面)', lineIds: ['JE'], directions: jeWest, y: 292, isTurnback: true, isThroughTrack: true });

  b.addCrossover('T_SK_W', 148, 220, 175, 250, 'JE');
  b.addCrossover('T_SK_E', 220, 292, 850, 920, 'JE', { doubleScissor: true });
  b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(mid, { flowLeftToRight: true });
  b.addStandardPlatformInterlocking(p2, { flowLeftToRight: false });

  return b.finalize();
}

/**
 * 蛇窪信号場 (Hebikubo Signal Junction):
 * Authentic diamond crossing (平面交差) where the Yokosuka Line (`JO`, shinagawa<->nishi-oi)
 * merges with the Shonan-Shinjuku Line / Osaki Branch (`JS`, osaki<->nishi-oi).
 *
 * Crossing geometry:
 * - East/North side (2+2 tracks):
 *   JO-DN (y=118) -> merges to merged DN (y=158)
 *   JO-UP (y=182) <- diverges from merged UP (y=282) [CROSSES JS-DN!]
 *   JS-DN (y=258) -> merges to merged DN (y=158)     [CROSSES JO-UP!]
 *   JS-UP (y=322) <- diverges from merged UP (y=282)
 * - West/South side (shared 2 tracks toward `nishi-oi`):
 *   merged DN (y=158), merged UP (y=282)
 */
function buildHebikuboLayout(ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder('hebikubo-jn', true, ctx);

  const joDnDir = resolveLineFlowDirection('JO', 'hebikubo-jn', ['nishi-oi'], ['shinagawa']) ?? 'DOWN';
  const joUpDir = resolveLineFlowDirection('JO', 'hebikubo-jn', ['shinagawa'], ['nishi-oi']) ?? 'UP';
  const jsDnDir = resolveLineFlowDirection('JS', 'hebikubo-jn', ['nishi-oi'], ['osaki']) ?? 'DOWN';
  const jsUpDir = resolveLineFlowDirection('JS', 'hebikubo-jn', ['osaki'], ['nishi-oi']) ?? 'UP';

  b.addNote(250, 48, '蛇窪信号場 — JO (横須賀線) / JS (湘南新宿ライン) 平面交差・合流点', '#f59e0b');
  b.addNote(70, 98, '← 西大井 (JO/JS共用)', '#94a3b8');
  b.addNote(860, 98, '品川 (JO) →', getLineColor('JO'));
  b.addNote(860, 355, '大崎 (JS) →', getLineColor('JS'));
  b.addNote(465, 224, '平面交差 (X)', '#ef4444');

  // Four interlocking track circuits (drawn with custom diamond-crossing SVG throat below)
  const joDn = b.addPlatform({
    id: 'JO_DN',
    label: 'JO下り本線 (品川→西大井)',
    lineIds: ['JO'],
    directions: [joDnDir],
    y: 118,
    x: 560,
    width: 280,
    lengthM: 310,
    isTurnback: false,
    isThroughTrack: true,
    baseSpeedLimitKmh: 95,
    drawTrackLine: false,
  });
  const joUp = b.addPlatform({
    id: 'JO_UP',
    label: 'JO上り本線 (西大井→品川)',
    lineIds: ['JO'],
    directions: [joUpDir],
    y: 182,
    x: 560,
    width: 280,
    lengthM: 310,
    isTurnback: false,
    isThroughTrack: true,
    baseSpeedLimitKmh: 85,
    drawTrackLine: false,
  });
  const jsDn = b.addPlatform({
    id: 'JS_DN',
    label: 'JS下り本線 (大崎→西大井)',
    lineIds: ['JS'],
    directions: [jsDnDir],
    y: 258,
    x: 560,
    width: 280,
    lengthM: 310,
    isTurnback: false,
    isThroughTrack: true,
    baseSpeedLimitKmh: 75,
    drawTrackLine: false,
  });
  const jsUp = b.addPlatform({
    id: 'JS_UP',
    label: 'JS上り本線 (西大井→大崎)',
    lineIds: ['JS'],
    directions: [jsUpDir],
    y: 322,
    x: 560,
    width: 280,
    lengthM: 310,
    isTurnback: false,
    isThroughTrack: true,
    baseSpeedLimitKmh: 90,
    drawTrackLine: false,
  });

  // Look up real adjacent corridor blocks
  const inJoDn = findBoundaryBlock(ctx.bindingsByPair, 'shinagawa', 'hebikubo-jn', 'JO', 'LAST');
  const outJoUp = findBoundaryBlock(ctx.bindingsByPair, 'hebikubo-jn', 'shinagawa', 'JO', 'FIRST');
  const inJsDn = findBoundaryBlock(ctx.bindingsByPair, 'osaki', 'hebikubo-jn', 'JS', 'LAST');
  const outJsUp = findBoundaryBlock(ctx.bindingsByPair, 'hebikubo-jn', 'osaki', 'JS', 'FIRST');
  const outMergeDn = findBoundaryBlock(ctx.bindingsByPair, 'hebikubo-jn', 'nishi-oi', 'JO', 'FIRST');
  const inMergeUp = findBoundaryBlock(ctx.bindingsByPair, 'nishi-oi', 'hebikubo-jn', 'JO', 'LAST');

  // Shared west/south merged tracks toward nishi-oi
  b.addTrackPath('TRK_MERGED_DN', 'M 40 158 L 280 158', { blockId: outMergeDn ?? undefined, lineId: 'JO', label: '西大井方面 下り共用' });
  b.addTrackPath('TRK_MERGED_UP', 'M 40 282 L 280 282', { blockId: inMergeUp ?? undefined, lineId: 'JO', label: '西大井方面 上り共用' });

  // East/north separated double tracks (JO & JS)
  b.addTrackPath('TRK_JO_DN_E', 'M 560 118 L 1060 118', { blockId: joDn.blockId, lineId: 'JO' });
  b.addTrackPath('TRK_JO_UP_E', 'M 560 182 L 1060 182', { blockId: joUp.blockId, lineId: 'JO' });
  b.addTrackPath('TRK_JS_DN_E', 'M 560 258 L 1060 258', { blockId: jsDn.blockId, lineId: 'JS' });
  b.addTrackPath('TRK_JS_UP_E', 'M 560 322 L 1060 322', { blockId: jsUp.blockId, lineId: 'JS' });

  // Diamond crossing throat geometry (x = 280 .. 560)
  b.addTrackPath('TRK_THROAT_JO_DN', 'M 280 158 L 560 118', { blockId: joDn.blockId, lineId: 'JO' });
  b.addTrackPath('TRK_THROAT_JS_DN', 'M 280 158 L 560 258', { blockId: jsDn.blockId, lineId: 'JS' });
  b.addTrackPath('TRK_THROAT_JO_UP', 'M 280 282 L 560 182', { blockId: joUp.blockId, lineId: 'JO' });
  b.addTrackPath('TRK_THROAT_JS_UP', 'M 280 282 L 560 322', { blockId: jsUp.blockId, lineId: 'JS' });

  // Four interlocking turnouts at the merge/diverge throat
  b.addTurnout({
    id: 'T_JO_MERGE', label: '21号 (下り合流)',
    x1: 280, y1: 158, x2: 560, y2: 118, branchX: 560, branchY: 258,
    linkedBlockId: outMergeDn ?? undefined, drawBranch: false,
  });
  b.addTurnout({
    id: 'T_JS_MERGE', label: '22号 (JS下り進入)',
    x1: 560, y1: 258, x2: 430, y2: 212, branchX: 280, branchY: 158,
    linkedBlockId: jsDn.blockId, drawBranch: false,
  });
  b.addTurnout({
    id: 'T_JO_DIV', label: '23号 (上り分岐)',
    x1: 280, y1: 282, x2: 560, y2: 182, branchX: 560, branchY: 322,
    linkedBlockId: inMergeUp ?? undefined, drawBranch: false,
  });
  b.addTurnout({
    id: 'T_JS_DIV', label: '24号 (JS上り分岐)',
    x1: 280, y1: 282, x2: 560, y2: 322, branchX: 560, branchY: 182,
    linkedBlockId: jsUp.blockId, drawBranch: false,
  });

  // HOME & STARTER Signals
  b.addSignal({ id: 'SIG_H_JO_DN', label: '場内 JO下', kind: 'HOME', lineId: 'JO', direction: joDnDir, x: 895, y: 106, linkedPlatformId: 'JO_DN' });
  b.addSignal({ id: 'SIG_H_JS_DN', label: '場内 JS下', kind: 'HOME', lineId: 'JS', direction: jsDnDir, x: 895, y: 246, linkedPlatformId: 'JS_DN' });
  b.addSignal({ id: 'SIG_H_JO_UP', label: '場内 JO上', kind: 'HOME', lineId: 'JO', direction: joUpDir, x: 185, y: 268, linkedPlatformId: 'JO_UP' });
  b.addSignal({ id: 'SIG_H_JS_UP', label: '場内 JS上', kind: 'HOME', lineId: 'JS', direction: jsUpDir, x: 185, y: 300, linkedPlatformId: 'JS_UP' });

  b.addSignal({ id: 'SIG_S_JO_DN', label: '出発 JO下', kind: 'STARTER', lineId: 'JO', direction: joDnDir, x: 245, y: 144, linkedPlatformId: 'JO_DN' });
  b.addSignal({ id: 'SIG_S_JS_DN', label: '出発 JS下', kind: 'STARTER', lineId: 'JS', direction: jsDnDir, x: 245, y: 174, linkedPlatformId: 'JS_DN' });
  b.addSignal({ id: 'SIG_S_JO_UP', label: '出発 JO上', kind: 'STARTER', lineId: 'JO', direction: joUpDir, x: 865, y: 168, linkedPlatformId: 'JO_UP' });
  b.addSignal({ id: 'SIG_S_JS_UP', label: '出発 JS上', kind: 'STARTER', lineId: 'JS', direction: jsUpDir, x: 865, y: 308, linkedPlatformId: 'JS_UP' });

  const blocksFor = (...ids: Array<string | null>): string[] => ids.filter((x): x is string => Boolean(x));

  // Explicit Diamond Crossing HOME routes
  b.addRoute({
    id: 'R_JO_DN',
    label: 'JO下り (品川→西大井)',
    fromId: 'shinagawa',
    toId: 'nishi-oi',
    signalId: 'SIG_H_JO_DN',
    lineIds: ['JO'],
    direction: joDnDir,
    blockIds: blocksFor(inJoDn, joDn.blockId, outMergeDn),
    turnoutSettings: [{ turnoutId: 'T_JO_MERGE', position: 'NORMAL' }],
    isDiamondCrossing: true,
    crossingGroup: 'JO',
  });
  b.addRoute({
    id: 'R_JO_UP',
    label: 'JO上り (西大井→品川)',
    fromId: 'nishi-oi',
    toId: 'shinagawa',
    signalId: 'SIG_H_JO_UP',
    lineIds: ['JO'],
    direction: joUpDir,
    blockIds: blocksFor(inMergeUp, joUp.blockId, outJoUp),
    turnoutSettings: [{ turnoutId: 'T_JO_DIV', position: 'NORMAL' }],
    isDiamondCrossing: true,
    crossingGroup: 'JO',
  });
  b.addRoute({
    id: 'R_JS_DN',
    label: 'JS下り (大崎→西大井 平面交差)',
    fromId: 'osaki',
    toId: 'nishi-oi',
    signalId: 'SIG_H_JS_DN',
    lineIds: ['JS'],
    direction: jsDnDir,
    blockIds: blocksFor(inJsDn, jsDn.blockId, outMergeDn),
    turnoutSettings: [
      { turnoutId: 'T_JO_MERGE', position: 'REVERSE' },
      { turnoutId: 'T_JS_MERGE', position: 'REVERSE' },
    ],
    isDiamondCrossing: true,
    crossingGroup: 'JS',
  });
  b.addRoute({
    id: 'R_JS_UP',
    label: 'JS上り (西大井→大崎)',
    fromId: 'nishi-oi',
    toId: 'osaki',
    signalId: 'SIG_H_JS_UP',
    lineIds: ['JS'],
    direction: jsUpDir,
    blockIds: blocksFor(inMergeUp, jsUp.blockId, outJsUp),
    turnoutSettings: [
      { turnoutId: 'T_JO_DIV', position: 'REVERSE' },
      { turnoutId: 'T_JS_DIV', position: 'NORMAL' },
    ],
    isDiamondCrossing: true,
    crossingGroup: 'JS',
  });

  // Departure STARTER routes
  b.addRoute({
    id: 'RS_JO_DN',
    label: 'JO下り出発 (西大井方面)',
    fromId: 'JO_DN',
    toId: 'nishi-oi',
    signalId: 'SIG_S_JO_DN',
    lineIds: ['JO'],
    direction: joDnDir,
    blockIds: blocksFor(joDn.blockId, outMergeDn),
    turnoutSettings: [{ turnoutId: 'T_JO_MERGE', position: 'NORMAL' }],
    isDiamondCrossing: true,
    crossingGroup: 'JO',
  });
  b.addRoute({
    id: 'RS_JS_DN',
    label: 'JS下り出発 (西大井方面)',
    fromId: 'JS_DN',
    toId: 'nishi-oi',
    signalId: 'SIG_S_JS_DN',
    lineIds: ['JS'],
    direction: jsDnDir,
    blockIds: blocksFor(jsDn.blockId, outMergeDn),
    turnoutSettings: [
      { turnoutId: 'T_JO_MERGE', position: 'REVERSE' },
      { turnoutId: 'T_JS_MERGE', position: 'REVERSE' },
    ],
    isDiamondCrossing: true,
    crossingGroup: 'JS',
  });
  b.addRoute({
    id: 'RS_JO_UP',
    label: 'JO上り出発 (品川方面)',
    fromId: 'JO_UP',
    toId: 'shinagawa',
    signalId: 'SIG_S_JO_UP',
    lineIds: ['JO'],
    direction: joUpDir,
    blockIds: blocksFor(joUp.blockId, outJoUp),
    turnoutSettings: [{ turnoutId: 'T_JO_DIV', position: 'NORMAL' }],
    isDiamondCrossing: true,
    crossingGroup: 'JO',
  });
  b.addRoute({
    id: 'RS_JS_UP',
    label: 'JS上り出発 (大崎方面)',
    fromId: 'JS_UP',
    toId: 'osaki',
    signalId: 'SIG_S_JS_UP',
    lineIds: ['JS'],
    direction: jsUpDir,
    blockIds: blocksFor(jsUp.blockId, outJsUp),
    turnoutSettings: [
      { turnoutId: 'T_JO_DIV', position: 'REVERSE' },
      { turnoutId: 'T_JS_DIV', position: 'NORMAL' },
    ],
    isDiamondCrossing: true,
    crossingGroup: 'JS',
  });

  // Explicit flat diamond crossing mutual exclusion between JO_UP and JS_DN (plus merges via finalize)
  b.addExplicitConflict('R_JO_UP', 'R_JS_DN');
  b.addExplicitConflict('R_JO_UP', 'RS_JS_DN');
  b.addExplicitConflict('RS_JO_UP', 'R_JS_DN');
  b.addExplicitConflict('RS_JO_UP', 'RS_JS_DN');
  b.addExplicitConflict('R_JO_DN', 'R_JS_DN');
  b.addExplicitConflict('R_JO_UP', 'R_JS_UP');

  return b.finalize();
}

function buildMajorHubLayout(stationId: string, ctx: LayoutContext): StationLayout {
  switch (stationId) {
    case 'tokyo': return buildTokyoLayout(ctx);
    case 'shinjuku': return buildShinjukuLayout(ctx);
    case 'shinagawa': return buildShinagawaLayout(ctx);
    case 'ueno': return buildUenoLayout(ctx);
    case 'ikebukuro': return buildIkebukuroLayout(ctx);
    case 'osaki': return buildOsakiLayout(ctx);
    case 'akabane': return buildAkabaneLayout(ctx);
    case 'ochanomizu': return buildOchanomizuLayout(ctx);
    case 'nakano': return buildNakanoLayout(ctx);
    case 'kinshicho': return buildKinshichoLayout(ctx);
    case 'higashi-jujo': return buildHigashiJujoLayout(ctx);
    case 'kamata': return buildKamataLayout(ctx);
    case 'oku': return buildOkuLayout(ctx);
    case 'shin-kiba': return buildShinKibaLayout(ctx);
    case 'hebikubo-jn': return buildHebikuboLayout(ctx);
    default: return buildStandardStationLayout(stationId, ctx);
  }
}

// ============================================================================
// 6. Auto-Generated Layouts for the Remaining 63 Stations
// ============================================================================

interface TrackPairGroup {
  groupKey: string;
  lineIds: LineId[];
  dirPairA: DirectionId[];
  dirPairB: DirectionId[];
  labelA: string;
  labelB: string;
}

function buildStationTrackGroups(stationId: string): TrackPairGroup[] {
  const map = new Map<string, LineId[]>();
  for (const line of LINE_LIST) {
    if (!line.stations.includes(stationId)) continue;
    const key = getPhysicalTrackGroupKey(line.id, stationId);
    const arr = map.get(key) ?? [];
    addUniqueLine(arr, line.id);
    map.set(key, arr);
  }

  const groups: TrackPairGroup[] = [];
  for (const [groupKey, lineIds] of map.entries()) {
    const refLine = LINES[lineIds[0]];
    const [dA, dB] = refLine.directions;
    const idx = refLine.stations.indexOf(stationId);
    const n = refLine.stations.length;
    const prevId = refLine.isLoop
      ? refLine.stations[(idx - 1 + n) % n]
      : idx > 0 ? refLine.stations[idx - 1] : null;
    const nextId = refLine.isLoop
      ? refLine.stations[(idx + 1) % n]
      : idx < n - 1 ? refLine.stations[idx + 1] : null;

    const toNext = nextId ? [nextId] : [];
    const fromPrev = prevId ? [prevId] : [];
    const toPrev = prevId ? [prevId] : [];
    const fromNext = nextId ? [nextId] : [];

    const dirsA = resolveFlowDirs(lineIds, stationId, toNext, fromPrev, [dA]);
    const dirsB = resolveFlowDirs(lineIds, stationId, toPrev, fromNext, [dB]);

    const namePrefix = lineIds.map((id) => LINES[id].shortName).join('・');
    const lblA = refLine.isLoop ? '外回り' : '下り';
    const lblB = refLine.isLoop ? '内回り' : '上り';
    groups.push({
      groupKey,
      lineIds,
      dirPairA: dirsA,
      dirPairB: dirsB,
      labelA: `${namePrefix} ${lblA}`,
      labelB: `${namePrefix} ${lblB}`,
    });
  }
  return groups;
}

function buildStandardStationLayout(stationId: string, ctx: LayoutContext): StationLayout {
  const b = new StationLayoutBuilder(stationId, false, ctx);
  const st = STATIONS[stationId];

  // Special case 1: Kasai-Rinkai-Koen (JE middle passing / overtake track)
  if (stationId === 'kasai-rinkai-koen') {
    const jeDown = resolveFlowDirs(['JE'], stationId, [], ['shin-kiba'], ['DOWN']);
    const jeUp = resolveFlowDirs(['JE'], stationId, ['shin-kiba'], [], ['UP']);
    b.addNote(290, 96, '京葉線 葛西臨海公園 (2番線 通過・待避中線)', getLineColor('JE'));
    const p1 = b.addPlatform({ id: 'JE_1', label: '1番線 (下り 蘇我方面)', lineIds: ['JE'], directions: jeDown, y: 150, isTurnback: false, isThroughTrack: true });
    const p2 = b.addPlatform({ id: 'JE_2', label: '2番線 (中線・通過/待避)', lineIds: ['JE'], directions: ['DOWN', 'UP'], y: 222, isTurnback: true, isThroughTrack: true, baseSpeedLimitKmh: 100 });
    const p3 = b.addPlatform({ id: 'JE_3', label: '3番線 (上り 東京方面)', lineIds: ['JE'], directions: jeUp, y: 294, isTurnback: false, isThroughTrack: true });
    b.addCrossover('T_KR_W1', 150, 222, 165, 240, 'JE');
    b.addCrossover('T_KR_E1', 150, 222, 855, 925, 'JE');
    b.addCrossover('T_KR_W2', 222, 294, 165, 240, 'JE');
    b.addCrossover('T_KR_E2', 222, 294, 855, 925, 'JE');
    b.addStandardPlatformInterlocking(p1, { flowLeftToRight: true });
    b.addStandardPlatformInterlocking(p2, { flowLeftToRight: true });
    b.addStandardPlatformInterlocking(p3, { flowLeftToRight: false });
    return b.finalize();
  }

  // Special case 2: Ryogoku (JB 1-2 + historic stub track 3)
  if (stationId === 'ryogoku') {
    const jbDown = resolveFlowDirs(['JB'], stationId, ['kinshicho'], ['asakusabashi'], ['DOWN']);
    const jbUp = resolveFlowDirs(['JB'], stationId, ['asakusabashi'], ['kinshicho'], ['UP']);
    b.addNote(290, 96, '総武各駅停車 両国 (3番線 臨時/折返ホーム)', getLineColor('JB'));
    const p1 = b.addPlatform({ id: 'JB_1', label: '1番線 (西行)', lineIds: ['JB'], directions: jbUp, y: 150, isTurnback: true, isThroughTrack: true });
    const p2 = b.addPlatform({ id: 'JB_2', label: '2番線 (東行)', lineIds: ['JB'], directions: jbDown, y: 220, isTurnback: true, isThroughTrack: true });
    const p3 = b.addPlatform({
      id: 'JB_3',
      label: '3番線 (臨時・折返)',
      lineIds: ['JB'],
      directions: ['UP', 'DOWN'],
      entryAllowedLineDirs: [{ lineId: 'JB', direction: jbUp[0] ?? 'UP' }],
      exitAllowedLineDirs: [{ lineId: 'JB', direction: jbDown[0] ?? 'DOWN' }],
      y: 294,
      x: 320,
      width: 460,
      stubSide: 'LEFT',
      isTurnback: true,
      isThroughTrack: false,
    });
    b.addCrossover('T_RG_3', 220, 294, 845, 910, 'JB');
    b.addStandardPlatformInterlocking(p1, { flowLeftToRight: false });
    b.addStandardPlatformInterlocking(p2, { flowLeftToRight: true });
    b.addStandardPlatformInterlocking(p3, { flowLeftToRight: false, stubSide: 'LEFT' });
    return b.finalize();
  }

  const groups = buildStationTrackGroups(stationId);
  const totalTracks =
    groups.length * 2 +
    (stationId === 'itabashi' || stationId === 'tamachi' ? 1 : 0);

  if (totalTracks === 0) {
    // Defensive guard if a station has no line reference
    const p1 = b.addPlatform({ id: 'T1', label: '1番線', lineIds: ['JY'], directions: ['CW'], y: 220, isTurnback: false, isThroughTrack: true });
    b.addStandardPlatformInterlocking(p1);
    return b.finalize();
  }

  const spacing = totalTracks <= 2 ? 96 : totalTracks <= 4 ? 66 : totalTracks <= 6 ? 48 : 38;
  const groupGap = groups.length > 1 ? 18 : 0;
  const totalHeight = (totalTracks - 1) * spacing + (groups.length - 1) * groupGap;
  let curY = Math.max(54, Math.round((VIEWBOX_H - totalHeight) / 2));

  let trackNum = 1;
  const canTurnback = st?.canTurnbackLines ?? [];

  groups.forEach((grp, gIdx) => {
    const primaryLine = grp.lineIds[0];
    if (gIdx > 0) curY += groupGap;
    b.addNote(290, Math.max(22, curY - 24), `${grp.lineIds.map((l) => LINES[l].shortName).join('・')}線`, getLineColor(primaryLine));

    const groupTurnback = grp.lineIds.some((lid) => canTurnback.includes(lid));
    const pA = b.addPlatform({
      id: `${grp.groupKey}_${trackNum}`,
      label: `${trackNum}番線 (${grp.labelA})`,
      lineIds: grp.lineIds,
      directions: grp.dirPairA,
      y: curY,
      isTurnback: groupTurnback,
      isThroughTrack: true,
    });
    const yA = curY;
    trackNum += 1;
    curY += spacing;

    const pB = b.addPlatform({
      id: `${grp.groupKey}_${trackNum}`,
      label: `${trackNum}番線 (${grp.labelB})`,
      lineIds: grp.lineIds,
      directions: grp.dirPairB,
      y: curY,
      isTurnback: groupTurnback,
      isThroughTrack: true,
    });
    const yB = curY;
    trackNum += 1;
    curY += spacing;

    if (groupTurnback) {
      b.addCrossover(`T_${grp.groupKey}_TB`, yA, yB, 175, 240, primaryLine, { doubleScissor: false });
    }
    b.addStandardPlatformInterlocking(pA, { flowLeftToRight: true });
    b.addStandardPlatformInterlocking(pB, { flowLeftToRight: false });
  });

  // Tabata: JY/JK directional crossover turnouts
  if (stationId === 'tabata' && b.platforms.length >= 4) {
    b.addCrossover('T_TB_JYJK_1', b.platforms[0].y, b.platforms[2].y, 145, 225, 'JK');
    b.addCrossover('T_TB_JYJK_2', b.platforms[1].y, b.platforms[3].y, 865, 945, 'JY');
    b.addNote(145, b.platforms[0].y - 10, '山手・京浜東北 渡り線', getLineColor('JK'));
  }

  // Itabashi: depot-itabashi siding link
  if (stationId === 'itabashi') {
    const siding = b.addPlatform({
      id: 'JA_DEP',
      label: '電留連絡線 (板橋電留線)',
      lineIds: ['JA'],
      directions: ['UP', 'DOWN'],
      y: Math.min(VIEWBOX_H - 42, curY + 8),
      x: 340,
      width: 420,
      isTurnback: true,
      isThroughTrack: false,
      isDepotLink: true,
    });
    b.addCrossover('T_IT_DEP', b.platforms[1]?.y ?? curY - spacing, siding.y, 830, 895, 'JA');
    b.addStandardPlatformInterlocking(siding, { flowLeftToRight: true });
    b.addDepotLink('depot-itabashi', 955, siding.y, { x: 760, y: siding.y, lineId: 'JA' });
  }

  // Tamachi: depot-tamachi siding link
  if (stationId === 'tamachi') {
    const siding = b.addPlatform({
      id: 'TM_DEP',
      label: '電留連絡線 (田町車両センター)',
      lineIds: ['JY', 'JK'],
      directions: ['CW', 'CCW', 'UP', 'DOWN'],
      allowedLineDirs: [
        { lineId: 'JY', direction: 'CW' },
        { lineId: 'JY', direction: 'CCW' },
        { lineId: 'JK', direction: 'UP' },
        { lineId: 'JK', direction: 'DOWN' },
      ],
      y: Math.min(VIEWBOX_H - 42, curY + 8),
      x: 340,
      width: 420,
      isTurnback: true,
      isThroughTrack: false,
      isDepotLink: true,
    });
    const prevY = b.platforms[b.platforms.length - 2]?.y ?? curY - spacing;
    b.addCrossover('T_TM_DEP', prevY, siding.y, 830, 895, 'JK');
    b.addStandardPlatformInterlocking(siding, { flowLeftToRight: true });
    b.addDepotLink('depot-tamachi', 955, siding.y, { x: 760, y: siding.y, lineId: 'JK' });
  }

  return b.finalize();
}

// ============================================================================
// 7. Network Assembly: buildTrackNetwork()
// ============================================================================

/**
 * Constructs a completely fresh `TrackNetwork` containing:
 * - Inter-station `BlockSection` chains (2–7 blocks per segment, ~350m each) with shared physical corridors
 * - Platform `BlockSection` track circuits for every `PlatformTrack` across all 78 stations/junctions
 * - Symmetric directed graph links (`prevBlockIds` / `nextBlockIds`)
 * - 15 bespoke major interlocking `StationLayout`s + 63 auto-generated `StationLayout`s (`1100 x 440`)
 * - All 8 `DEPOTS` initialized with `initialSpareCount`
 * - `junctionPriority` (`hebikubo-jn: 'FIFO'`) and `sectionKeys` for UI/incident selection
 */
export function buildTrackNetwork(): TrackNetwork {
  const blocks: Record<string, BlockSection> = {};
  const blockOrder: string[] = [];
  const corridorBlocks: Record<string, string[]> = {};
  const sectionKeys: SectionKeyEntry[] = [];
  const seenSectionKeys = new Set<string>();

  const bindingsByCorridor = new Map<string, CorridorBinding>();
  const bindingsByStation = new Map<string, CorridorBinding[]>();
  const bindingsByPair = new Map<string, CorridorBinding[]>();

  const registerStationBinding = (stationId: string, binding: CorridorBinding): void => {
    const arr = bindingsByStation.get(stationId) ?? [];
    if (!arr.includes(binding)) {
      arr.push(binding);
      bindingsByStation.set(stationId, arr);
    }
  };

  // --- Phase 1: Inter-station BlockSection chains (with shared physical corridors) ---
  for (const line of LINE_LIST) {
    const stations = line.stations;
    const n = stations.length;
    if (n < 2) continue;

    // Build sectionKeys once per adjacent station pair along canonical array direction
    const segCount = line.isLoop ? n : n - 1;
    for (let i = 0; i < segCount; i += 1) {
      const a = stations[i];
      const b = stations[(i + 1) % n];
      const secKey = `${line.id}:${a}:${b}`;
      if (!seenSectionKeys.has(secKey)) {
        seenSectionKeys.add(secKey);
        const nameA = STATIONS[a]?.nameJa ?? a;
        const nameB = STATIONS[b]?.nameJa ?? b;
        sectionKeys.push({
          key: secKey,
          lineId: line.id,
          fromStationId: a,
          toStationId: b,
          label: `${line.shortName} ${nameA}〜${nameB}`,
        });
      }
    }

    // Create directed corridors for both directions of the line
    const dirSpecs: Array<{ direction: DirectionId; forward: boolean }> = line.isLoop
      ? [
          { direction: 'CW', forward: true },
          { direction: 'CCW', forward: false },
        ]
      : [
          { direction: 'DOWN', forward: true },
          { direction: 'UP', forward: false },
        ];

    for (const { direction, forward } of dirSpecs) {
      for (let step = 0; step < segCount; step += 1) {
        const fromId = forward ? stations[step] : stations[(step + 1) % n];
        const toId = forward ? stations[(step + 1) % n] : stations[step];
        const resolved = resolveCorridor(line.id, fromId, toId, direction);
        const existingBinding = bindingsByCorridor.get(resolved.corridorId);

        if (existingBinding) {
          existingBinding.lineDirMap.set(line.id, direction);
          // Expand speed limit to highest authorized line speed on shared physical track
          const segMeta = findSegmentMeta(line, fromId, toId);
          const candidateSpeed = segMeta?.maxSpeedKmh ?? line.maxSpeedKmh;
          for (const bid of existingBinding.blockIds) {
            const blk = blocks[bid];
            if (!blk) continue;
            addUniqueLine(blk.lineIds, line.id);
            if (candidateSpeed > blk.baseSpeedLimitKmh) {
              blk.baseSpeedLimitKmh = candidateSpeed;
              blk.atcLimitKmh = candidateSpeed;
            }
            if (segMeta?.isBridgeWindProne) {
              blk.isWindProne = true;
            }
          }
          continue;
        }

        const segMeta = findSegmentMeta(line, fromId, toId);
        const distanceM = segMeta?.distanceM ?? estimateDistanceM(fromId, toId);
        const blockCount = computeBlockCount(distanceM);
        const eachLenM = Math.round((distanceM / blockCount) * 10) / 10;
        const speedKmh = segMeta?.maxSpeedKmh ?? line.maxSpeedKmh;
        const isWindProne = Boolean(segMeta?.isBridgeWindProne);

        const stA = STATIONS[fromId];
        const stB = STATIONS[toId];
        const rawX1 = stA?.x ?? 0;
        const rawY1 = stA?.y ?? 0;
        const rawX2 = stB?.x ?? 0;
        const rawY2 = stB?.y ?? 0;
        const { sx, sy, ex, ey } = offsetTrackEndpoints(rawX1, rawY1, rawX2, rawY2, TRACK_LEFT_OFFSET_PX);

        const createdIds: string[] = [];
        for (let k = 0; k < blockCount; k += 1) {
          const id = `${resolved.corridorId}:B${k}`;
          const startProgress = k / blockCount;
          const endProgress = (k + 1) / blockCount;
          const blk: BlockSection = {
            id,
            corridorId: resolved.corridorId,
            lineIds: [...resolved.lineIds],
            fromStationId: fromId,
            toStationId: toId,
            direction: resolved.canonicalDirection,
            orderIndex: k,
            lengthM: k === blockCount - 1 ? round2(distanceM - eachLenM * (blockCount - 1)) : eachLenM,
            baseSpeedLimitKmh: speedKmh,
            tsrSpeedKmh: null,
            suspended: false,
            signalFailed: false,
            occupiedByTrainIds: [],
            aspect: 'G',
            atcLimitKmh: speedKmh,
            nextBlockIds: [],
            prevBlockIds: [],
            startProgress,
            endProgress,
            startX: round2(sx + (ex - sx) * startProgress),
            startY: round2(sy + (ey - sy) * startProgress),
            endX: round2(sx + (ex - sx) * endProgress),
            endY: round2(sy + (ey - sy) * endProgress),
            isWindProne,
          };
          blocks[id] = blk;
          blockOrder.push(id);
          createdIds.push(id);
        }

        // Link sequential blocks inside this corridor
        for (let k = 0; k < createdIds.length - 1; k += 1) {
          addUnique(blocks[createdIds[k]].nextBlockIds, createdIds[k + 1]);
          addUnique(blocks[createdIds[k + 1]].prevBlockIds, createdIds[k]);
        }

        corridorBlocks[resolved.corridorId] = createdIds;

        const binding: CorridorBinding = {
          corridorId: resolved.corridorId,
          fromStationId: fromId,
          toStationId: toId,
          lineDirMap: new Map<LineId, DirectionId>([[line.id, direction]]),
          blockIds: createdIds,
        };
        bindingsByCorridor.set(resolved.corridorId, binding);
        registerStationBinding(fromId, binding);
        registerStationBinding(toId, binding);

        const pairKey = `${fromId}->${toId}`;
        const pairList = bindingsByPair.get(pairKey) ?? [];
        pairList.push(binding);
        bindingsByPair.set(pairKey, pairList);
      }
    }
  }

  // --- Phase 2: Build all 78 StationLayouts (15 major hubs + 63 standard stations) ---
  const stationLayouts: Record<string, StationLayout> = {};
  const platformAllowedLineDirs = new Map<string, Set<string>>();
  const platformEntryAllowedLineDirs = new Map<string, Set<string>>();
  const platformExitAllowedLineDirs = new Map<string, Set<string>>();
  const allStationIds = Object.keys(STATIONS);
  for (const stationId of allStationIds) {
    const ctx: LayoutContext = {
      blocks,
      stationBindings: bindingsByStation.get(stationId) ?? [],
      bindingsByPair,
      platformAllowedLineDirs,
      platformEntryAllowedLineDirs,
      platformExitAllowedLineDirs,
    };
    const isHub = MAJOR_HUB_IDS_SET.has(stationId);
    const layout = isHub
      ? buildMajorHubLayout(stationId, ctx)
      : buildStandardStationLayout(stationId, ctx);
    stationLayouts[stationId] = layout;

    for (const p of layout.platforms) {
      if (blocks[p.blockId] && !blockOrder.includes(p.blockId)) {
        blockOrder.push(p.blockId);
      }
    }
  }

  // --- Phase 3: Wire directed edges between inter-station corridors & platform blocks ---
  const connectPair = (prevId: string, nextId: string): void => {
    const prevBlk = blocks[prevId];
    const nextBlk = blocks[nextId];
    if (!prevBlk || !nextBlk) return;
    addUnique(prevBlk.nextBlockIds, nextId);
    addUnique(nextBlk.prevBlockIds, prevId);
  };

  const platformAccepts = (
    p: PlatformTrack,
    lid: LineId,
    dir: DirectionId,
    kind: 'ENTRY' | 'EXIT',
  ): boolean => {
    if (kind === 'ENTRY') {
      const exactEntry =
        platformEntryAllowedLineDirs.get(p.blockId) ?? platformAllowedLineDirs.get(p.blockId);
      if (exactEntry) {
        return exactEntry.has(`${lid}:${dir}`);
      }
      return p.lineIds.includes(lid) && p.directions.includes(dir);
    }
    const exactExit = platformExitAllowedLineDirs.get(p.blockId);
    if (exactExit) {
      return exactExit.has(`${lid}:${dir}`);
    }
    // Allow reverse turnback departure on turnback platforms unless explicitly restricted by exitAllowedLineDirs
    if (p.isTurnback) {
      return p.lineIds.includes(lid);
    }
    const exactAll = platformAllowedLineDirs.get(p.blockId);
    if (exactAll) {
      return exactAll.has(`${lid}:${dir}`);
    }
    return p.lineIds.includes(lid) && p.directions.includes(dir);
  };

  for (const binding of bindingsByCorridor.values()) {
    if (binding.blockIds.length === 0) continue;
    const firstBlkId = binding.blockIds[0];
    const lastBlkId = binding.blockIds[binding.blockIds.length - 1];

    // Connect departing platforms at `fromStationId` -> `firstBlkId`
    const fromLayout = stationLayouts[binding.fromStationId];
    if (fromLayout) {
      let matchedAny = false;
      for (const [lid, dir] of binding.lineDirMap.entries()) {
        const strict = fromLayout.platforms.filter((p) => platformAccepts(p, lid, dir, 'EXIT'));
        const candidates =
          strict.length > 0
            ? strict
            : fromLayout.platforms.filter(
                (p) => p.lineIds.includes(lid) && p.isTurnback && !platformExitAllowedLineDirs.has(p.blockId),
              );
        const finalList =
          candidates.length > 0
            ? candidates
            : fromLayout.platforms.filter(
                (p) => p.lineIds.includes(lid) && !platformExitAllowedLineDirs.has(p.blockId),
              );
        for (const p of finalList) {
          connectPair(p.blockId, firstBlkId);
          matchedAny = true;
        }
      }
      if (!matchedAny && fromLayout.platforms.length > 0) {
        const fallback = fromLayout.platforms.find((p) => !platformExitAllowedLineDirs.has(p.blockId)) ?? fromLayout.platforms[0];
        connectPair(fallback.blockId, firstBlkId);
      }
    }

    // Connect `lastBlkId` -> arriving platforms at `toStationId`
    const toLayout = stationLayouts[binding.toStationId];
    if (toLayout) {
      let matchedAny = false;
      for (const [lid, dir] of binding.lineDirMap.entries()) {
        const strict = toLayout.platforms.filter((p) => platformAccepts(p, lid, dir, 'ENTRY'));
        const candidates =
          strict.length > 0
            ? strict
            : toLayout.platforms.filter(
                (p) => p.lineIds.includes(lid) && p.isTurnback && !platformEntryAllowedLineDirs.has(p.blockId),
              );
        const finalList =
          candidates.length > 0
            ? candidates
            : toLayout.platforms.filter(
                (p) => p.lineIds.includes(lid) && !platformEntryAllowedLineDirs.has(p.blockId),
              );
        for (const p of finalList) {
          connectPair(lastBlkId, p.blockId);
          matchedAny = true;
        }
      }
      if (!matchedAny && toLayout.platforms.length > 0) {
        const fallback = toLayout.platforms.find((p) => !platformEntryAllowedLineDirs.has(p.blockId)) ?? toLayout.platforms[0];
        connectPair(lastBlkId, fallback.blockId);
      }
    }
  }

  // --- Phase 4: Final symmetry/deduplication guard on block graph ---
  for (const blk of Object.values(blocks)) {
    blk.nextBlockIds = Array.from(new Set(blk.nextBlockIds.filter((id) => Boolean(blocks[id]))));
    blk.prevBlockIds = Array.from(new Set(blk.prevBlockIds.filter((id) => Boolean(blocks[id]))));
  }
  for (const blk of Object.values(blocks)) {
    for (const nextId of blk.nextBlockIds) {
      addUnique(blocks[nextId].prevBlockIds, blk.id);
    }
    for (const prevId of blk.prevBlockIds) {
      addUnique(blocks[prevId].nextBlockIds, blk.id);
    }
  }

  // --- Phase 5: Initialize depots (8 bases) & junction priorities ---
  const depots = {} as Record<DepotId, DepotRuntimeState>;
  for (const [depotId, def] of Object.entries(DEPOTS) as Array<[DepotId, (typeof DEPOTS)[DepotId]]>) {
    depots[depotId] = {
      def: {
        ...def,
        supportedLines: [...def.supportedLines],
      },
      spareCount: def.initialSpareCount,
      dispatchedCount: 0,
      cooldownRemainingSec: 0,
    };
  }


  return {
    blocks,
    blockOrder,
    corridorBlocks,
    stationLayouts,
    depots,
    junctionPriority: {
      'hebikubo-jn': 'FIFO',
    },
    sectionKeys,
  };
}
