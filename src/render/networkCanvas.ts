/**
 * TOKYO ATOS-23 — High-DPI Canvas 2D Network Control Board Renderer
 * (src/render/networkCanvas.ts)
 *
 * Authentic JR East Tokyo ATOS dark control-room network map (2400 x 1800 world).
 * Features:
 * - Tokyo 23-ward silhouette, Tokyo Bay, Arakawa/Sumida/Nakagawa/Edo/Tama rivers
 *   (clean slate geography — NO grid backgrounds, NO neon/purple glow spam)
 * - Dawn / Day / Dusk / Night subtle ambient lighting
 * - Animated rain cells and high-wind bridge warning zones
 * - All 11 JR lines with official colors and clean parallel offsets on shared corridors
 * - Live block aspect colors, suspension hatching, TSR overlays, signal-failure pulses
 * - 12 outer boundary portals, 8 depot markers, 77 passenger stations + hebikubo-jn
 * - Directional train capsules with trainNumber, delay badge, HELD/FAULTED/WAITING_SIGNAL indicators
 * - Smooth camera transforms and pixel-accurate hit-testing sharing exact corridor geometry
 */

import { LINE_LIST, LINES } from '../sim/data/lines';
import { BOUNDARY_PORTALS, DEPOT_LIST, STATIONS } from '../sim/data/stations';
import type {
  BlockSection,
  DirectionId,
  DispatchMission,
  IncidentState,
  LineId,
  LiveRenderFrame,
  RecoveryWaveEvent,
  ScorePopupEvent,
  SectionKeyEntry,
  SelectionState,
  SignalAspect,
  StationCrowdState,
  StationDef,
  TimeOfDayPhase,
  TrainState,
} from '../sim/types';

// ============================================================================
// 1. Exported Types & Constants
// ============================================================================

export const WORLD_WIDTH = 2400;
export const WORLD_HEIGHT = 1800;

export interface CameraState {
  panX: number;
  panY: number;
  zoom: number;
}

export type HitTestResult =
  | { kind: 'TRAIN'; train: TrainState }
  | { kind: 'STATION'; stationId: string }
  | {
      kind: 'SECTION';
      sectionKey: string;
      lineId: LineId;
      fromStationId: string;
      toStationId: string;
    }
  | null;

export interface NetworkRenderOptions {
  selectedLineId: LineId | 'ALL';
  selection: SelectionState;
  hovered: HitTestResult;
  sectionKeys: SectionKeyEntry[];
  /** Optional real-time clock in seconds for smooth pulses even while simulation is paused. */
  animTimeSec?: number;
  /** Hover preview ring for target turnback hub or depot station. */
  previewHighlight?: {
    stationId?: string | null;
    depotStationId?: string | null;
    lineId?: LineId | null;
  } | null;
}

// ============================================================================
// 2. Design Palette (Authentic JR East ATOS Control Room)
// ============================================================================

const COLORS = {
  bg: '#0B1016',
  outerLand: '#0D131A',
  wardFill: '#131A23',
  wardInnerFill: '#161F2A',
  wardBorder: '#243242',
  wardLabel: 'rgba(138, 158, 180, 0.24)',
  parkFill: '#121E1D',
  tokyoBay: '#0E1A28',
  coastline: '#20374E',
  river: '#162B3E',
  riverHighlight: '#21405C',
  riverLabel: 'rgba(116, 162, 198, 0.62)',
  bayLabel: 'rgba(104, 148, 188, 0.50)',
  trackCasing: '#090D12',
  stationFill: '#E6EDF5',
  stationDark: '#101720',
  stationBorder: '#334457',
  labelText: '#D8E2EC',
  labelDim: 'rgba(165, 180, 198, 0.34)',
  labelHalo: '#0B1016',
  hubRingOuter: '#E8EFF6',
  hubRingInner: '#131C27',
  portalText: '#9FB3C8',
  portalBg: 'rgba(14, 21, 30, 0.86)',
  portalBorder: '#2E4054',
  depotColor: '#7B8FA4',
  selection: '#38BDF8',
  hover: '#F8FAFC',
  held: '#F59E0B',
  fault: '#EF4444',
  suspend: '#EF4444',
  tsr: '#F59E0B',
  wind: '#F59E0B',
  rainFill: 'rgba(66, 138, 206, 0.16)',
  rainCore: 'rgba(92, 166, 232, 0.24)',
  crowdFrameBg: '#090E14',
  crowdFrameBorder: '#334155',
  crowdNormal: '#10B981',
  crowdBusy: '#F59E0B',
  crowdCritical: '#EF4444',
  missionAmber: '#F59E0B',
  missionCyan: '#38BDF8',
  popupGood: '#34D399',
  popupWarn: '#FBBF24',
  popupBad: '#F87171',
} as const;

export const ASPECT_COLORS: Record<SignalAspect, string> = {
  G: '#24C97A',
  YG: '#A6D93A',
  Y: '#F2C94C',
  YY: '#F28C28',
  R: '#EF4444',
};

const TIME_TINTS: Record<TimeOfDayPhase, string> = {
  DAY: 'rgba(175, 208, 240, 0.03)',
  DAWN: 'rgba(218, 142, 92, 0.048)',
  DUSK: 'rgba(196, 108, 66, 0.062)',
  NIGHT: 'rgba(4, 8, 16, 0.22)',
};

// ============================================================================
// 3. Static Tokyo 23-Ward Geography Polygons & Rivers
// ============================================================================

type Pt = readonly [number, number];

/** Approximate Tokyo 23-ward boundary polygon fitted to station world coords. */
const TOKYO_23_WARD_POLYGON: readonly Pt[] = [
  [245, 425],
  [360, 345],
  [520, 260],
  [680, 175],
  [850, 148],
  [1045, 148],
  [1240, 142],
  [1450, 138],
  [1675, 135],
  [1920, 148],
  [2175, 165],
  [2220, 245],
  [2232, 415],
  [2246, 625],
  [2244, 845],
  [2250, 1085],
  [2160, 1118],
  [2045, 1105],
  [1955, 1080],
  [1855, 1030],
  [1755, 982],
  [1695, 1025],
  [1625, 1072],
  [1560, 1082],
  [1530, 1185],
  [1505, 1315],
  [1472, 1445],
  [1495, 1525],
  [1542, 1605],
  [1485, 1672],
  [1370, 1712],
  [1215, 1658],
  [1040, 1588],
  [850, 1500],
  [625, 1410],
  [410, 1285],
  [265, 1120],
  [182, 935],
  [158, 705],
  [178, 535],
];

/** Central urban core subtle tint (Chiyoda / Chuo / Minato / Shinjuku east). */
const CENTRAL_CORE_POLYGON: readonly Pt[] = [
  [1040, 620],
  [1350, 565],
  [1595, 595],
  [1675, 760],
  [1600, 945],
  [1495, 1125],
  [1325, 1150],
  [1120, 1060],
  [975, 940],
  [945, 760],
];

/** Imperial Palace grounds dark green-slate pocket west of Tokyo Station. */
const IMPERIAL_PALACE_POLYGON: readonly Pt[] = [
  [1385, 748],
  [1460, 750],
  [1475, 818],
  [1442, 858],
  [1375, 845],
  [1358, 795],
];

/** Tokyo Bay water polygon covering the southeast bay area. */
const TOKYO_BAY_POLYGON: readonly Pt[] = [
  [2400, 1070],
  [2250, 1085],
  [2160, 1118],
  [2045, 1105],
  [1955, 1080],
  [1855, 1030],
  [1755, 982],
  [1695, 1025],
  [1625, 1072],
  [1560, 1082],
  [1530, 1185],
  [1505, 1315],
  [1472, 1445],
  [1495, 1525],
  [1542, 1605],
  [1485, 1672],
  [1370, 1712],
  [1445, 1800],
  [2400, 1800],
];

/** Subtle reclaimed island shapes in Tokyo Bay (Odaiba / Central Breakwater feel). */
const BAY_ISLANDS: readonly (readonly Pt[])[] = [
  [
    [1685, 1115],
    [1795, 1110],
    [1830, 1165],
    [1745, 1205],
    [1665, 1168],
  ],
  [
    [1870, 1112],
    [1958, 1106],
    [1980, 1152],
    [1888, 1168],
  ],
  [
    [1620, 1275],
    [1735, 1255],
    [1775, 1315],
    [1665, 1345],
  ],
];

interface RiverSpec {
  name: string;
  width: number;
  points: readonly Pt[];
  labelAt: Pt;
  labelAngle: number;
}

const RIVERS: readonly RiverSpec[] = [
  {
    name: '荒川',
    width: 24,
    points: [
      [560, 95],
      [760, 142],
      [965, 152],
      [1155, 162],
      [1355, 210],
      [1560, 228],
      [1725, 255],
      [1860, 395],
      [1965, 535],
      [2045, 650],
      [2068, 825],
      [2092, 1020],
      [2105, 1150],
    ],
    labelAt: [1952, 470],
    labelAngle: 0.92,
  },
  {
    name: '隅田川',
    width: 14,
    points: [
      [1350, 212],
      [1440, 265],
      [1555, 315],
      [1695, 355],
      [1708, 480],
      [1692, 625],
      [1688, 725],
      [1702, 845],
      [1728, 950],
      [1675, 1045],
    ],
    labelAt: [1718, 520],
    labelAngle: 1.5,
  },
  {
    name: '中川',
    width: 8,
    points: [
      [2070, 95],
      [2085, 240],
      [2095, 420],
      [2082, 580],
      [2066, 675],
      [2092, 865],
      [2118, 1095],
    ],
    labelAt: [2110, 445],
    labelAngle: 1.52,
  },
  {
    name: '江戸川',
    width: 16,
    points: [
      [2195, 80],
      [2212, 220],
      [2218, 435],
      [2234, 625],
      [2238, 865],
      [2246, 1115],
    ],
    labelAt: [2262, 500],
    labelAngle: 1.52,
  },
  {
    name: '多摩川',
    width: 17,
    points: [
      [350, 1295],
      [560, 1410],
      [790, 1498],
      [1015, 1585],
      [1190, 1650],
      [1355, 1712],
      [1520, 1785],
    ],
    labelAt: [960, 1595],
    labelAngle: 0.36,
  },
];

const WARD_WATERMARKS: readonly { text: string; x: number; y: number }[] = [
  { text: '練馬区', x: 430, y: 470 },
  { text: '板橋区', x: 740, y: 310 },
  { text: '北区', x: 1095, y: 350 },
  { text: '足立区', x: 1730, y: 205 },
  { text: '葛飾区', x: 2085, y: 365 },
  { text: '江戸川区', x: 2135, y: 840 },
  { text: '江東区', x: 1860, y: 830 },
  { text: '墨田区', x: 1825, y: 570 },
  { text: '台東区', x: 1585, y: 540 },
  { text: '豊島区', x: 960, y: 525 },
  { text: '杉並区', x: 355, y: 815 },
  { text: '中野区', x: 565, y: 635 },
  { text: '新宿区', x: 905, y: 745 },
  { text: '文京区', x: 1280, y: 550 },
  { text: '千代田区', x: 1365, y: 785 },
  { text: '中央区', x: 1620, y: 825 },
  { text: '渋谷区', x: 675, y: 1015 },
  { text: '世田谷区', x: 465, y: 1170 },
  { text: '目黒区', x: 870, y: 1285 },
  { text: '港区', x: 1315, y: 1030 },
  { text: '品川区', x: 1210, y: 1350 },
  { text: '大田区', x: 1140, y: 1525 },
];

// ============================================================================
// 4. Parallel Corridor Offset Layout & Shared Geometry Solver
// ============================================================================

/**
 * Lateral visual offsets (world units along canonical corridor normal)
 * so shared visual corridors render cleanly separated with zero overlap.
 *
 * Canonical normal convention:
 * - If |dy| > |dx| (primarily N-S): canonical southward (+y), positive offset = EAST (+x).
 * - If |dx| >= |dy| (primarily E-W): canonical eastward (+x), positive offset = NORTH (-y).
 */
const LINE_LANE_OFFSETS: Record<LineId, number> = {
  JC: -6,
  JB: 4.5,
  JY: -9,
  JK: -0.5,
  JT: 7.5,
  JJ: 14.5,
  JO: 22,
  JA: -4.5,
  JS: -11.5,
  JL: 0,
  JE: 0,
};

const SHARED_VISUAL_PAIRS = new Map<string, LineId[]>();

function initSharedVisualPairs(): void {
  if (SHARED_VISUAL_PAIRS.size > 0) return;
  for (const line of LINE_LIST) {
    const n = line.stations.length;
    const count = line.isLoop ? n : n - 1;
    for (let i = 0; i < count; i += 1) {
      const a = line.stations[i];
      const b = line.stations[(i + 1) % n];
      const key = canonicalPairKey(a, b);
      const existing = SHARED_VISUAL_PAIRS.get(key) ?? [];
      if (!existing.includes(line.id)) {
        existing.push(line.id);
        SHARED_VISUAL_PAIRS.set(key, existing);
      }
    }
  }
}

function canonicalPairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function getCanonicalNormal(
  stA: StationDef,
  stB: StationDef,
): { nx: number; ny: number } {
  let dx = stB.x - stA.x;
  let dy = stB.y - stA.y;
  if (Math.abs(dy) > Math.abs(dx)) {
    // Primarily N-S: orient southward so (dy, -dx) points EAST (+x)
    if (dy < 0) {
      dx = -dx;
      dy = -dy;
    }
  } else {
    // Primarily E-W: orient eastward so (dy, -dx) points NORTH (-y)
    if (dx < 0) {
      dx = -dx;
      dy = -dy;
    }
  }
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return { nx: 0, ny: -1 };
  return { nx: dy / len, ny: -dx / len };
}

/**
 * Returns the lateral offset (world units) for a specific `(lineId, fromId, toId)` corridor.
 * Resolves special cases where stations form visual parallel bundles (e.g. `ueno->tokyo`,
 * `shimbashi->shinagawa`, `hebikubo-jn->nishi-oi`, `ikebukuro->shinjuku`).
 */
function getCorridorLaneOffset(lineId: LineId, fromId: string, toId: string): number {
  initSharedVisualPairs();
  const key = canonicalPairKey(fromId, toId);
  const pairLines = SHARED_VISUAL_PAIRS.get(key) ?? [];

  // Special east-corridor virtual parallelism (JT/JJ jump straight ueno->tokyo & shimbashi->shinagawa
  // right alongside JY/JK station-by-station segments)
  const eastSpine = new Set([
    'ueno',
    'okachimachi',
    'akihabara',
    'kanda',
    'tokyo',
    'yurakucho',
    'shimbashi',
    'hamamatsucho',
    'tamachi',
    'takanawa-gateway',
    'shinagawa',
    'tabata',
    'nishi-nippori',
    'nippori',
    'uguisudani',
  ]);
  if (eastSpine.has(fromId) && eastSpine.has(toId)) {
    if (lineId === 'JC') return -18;
    if (lineId === 'JY') return -9;
    if (lineId === 'JK') return -1;
    if (lineId === 'JT') return 7;
    if (lineId === 'JJ') return 14;
    if (lineId === 'JO') return 22;
  }

  // Western Yamanote freight spine (ikebukuro <-> shinjuku <-> shibuya <-> ebisu <-> osaki)
  const westSpine = new Set(['ikebukuro', 'shinjuku', 'shibuya', 'ebisu', 'osaki']);
  if (westSpine.has(fromId) && westSpine.has(toId)) {
    if (
      (fromId === 'ikebukuro' && toId === 'shinjuku') ||
      (fromId === 'shinjuku' && toId === 'ikebukuro') ||
      (fromId === 'ebisu' && toId === 'osaki') ||
      (fromId === 'osaki' && toId === 'ebisu')
    ) {
      if (lineId === 'JA') return -3.8;
      if (lineId === 'JS') return 3.8;
    } else {
      if (lineId === 'JY') return 6;
      if (lineId === 'JA') return -2.5;
      if (lineId === 'JS') return -10;
    }
  }

  // Shared JO / JS crossing south of hebikubo-jn
  if (
    (fromId === 'hebikubo-jn' && toId === 'nishi-oi') ||
    (fromId === 'nishi-oi' && toId === 'hebikubo-jn')
  ) {
    if (lineId === 'JS') return -4;
    if (lineId === 'JO') return 4;
  }

  // Eastern Sobu Rapid (shin-koiwa <-> kinshicho) parallel with JB
  if (
    (fromId === 'shin-koiwa' && toId === 'kinshicho') ||
    (fromId === 'kinshicho' && toId === 'shin-koiwa')
  ) {
    return -7;
  }
  if (
    lineId === 'JB' &&
    ['kinshicho', 'kameido', 'hirai', 'shin-koiwa'].includes(fromId) &&
    ['kinshicho', 'kameido', 'hirai', 'shin-koiwa'].includes(toId)
  ) {
    return 4.5;
  }

  // Central corridor JB / JC shared segments
  if (pairLines.length === 1) {
    // Check if JB lies parallel north of JC on nakano->shinjuku or yotsuya->ochanomizu
    if (
      lineId === 'JC' &&
      ((fromId === 'shinjuku' && toId === 'nakano') ||
        (fromId === 'nakano' && toId === 'shinjuku') ||
        (fromId === 'ochanomizu' && toId === 'yotsuya') ||
        (fromId === 'yotsuya' && toId === 'ochanomizu'))
    ) {
      return -4;
    }
    if (lineId === 'JC' && (fromId === 'yotsuya' || toId === 'yotsuya')) {
      return -3;
    }
    return 0;
  }

  return LINE_LANE_OFFSETS[lineId] ?? 0;
}

interface SegmentGeometry {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dx: number;
  dy: number;
  len: number;
  /** Left-hand normal for direction `from -> to` */
  leftNx: number;
  leftNy: number;
}

/**
 * Computes rendered corridor lane endpoints `(from -> to)` with lateral lane offset
 * and optional Japanese left-hand-running rail offset (`railOffsetPx`).
 */
function getCorridorSegmentGeometry(
  lineId: LineId,
  fromId: string,
  toId: string,
  railOffsetPx = 0,
): SegmentGeometry | null {
  const stA = STATIONS[fromId];
  const stB = STATIONS[toId];
  if (!stA || !stB) return null;

  const laneOffset = getCorridorLaneOffset(lineId, fromId, toId);
  const { nx: cnx, ny: cny } = getCanonicalNormal(stA, stB);

  const rawDx = stB.x - stA.x;
  const rawDy = stB.y - stA.y;
  const len = Math.hypot(rawDx, rawDy);
  const leftNx = len > 1e-4 ? rawDy / len : 0;
  const leftNy = len > 1e-4 ? -rawDx / len : -1;

  const x1 = stA.x + cnx * laneOffset + leftNx * railOffsetPx;
  const y1 = stA.y + cny * laneOffset + leftNy * railOffsetPx;
  const x2 = stB.x + cnx * laneOffset + leftNx * railOffsetPx;
  const y2 = stB.y + cny * laneOffset + leftNy * railOffsetPx;

  return {
    x1,
    y1,
    x2,
    y2,
    dx: x2 - x1,
    dy: y2 - y1,
    len: Math.hypot(x2 - x1, y2 - y1),
    leftNx,
    leftNy,
  };
}

/** Fast topology cache mapping `blocks` record -> `(lineId|from|to) -> sorted block IDs`. */
const BLOCK_CHAIN_CACHE = new WeakMap<Record<string, BlockSection>, Map<string, string[]>>();

function getDirectedBlockChain(
  blocks: Record<string, BlockSection>,
  lineId: LineId,
  fromId: string,
  toId: string,
): BlockSection[] {
  let index = BLOCK_CHAIN_CACHE.get(blocks);
  if (!index) {
    index = new Map<string, string[]>();
    const temp = new Map<string, BlockSection[]>();
    for (const blk of Object.values(blocks)) {
      if (blk.fromStationId === blk.toStationId) continue;
      for (const lid of blk.lineIds) {
        const k = `${lid}|${blk.fromStationId}|${blk.toStationId}`;
        const list = temp.get(k);
        if (list) {
          list.push(blk);
        } else {
          temp.set(k, [blk]);
        }
      }
    }
    for (const [k, list] of temp.entries()) {
      list.sort((a, b) => a.orderIndex - b.orderIndex);
      index.set(
        k,
        list.map((b) => b.id),
      );
    }
    BLOCK_CHAIN_CACHE.set(blocks, index);
  }
  const ids = index.get(`${lineId}|${fromId}|${toId}`);
  if (!ids) return [];
  const out: BlockSection[] = [];
  for (const id of ids) {
    const blk = blocks[id];
    if (blk) out.push(blk);
  }
  return out;
}

/** Returns rendered world position & heading angle for any live train. */
function getRenderedTrainPose(
  train: TrainState,
  blocks: Record<string, BlockSection>,
): { x: number; y: number; angle: number } {
  const blk = blocks[train.currentBlockId];
  if (blk && blk.fromStationId !== blk.toStationId) {
    const geom = getCorridorSegmentGeometry(
      train.lineId,
      blk.fromStationId,
      blk.toStationId,
      1.6,
    );
    if (geom && geom.len > 1e-4) {
      const localFrac = clamp(train.blockProgressM / Math.max(1, blk.lengthM), 0, 1);
      const t = blk.startProgress + (blk.endProgress - blk.startProgress) * localFrac;
      return {
        x: geom.x1 + geom.dx * t,
        y: geom.y1 + geom.dy * t,
        angle: Math.atan2(geom.dy, geom.dx),
      };
    }
  }

  // Station platform block: place cleanly beside station hub using line/direction offset
  const stId = blk?.fromStationId ?? train.currentStationId;
  const st = stId ? STATIONS[stId] : undefined;
  if (st) {
    const line = LINES[train.lineId];
    const idx = line ? line.stations.indexOf(st.id) : -1;
    let nextId: string | null = null;
    if (line && idx >= 0) {
      const n = line.stations.length;
      if (line.isLoop) {
        nextId = line.stations[train.direction === 'CW' ? (idx + 1) % n : (idx - 1 + n) % n];
      } else {
        const nextIdx = train.direction === 'DOWN' ? idx + 1 : idx - 1;
        if (nextIdx >= 0 && nextIdx < n) {
          nextId = line.stations[nextIdx];
        } else {
          const prevIdx = train.direction === 'DOWN' ? idx - 1 : idx + 1;
          if (prevIdx >= 0 && prevIdx < n) {
            const gBack = getCorridorSegmentGeometry(train.lineId, line.stations[prevIdx], st.id, 1.6);
            if (gBack) {
              return { x: gBack.x2, y: gBack.y2, angle: Math.atan2(gBack.dy, gBack.dx) };
            }
          }
        }
      }
    }
    if (nextId) {
      const geom = getCorridorSegmentGeometry(train.lineId, st.id, nextId, 1.6);
      if (geom) {
        return { x: geom.x1, y: geom.y1, angle: Math.atan2(geom.dy, geom.dx) };
      }
    }
    return { x: st.x, y: st.y, angle: train.headingRad };
  }

  return { x: train.mapX, y: train.mapY, angle: train.headingRad };
}

// ============================================================================
// 5. Station Label Anchor Preferences (Decluttered Central Tokyo)
// ============================================================================

type LabelDir = 'L' | 'R' | 'T' | 'B' | 'TL' | 'TR' | 'BL' | 'BR';

const STATION_LABEL_DIR: Record<string, LabelDir> = {
  // East vertical spine: alternate cleanly left/right away from tracks
  tabata: 'T',
  'nishi-nippori': 'T',
  nippori: 'TR',
  uguisudani: 'R',
  ueno: 'R',
  okachimachi: 'L',
  akihabara: 'R',
  kanda: 'L',
  tokyo: 'R',
  yurakucho: 'L',
  shimbashi: 'L',
  hamamatsucho: 'L',
  tamachi: 'L',
  'takanawa-gateway': 'L',
  shinagawa: 'R',
  // North/South JK+
  akabane: 'TL',
  'higashi-jujo': 'R',
  oji: 'R',
  'kami-nakazato': 'L',
  oimachi: 'R',
  omori: 'R',
  kamata: 'R',
  // West Yamanote loop
  osaki: 'B',
  gotanda: 'BL',
  meguro: 'BL',
  ebisu: 'BL',
  shibuya: 'L',
  harajuku: 'L',
  yoyogi: 'L',
  shinjuku: 'TL',
  'shin-okubo': 'L',
  takadanobaba: 'L',
  mejiro: 'L',
  ikebukuro: 'TL',
  otsuka: 'T',
  sugamo: 'T',
  komagome: 'T',
  // JC/JB central
  'nishi-ogikubo': 'T',
  ogikubo: 'B',
  asagaya: 'T',
  koenji: 'B',
  nakano: 'BL',
  'higashi-nakano': 'T',
  okubo: 'T',
  sendagaya: 'B',
  shinanomachi: 'B',
  yotsuya: 'B',
  ichigaya: 'TL',
  iidabashi: 'TL',
  suidobashi: 'T',
  ochanomizu: 'T',
  asakusabashi: 'T',
  ryogoku: 'T',
  kinshicho: 'T',
  kameido: 'B',
  hirai: 'T',
  'shin-koiwa': 'T',
  koiwa: 'T',
  // JO+
  'shin-nihombashi': 'B',
  bakurocho: 'BR',
  'nishi-oi': 'L',
  // JT/JJ/JL/JA/JE
  oku: 'T',
  mikawashima: 'T',
  'minami-senju': 'T',
  'kita-senju': 'TL',
  ayase: 'B',
  kameari: 'T',
  kanamachi: 'T',
  'ukima-funado': 'B',
  'kita-akabane': 'B',
  jujo: 'L',
  itabashi: 'L',
  hatchobori: 'R',
  etchujima: 'TR',
  shiomi: 'TR',
  'shin-kiba': 'B',
  'kasai-rinkai-koen': 'B',
  'hebikubo-jn': 'L',
};

const ALWAYS_PRIORITY_STATIONS = new Set<string>([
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
  'shibuya',
  'yotsuya',
  'nippori',
  'kita-senju',
  'kanamachi',
  'koiwa',
  'kasai-rinkai-koen',
  'nishi-ogikubo',
  'ukima-funado',
  'nishi-oi',
  'ayase',
  'shin-koiwa',
]);

// ============================================================================
// 6. Camera & Coordinate Transform Exports
// ============================================================================

export function fitCameraToViewport(viewW: number, viewH: number): CameraState {
  const safeW = Math.max(1, viewW);
  const safeH = Math.max(1, viewH);
  // Fit the active network bounding box tightly with comfortable outer portal margin
  const contentW = 2320;
  const contentH = 1710;
  const zoom = clamp(Math.min(safeW / contentW, safeH / contentH) * 0.96, 0.22, 2.5);
  return {
    panX: WORLD_WIDTH * 0.5,
    panY: WORLD_HEIGHT * 0.5 - 10,
    zoom,
  };
}

export function screenToWorld(
  sx: number,
  sy: number,
  cam: CameraState,
  viewW: number,
  viewH: number,
): { x: number; y: number } {
  const z = Math.max(0.05, cam.zoom);
  return {
    x: (sx - viewW * 0.5) / z + cam.panX,
    y: (sy - viewH * 0.5) / z + cam.panY,
  };
}

export function worldToScreen(
  wx: number,
  wy: number,
  cam: CameraState,
  viewW: number,
  viewH: number,
): { x: number; y: number } {
  return {
    x: (wx - cam.panX) * cam.zoom + viewW * 0.5,
    y: (wy - cam.panY) * cam.zoom + viewH * 0.5,
  };
}

// ============================================================================
// 7. Utility Helpers
// ============================================================================

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function distToSegmentSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    return (px - x1) * (px - x1) + (py - y1) * (py - y1);
  }
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

function tracePolygon(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  if (pts.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.closePath();
}

function traceSmoothPolyline(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i += 1) {
    const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
    const my = (pts[i][1] + pts[i + 1][1]) * 0.5;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last[0], last[1]);
}

function contrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma > 158 ? '#0B1016' : '#F8FAFC';
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function getIncidentTypeShortLabel(
  inc: IncidentState,
  includeProtectionRadio = true,
): string {
  if (includeProtectionRadio && inc.protectionRadioActive) return '防護無線';
  switch (inc.type) {
    case 'MEDICAL_EMERGENCY':
      return '急病人';
    case 'VEHICLE_FAULT':
      return '車両故障';
    case 'SIGNAL_FAILURE':
      return '信号障害';
    case 'TRESPASS':
      return '立入';
    case 'HUMAN_ACCIDENT':
      return '人身事故';
    case 'HIGH_WIND':
      return '強風';
    case 'HEAVY_RAIN':
      return '大雨';
    case 'OVERHEAD_WIRE':
      return '架線支障';
    default:
      return '障害';
  }
}

function isSegmentSelected(
  sel: SelectionState,
  lineId: LineId,
  fromId: string,
  toId: string,
): boolean {
  if (sel.kind !== 'SECTION' || sel.lineId !== lineId) return false;
  return (
    (sel.fromStationId === fromId && sel.toStationId === toId) ||
    (sel.fromStationId === toId && sel.toStationId === fromId)
  );
}

function isSegmentHovered(
  hov: HitTestResult,
  lineId: LineId,
  fromId: string,
  toId: string,
): boolean {
  if (!hov || hov.kind !== 'SECTION' || hov.lineId !== lineId) return false;
  return (
    (hov.fromStationId === fromId && hov.toStationId === toId) ||
    (hov.fromStationId === toId && hov.toStationId === fromId)
  );
}

function isTrainActive(t: TrainState): boolean {
  return t.state !== 'FINISHED' && t.state !== 'CANCELLED';
}

function lineUsesStation(lineId: LineId, stationId: string): boolean {
  return LINES[lineId].stations.includes(stationId);
}

/** Real-time popup start timestamps (ms via `performance.now()`) independent of sim speed. */
const POPUP_START_MS = new Map<string, number>();

function getMissionPriorityRank(m: DispatchMission): number {
  const statusRank = m.status === 'ACTIVE' ? 10 : 0;
  const urgencyRank = m.urgency === 'CRITICAL' ? 3 : m.urgency === 'HIGH' ? 2 : 1;
  return statusRank + urgencyRank;
}

function collectActiveMissionsByStation(
  missions: DispatchMission[] | undefined,
): Map<string, DispatchMission> {
  const byStation = new Map<string, DispatchMission>();
  if (!missions) return byStation;
  for (const m of missions) {
    if (m.status !== 'ACTIVE' && m.status !== 'MANUAL_TRACKING') continue;
    if (!m.stationId || !STATIONS[m.stationId]) continue;
    const prev = byStation.get(m.stationId);
    if (!prev || getMissionPriorityRank(m) > getMissionPriorityRank(prev)) {
      byStation.set(m.stationId, m);
    }
  }
  return byStation;
}

function shouldShowCrowdGauge(
  st: StationDef,
  crowd: StationCrowdState | undefined,
): boolean {
  if (crowd && (crowd.entryRestricted || crowd.crowdPct >= 40)) return true;
  if (st.isMajorHub && !st.isJunction) return true;
  return false;
}

function getCrowdBarColor(crowdPct: number, entryRestricted: boolean): string {
  if (entryRestricted || crowdPct >= 80) return COLORS.crowdCritical;
  if (crowdPct >= 55) return COLORS.crowdBusy;
  return COLORS.crowdNormal;
}

// ============================================================================
// 8. Hit Testing (Screen-space accurate, shares corridor geometry)
// ============================================================================

export function hitTestNetwork(
  sx: number,
  sy: number,
  viewW: number,
  viewH: number,
  cam: CameraState,
  frame: LiveRenderFrame,
  selectedLineId: LineId | 'ALL',
  sectionKeys: SectionKeyEntry[],
): HitTestResult {
  // 1. Trains (highest priority — prefer trains on selectedLineId)
  let bestTrain: TrainState | null = null;
  let bestTrainScore = Infinity;
  const trainHitRadiusPx = clamp(12 + cam.zoom * 5, 13, 22);

  for (const train of frame.trains) {
    if (!isTrainActive(train)) continue;
    const pose = getRenderedTrainPose(train, frame.blocks);
    const sp = worldToScreen(pose.x, pose.y, cam, viewW, viewH);
    const dist = Math.hypot(sx - sp.x, sy - sp.y);
    if (dist <= trainHitRadiusPx) {
      const priorityBias = selectedLineId !== 'ALL' && train.lineId !== selectedLineId ? 100 : 0;
      const score = dist + priorityBias;
      if (score < bestTrainScore) {
        bestTrainScore = score;
        bestTrain = train;
      }
    }
  }
  if (bestTrain) {
    return { kind: 'TRAIN', train: bestTrain };
  }

  // 2. Stations
  let bestStationId: string | null = null;
  let bestStationScore = Infinity;

  for (const st of Object.values(STATIONS)) {
    const sp = worldToScreen(st.x, st.y, cam, viewW, viewH);
    const hitR = st.isMajorHub ? clamp(12 + cam.zoom * 3, 13, 20) : clamp(8 + cam.zoom * 2.5, 9, 15);
    const dist = Math.hypot(sx - sp.x, sy - sp.y);
    if (dist <= hitR) {
      const isLineMatch = selectedLineId === 'ALL' || lineUsesStation(selectedLineId, st.id);
      const score = dist + (isLineMatch ? 0 : 80);
      if (score < bestStationScore) {
        bestStationScore = score;
        bestStationId = st.id;
      }
    }
  }
  if (bestStationId) {
    return { kind: 'STATION', stationId: bestStationId };
  }

  // 3. Track Sections (using rendered visual offset!)
  let bestSec: SectionKeyEntry | null = null;
  let bestSecScore = Infinity;
  const maxDistSq = 9.5 * 9.5;

  for (const sec of sectionKeys) {
    const geom = getCorridorSegmentGeometry(sec.lineId, sec.fromStationId, sec.toStationId, 0);
    if (!geom) continue;
    const p1 = worldToScreen(geom.x1, geom.y1, cam, viewW, viewH);
    const p2 = worldToScreen(geom.x2, geom.y2, cam, viewW, viewH);
    const dSq = distToSegmentSq(sx, sy, p1.x, p1.y, p2.x, p2.y);
    if (dSq <= maxDistSq) {
      const bias = selectedLineId !== 'ALL' && sec.lineId !== selectedLineId ? 1000 : 0;
      const score = dSq + bias;
      if (score < bestSecScore) {
        bestSecScore = score;
        bestSec = sec;
      }
    }
  }
  if (bestSec) {
    return {
      kind: 'SECTION',
      sectionKey: bestSec.key,
      lineId: bestSec.lineId,
      fromStationId: bestSec.fromStationId,
      toStationId: bestSec.toStationId,
    };
  }

  return null;
}

// ============================================================================
// 9. Rendering Sub-passes
// ============================================================================

function renderGeography(ctx: CanvasRenderingContext2D, cam: CameraState): void {
  // Base canvas slate
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(-4000, -4000, WORLD_WIDTH + 8000, WORLD_HEIGHT + 8000);

  // Subtle Tokyo 23-ward land silhouette
  tracePolygon(ctx, TOKYO_23_WARD_POLYGON);
  ctx.fillStyle = COLORS.wardFill;
  ctx.fill();
  ctx.lineWidth = Math.max(1.2, 1.5 / Math.max(0.4, cam.zoom));
  ctx.strokeStyle = COLORS.wardBorder;
  ctx.stroke();

  // Slightly elevated central business core tint
  tracePolygon(ctx, CENTRAL_CORE_POLYGON);
  ctx.fillStyle = COLORS.wardInnerFill;
  ctx.fill();

  // Imperial Palace subtle park & moat silhouette
  tracePolygon(ctx, IMPERIAL_PALACE_POLYGON);
  ctx.fillStyle = COLORS.parkFill;
  ctx.fill();
  ctx.strokeStyle = 'rgba(42, 74, 68, 0.45)';
  ctx.lineWidth = 1.6;
  ctx.stroke();

  // Tokyo Bay silhouette
  tracePolygon(ctx, TOKYO_BAY_POLYGON);
  ctx.fillStyle = COLORS.tokyoBay;
  ctx.fill();
  ctx.lineWidth = 1.8;
  ctx.strokeStyle = COLORS.coastline;
  ctx.stroke();

  // Bay islands (Odaiba / Toyosu waterfront)
  for (const island of BAY_ISLANDS) {
    tracePolygon(ctx, island);
    ctx.fillStyle = '#121B25';
    ctx.fill();
    ctx.strokeStyle = COLORS.coastline;
    ctx.lineWidth = 1.0;
    ctx.stroke();
  }

  // Rivers (Arakawa, Sumida, Nakagawa, Edo, Tama)
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const river of RIVERS) {
    traceSmoothPolyline(ctx, river.points);
    ctx.strokeStyle = COLORS.riverHighlight;
    ctx.lineWidth = river.width + 2.4;
    ctx.stroke();
    ctx.strokeStyle = COLORS.river;
    ctx.lineWidth = river.width;
    ctx.stroke();
  }

  // Faint 23-ward labels (control-board cartographic context)
  if (cam.zoom >= 0.32 && cam.zoom <= 1.25) {
    ctx.save();
    ctx.font = '500 22px "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.wardLabel;
    for (const w of WARD_WATERMARKS) {
      ctx.fillText(w.text, w.x, w.y);
    }
    ctx.restore();
  }

  // Delicate river names
  ctx.save();
  ctx.font = '500 18px "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = COLORS.riverLabel;
  for (const river of RIVERS) {
    ctx.save();
    ctx.translate(river.labelAt[0], river.labelAt[1]);
    ctx.rotate(river.labelAngle);
    ctx.fillText(river.name, 0, 0);
    ctx.restore();
  }

  // Tokyo Bay watermark label
  ctx.font = '600 34px "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif';
  ctx.fillStyle = COLORS.bayLabel;
  ctx.fillText('東 京 湾', 1935, 1455);
  ctx.restore();
}

function renderWeatherOverlay(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  animTimeSec: number,
  cam: CameraState,
): void {
  const { rainCells, windZones } = frame.weather;

  // Rain cells (soft translucent sweeping slate-blue clouds + delicate rain streaks)
  for (const cell of rainCells) {
    const r = Math.max(40, cell.radius);
    const alphaScale = clamp(cell.intensityMmH / 35, 0.25, 1.0);
    const grad = ctx.createRadialGradient(cell.x, cell.y, r * 0.1, cell.x, cell.y, r);
    grad.addColorStop(0, `rgba(74, 152, 224, ${0.26 * alphaScale})`);
    grad.addColorStop(0.55, `rgba(54, 118, 184, ${0.15 * alphaScale})`);
    grad.addColorStop(1, 'rgba(38, 86, 140, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cell.x, cell.y, r, 0, Math.PI * 2);
    ctx.fill();

    // Subtle rain streak hints inside moderate/heavy cells
    if (cell.intensityMmH >= 6) {
      const streakCount = Math.min(20, Math.floor(cell.intensityMmH * 0.65));
      ctx.save();
      ctx.strokeStyle = `rgba(130, 194, 248, ${0.22 * alphaScale})`;
      ctx.lineWidth = Math.max(0.9, 1.1 / Math.max(0.5, cam.zoom));
      const drift = (animTimeSec * 42) % 36;
      for (let i = 0; i < streakCount; i += 1) {
        const ang = (i * 2.39996) % (Math.PI * 2);
        const rad = r * 0.68 * Math.sqrt((i + 0.5) / streakCount);
        const px = cell.x + Math.cos(ang) * rad - drift * 0.35;
        const py = cell.y + Math.sin(ang) * rad + drift;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(px - 6, py + 14);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Subtle rainfall label at medium+ zoom
    if (cell.intensityMmH >= 10 && cam.zoom >= 0.42) {
      ctx.save();
      ctx.font = '600 13px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(155, 210, 255, 0.72)';
      ctx.fillText(`降雨 ${Math.round(cell.intensityMmH)}mm/h`, cell.x, cell.y - r * 0.15);
      ctx.restore();
    }
  }

  // High-wind bridge warning zones (pulsing amber dashed arc + 強風 label)
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 3.4);
  for (const zone of windZones) {
    if (zone.windSpeedMs < 15) continue;
    const isCritical = zone.windSpeedMs >= 25;
    const r = Math.max(38, zone.radius);
    const strokeAlpha = 0.48 + pulse * 0.36;
    const color = isCritical
      ? `rgba(239, 68, 68, ${strokeAlpha})`
      : `rgba(245, 166, 35, ${strokeAlpha})`;

    ctx.save();
    ctx.beginPath();
    ctx.arc(zone.x, zone.y, r, 0, Math.PI * 2);
    ctx.fillStyle = isCritical
      ? `rgba(239, 68, 68, ${0.06 + pulse * 0.04})`
      : `rgba(245, 166, 35, ${0.05 + pulse * 0.035})`;
    ctx.fill();

    ctx.setLineDash([10, 7]);
    ctx.lineDashOffset = -animTimeSec * 16;
    ctx.lineWidth = isCritical ? 2.4 : 1.9;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.setLineDash([]);

    // Compact badge
    const badge = `強風 ${Math.round(zone.windSpeedMs)}m/s`;
    ctx.font = '700 13px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    const tw = ctx.measureText(badge).width;
    const bw = tw + 12;
    const bh = 20;
    const bx = zone.x - bw * 0.5;
    const by = zone.y - r - 12;
    drawRoundedRect(ctx, bx, by, bw, bh, 4);
    ctx.fillStyle = isCritical ? 'rgba(69, 18, 22, 0.9)' : 'rgba(58, 38, 12, 0.9)';
    ctx.fill();
    ctx.strokeStyle = isCritical ? '#EF4444' : '#F59E0B';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = isCritical ? '#FCA5A5' : '#FCD34D';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badge, zone.x, by + bh * 0.5 + 0.5);
    ctx.restore();
  }
}

function renderPortalStubs(
  ctx: CanvasRenderingContext2D,
  selectedLineId: LineId | 'ALL',
): void {
  ctx.save();
  ctx.lineWidth = 2.0;
  ctx.setLineDash([5, 5]);
  for (const portal of BOUNDARY_PORTALS) {
    const st = STATIONS[portal.stationId];
    if (!st) continue;
    const matches = selectedLineId === 'ALL' || portal.lineIds.includes(selectedLineId);
    const primaryLine = LINES[portal.lineIds[0]];
    ctx.strokeStyle = primaryLine ? primaryLine.color : '#64748B';
    ctx.globalAlpha = matches ? 0.52 : 0.14;
    ctx.beginPath();
    ctx.moveTo(st.x, st.y);
    ctx.lineTo(portal.x, portal.y);
    ctx.stroke();
  }
  ctx.restore();
}

function renderDepotLinksAndMarkers(
  ctx: CanvasRenderingContext2D,
  selectedLineId: LineId | 'ALL',
  cam: CameraState,
): void {
  ctx.save();
  for (const depot of DEPOT_LIST) {
    const st = STATIONS[depot.stationId];
    const active =
      selectedLineId === 'ALL' || depot.supportedLines.includes(selectedLineId);
    ctx.globalAlpha = active ? 0.85 : 0.2;

    if (st) {
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = '#4B5E73';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(st.x, st.y);
      ctx.lineTo(depot.x, depot.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Crisp siding box icon
    const s = 10;
    drawRoundedRect(ctx, depot.x - s, depot.y - 6, s * 2, 12, 2.5);
    ctx.fillStyle = '#101821';
    ctx.fill();
    ctx.strokeStyle = COLORS.depotColor;
    ctx.lineWidth = 1.3;
    ctx.stroke();

    // Two tiny rail bars inside depot icon
    ctx.strokeStyle = '#52657A';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(depot.x - 6, depot.y - 2);
    ctx.lineTo(depot.x + 6, depot.y - 2);
    ctx.moveTo(depot.x - 6, depot.y + 2);
    ctx.lineTo(depot.x + 6, depot.y + 2);
    ctx.stroke();

    // Label
    const label = cam.zoom >= 0.82 ? depot.nameJa.replace(/（.*）/, '') : '基地';
    ctx.font = '600 10px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.strokeStyle = COLORS.labelHalo;
    ctx.lineWidth = 3;
    ctx.strokeText(label, depot.x, depot.y + 8);
    ctx.fillStyle = COLORS.depotColor;
    ctx.fillText(label, depot.x, depot.y + 8);
  }
  ctx.restore();
}

function renderTracksAndBlocks(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  options: NetworkRenderOptions,
  cam: CameraState,
  animTimeSec: number,
): void {
  const { selectedLineId, selection, hovered } = options;
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 6.0);

  // Track ordered so secondary lines sit beneath active/filtered line
  const orderedLines = [...LINE_LIST].sort((a, b) => {
    const aSel = selectedLineId === a.id ? 1 : 0;
    const bSel = selectedLineId === b.id ? 1 : 0;
    return aSel - bSel;
  });

  // Deduplicate TSR midpoint labels per physical corridor
  const drawnTsrLabels = new Set<string>();
  const drawnSuspendLabels = new Set<string>();
  const failedBlockMarkers: Array<{ x: number; y: number }> = [];

  for (const line of orderedLines) {
    const isDimmed = selectedLineId !== 'ALL' && selectedLineId !== line.id;
    const n = line.stations.length;
    const segCount = line.isLoop ? n : n - 1;
    const dirs: readonly [DirectionId, DirectionId] = line.directions;

    // Detect tunnel segments (e.g. JO underground, JE Tokyo->Etchujima)
    const tunnelPairs = new Set<string>();
    for (const seg of line.segments) {
      if (seg.isTunnel) {
        tunnelPairs.add(canonicalPairKey(seg.fromStationId, seg.toStationId));
      }
    }

    const baseWidth = isDimmed ? 3.2 : selectedLineId === line.id ? 6.2 : 4.8;
    const casingWidth = baseWidth + 2.4;

    // Pass A: Track bed casing + base official JR line color ribbon
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = isDimmed ? 0.17 : 1.0;

    for (let i = 0; i < segCount; i += 1) {
      const a = line.stations[i];
      const b = line.stations[(i + 1) % n];
      const geom = getCorridorSegmentGeometry(line.id, a, b, 0);
      if (!geom) continue;

      const isSelectedSeg = isSegmentSelected(selection, line.id, a, b);
      const isHoveredSeg = isSegmentHovered(hovered, line.id, a, b);
      const isTunnel = tunnelPairs.has(canonicalPairKey(a, b));

      // Selection / hover outer crisp highlight
      if (isSelectedSeg || isHoveredSeg) {
        ctx.strokeStyle = isSelectedSeg ? COLORS.selection : COLORS.hover;
        ctx.lineWidth = casingWidth + 4.8;
        ctx.globalAlpha = isSelectedSeg ? 0.85 : 0.55;
        ctx.beginPath();
        ctx.moveTo(geom.x1, geom.y1);
        ctx.lineTo(geom.x2, geom.y2);
        ctx.stroke();
        ctx.globalAlpha = isDimmed ? 0.17 : 1.0;
      }

      // Dark casing
      ctx.strokeStyle = COLORS.trackCasing;
      ctx.lineWidth = casingWidth;
      ctx.beginPath();
      ctx.moveTo(geom.x1, geom.y1);
      ctx.lineTo(geom.x2, geom.y2);
      ctx.stroke();

      // Official JR line color
      ctx.strokeStyle = line.color;
      ctx.lineWidth = baseWidth;
      if (isTunnel) {
        ctx.setLineDash([12, 5]);
      } else {
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.moveTo(geom.x1, geom.y1);
      ctx.lineTo(geom.x2, geom.y2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    // Pass B: Live directed block aspect overlays, occupancy, TSR & suspension
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.globalAlpha = isDimmed ? 0.12 : 0.96;

    for (let i = 0; i < segCount; i += 1) {
      const a = line.stations[i];
      const b = line.stations[(i + 1) % n];
      const pairKey = canonicalPairKey(a, b);
      let segHasSuspended = false;
      let segMinTsr: number | null = null;
      let segMidX = 0;
      let segMidY = 0;

      for (const dir of dirs) {
        const isForward = line.isLoop ? dir === 'CW' : dir === 'DOWN';
        const fromId = isForward ? a : b;
        const toId = isForward ? b : a;
        const chain = getDirectedBlockChain(frame.blocks, line.id, fromId, toId);
        if (chain.length === 0) continue;

        const geom = getCorridorSegmentGeometry(line.id, fromId, toId, 1.6);
        if (!geom || geom.len < 1e-3) continue;

        segMidX = (geom.x1 + geom.x2) * 0.5;
        segMidY = (geom.y1 + geom.y2) * 0.5;

        for (const blk of chain) {
          const sx = geom.x1 + geom.dx * blk.startProgress;
          const sy = geom.y1 + geom.dy * blk.startProgress;
          const ex = geom.x1 + geom.dx * blk.endProgress;
          const ey = geom.y1 + geom.dy * blk.endProgress;

          if (blk.suspended) {
            segHasSuspended = true;
            // Clear dark bed + animated red dashed bar
            ctx.strokeStyle = '#1F0C10';
            ctx.lineWidth = isDimmed ? 2.5 : 4.2;
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();

            ctx.strokeStyle = COLORS.suspend;
            ctx.lineWidth = isDimmed ? 1.8 : 2.8;
            ctx.setLineDash([6, 4]);
            ctx.lineDashOffset = -animTimeSec * 14;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.setLineDash([]);
            continue;
          }

          if (blk.tsrSpeedKmh !== null) {
            if (segMinTsr === null || blk.tsrSpeedKmh < segMinTsr) {
              segMinTsr = blk.tsrSpeedKmh;
            }
            ctx.strokeStyle = COLORS.tsr;
            ctx.lineWidth = isDimmed ? 1.5 : 2.6;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          if (blk.signalFailed && !isDimmed) {
            failedBlockMarkers.push({ x: (sx + ex) * 0.5, y: (sy + ey) * 0.5 });
          }

          // Restrictive signal aspect colors overlay the left-hand rail clearly
          if (blk.aspect !== 'G' || blk.occupiedByTrainIds.length > 0) {
            const aspectColor =
              blk.aspect === 'G' ? '#E8F7EE' : ASPECT_COLORS[blk.aspect];
            ctx.strokeStyle = aspectColor;
            ctx.lineWidth = blk.occupiedByTrainIds.length > 0 ? 3.2 : 2.4;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
          } else if (cam.zoom >= 1.0 && !isDimmed) {
            // Subtle green block joint tick at high zoom
            ctx.strokeStyle = 'rgba(36, 201, 122, 0.5)';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(sx - geom.leftNx * 1.4, sy - geom.leftNy * 1.4);
            ctx.lineTo(sx + geom.leftNx * 1.4, sy + geom.leftNy * 1.4);
            ctx.stroke();
          }
        }
      }

      // Draw concise section warning pills once per segment
      if (!isDimmed && segHasSuspended && !drawnSuspendLabels.has(pairKey)) {
        drawnSuspendLabels.add(pairKey);
        drawTinyBadge(ctx, segMidX, segMidY - 12, '抑止', '#450A0A', '#EF4444', '#FCA5A5');
      } else if (
        !isDimmed &&
        segMinTsr !== null &&
        !drawnTsrLabels.has(pairKey) &&
        cam.zoom >= 0.52
      ) {
        drawnTsrLabels.add(pairKey);
        drawTinyBadge(
          ctx,
          segMidX,
          segMidY - 12,
          `徐行${segMinTsr}`,
          '#3B2606',
          '#F59E0B',
          '#FCD34D',
        );
      }
    }
    ctx.restore();
  }

  // Signal failure pulsing markers
  if (failedBlockMarkers.length > 0) {
    ctx.save();
    for (const m of failedBlockMarkers) {
      const r = 6 + pulse * 4;
      ctx.beginPath();
      ctx.arc(m.x, m.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.45 + pulse * 0.45})`;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(m.x, m.y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = '#F59E0B';
      ctx.fill();
      ctx.strokeStyle = '#EF4444';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.restore();
  }
}

function drawTinyBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  text: string,
  bg: string,
  border: string,
  fg: string,
): void {
  ctx.save();
  ctx.font = '700 10px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  const tw = ctx.measureText(text).width;
  const w = tw + 8;
  const h = 15;
  drawRoundedRect(ctx, cx - w * 0.5, cy - h * 0.5, w, h, 3);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.1;
  ctx.stroke();
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy + 0.5);
  ctx.restore();
}

function drawSafetyWarningBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  text: string,
  pulse: number,
): void {
  ctx.save();
  ctx.font = '800 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  const tw = ctx.measureText(text).width;
  const w = tw + 10;
  const h = 15.5;
  drawRoundedRect(ctx, cx - w * 0.5, cy - h * 0.5, w, h, 3);
  ctx.fillStyle = 'rgba(88, 11, 14, 0.96)';
  ctx.fill();
  ctx.strokeStyle = `rgba(239, 68, 68, ${(0.72 + pulse * 0.28).toFixed(3)})`;
  ctx.lineWidth = 1.45;
  ctx.stroke();
  ctx.fillStyle = '#FEE2E2';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy + 0.5);
  ctx.restore();
}

function renderBoundaryPortals(
  ctx: CanvasRenderingContext2D,
  selectedLineId: LineId | 'ALL',
  cam: CameraState,
): void {
  if (cam.zoom < 0.28) return;
  ctx.save();
  ctx.font = '600 11px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  ctx.textBaseline = 'middle';

  for (const portal of BOUNDARY_PORTALS) {
    const matches = selectedLineId === 'ALL' || portal.lineIds.includes(selectedLineId);
    ctx.globalAlpha = matches ? 0.92 : 0.22;

    const lineColor = LINES[portal.lineIds[0]]?.color ?? '#64748B';
    const text = portal.directionLabel;
    const tw = ctx.measureText(text).width;
    const w = tw + 16;
    const h = 19;
    const x = portal.x - w * 0.5;
    const y = portal.y - h * 0.5;

    drawRoundedRect(ctx, x, y, w, h, 4);
    ctx.fillStyle = COLORS.portalBg;
    ctx.fill();
    ctx.strokeStyle = matches ? COLORS.portalBorder : '#1E293B';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Small color dot indicator
    ctx.beginPath();
    ctx.arc(x + 7, portal.y, 2.8, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();

    ctx.fillStyle = COLORS.portalText;
    ctx.textAlign = 'left';
    ctx.fillText(text, x + 13, portal.y + 0.5);
  }
  ctx.restore();
}

function renderMissionTargetRings(
  ctx: CanvasRenderingContext2D,
  activeMissionByStation: Map<string, DispatchMission>,
  selectedLineId: LineId | 'ALL',
  cam: CameraState,
  animTimeSec: number,
): void {
  if (activeMissionByStation.size === 0) return;

  const invScale = clamp(1 / Math.max(0.55, cam.zoom), 0.72, 1.32);

  ctx.save();
  for (const [stId, mission] of activeMissionByStation.entries()) {
    const st = STATIONS[stId];
    if (!st) continue;
    const isLineMatch =
      selectedLineId === 'ALL' ||
      mission.lineId === selectedLineId ||
      lineUsesStation(selectedLineId, stId);
    const isActive = mission.status === 'ACTIVE';
    const isCrit = mission.urgency === 'CRITICAL';
    const rgb = isActive ? '245, 158, 11' : '56, 189, 248';
    const strokeSolid = isActive ? COLORS.missionAmber : COLORS.missionCyan;
    const speed = isCrit ? 1.05 : isActive ? 0.78 : 0.55;
    const baseR = (st.isMajorHub ? 17 : 13) * clamp(invScale * 0.85, 0.8, 1.2);
    const sweepSpan = 26 * clamp(invScale * 0.85, 0.8, 1.25);

    ctx.save();
    ctx.globalAlpha = isLineMatch ? 1.0 : 0.42;

    // Two staggered expanding tactical radar waves
    for (let k = 0; k < 2; k += 1) {
      const phase = (animTimeSec * speed + k * 0.5) % 1;
      const waveR = baseR + phase * sweepSpan;
      const waveAlpha = (1 - phase) * (isCrit ? 0.85 : 0.72);
      ctx.beginPath();
      ctx.arc(st.x, st.y, waveR, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${rgb}, ${waveAlpha.toFixed(3)})`;
      ctx.lineWidth = (isCrit ? 2.4 : 1.9) * clamp(invScale * 0.85, 0.75, 1.2);
      ctx.stroke();
    }

    // Subtle matte fill behind collar so ring pops over dark geography without neon glow
    ctx.beginPath();
    ctx.arc(st.x, st.y, baseR + 4, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${rgb}, 0.08)`;
    ctx.fill();

    // Slowly rotating dashed tactical collar
    const collarR = baseR + 5;
    ctx.save();
    ctx.translate(st.x, st.y);
    ctx.rotate(animTimeSec * (isActive ? 0.55 : -0.35));
    ctx.setLineDash([7 * clamp(invScale * 0.8, 0.75, 1.2), 5 * clamp(invScale * 0.8, 0.75, 1.2)]);
    ctx.beginPath();
    ctx.arc(0, 0, collarR, 0, Math.PI * 2);
    ctx.strokeStyle = strokeSolid;
    ctx.lineWidth = 1.8 * clamp(invScale * 0.8, 0.75, 1.15);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Four crisp cardinal reticle ticks (N/E/S/W)
    const tickIn = collarR + 1.5;
    const tickOut = collarR + 6.5 * clamp(invScale * 0.85, 0.75, 1.15);
    ctx.strokeStyle = strokeSolid;
    ctx.lineWidth = 1.8 * clamp(invScale * 0.8, 0.75, 1.15);
    ctx.beginPath();
    ctx.moveTo(st.x, st.y - tickOut);
    ctx.lineTo(st.x, st.y - tickIn);
    ctx.moveTo(st.x, st.y + tickOut);
    ctx.lineTo(st.x, st.y + tickIn);
    ctx.moveTo(st.x - tickOut, st.y);
    ctx.lineTo(st.x - tickIn, st.y);
    ctx.moveTo(st.x + tickOut, st.y);
    ctx.lineTo(st.x + tickIn, st.y);
    ctx.stroke();

    ctx.restore();
  }
  ctx.restore();
}

function renderStationsAndLabels(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  options: NetworkRenderOptions,
  cam: CameraState,
  animTimeSec: number,
  activeMissionByStation: Map<string, DispatchMission>,
): void {
  const { selectedLineId, selection, hovered } = options;
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 5.0);
  const crowdPulse = 0.5 + 0.5 * Math.sin(animTimeSec * 6.4);
  const crowds = frame.stationCrowds;

  // Track active incident stations so their labels always stay visible
  const incidentStationIds = new Set<string>();
  for (const inc of frame.incidents) {
    if (!inc.active || inc.resolved) continue;
    if (inc.stationId) incidentStationIds.add(inc.stationId);
    if (inc.toStationId) incidentStationIds.add(inc.toStationId);
  }

  // Gauge scale keeps bar sleek (~34x5px at zoom 1.0) and legible at overview zoom
  const gaugeScale = clamp(1 / Math.pow(Math.max(0.4, cam.zoom), 0.55), 0.74, 1.45);
  const gaugeW = 34 * gaugeScale;
  const gaugeH = 5 * gaugeScale;
  const gaugeRenderedStations = new Set<string>();

  // Pass 1: Station nodes & rings
  const stationsList = Object.values(STATIONS);
  // Draw standard stations first, major hubs on top
  stationsList.sort((a, b) => Number(a.isMajorHub) - Number(b.isMajorHub));

  for (const st of stationsList) {
    const isLineMatch = selectedLineId === 'ALL' || lineUsesStation(selectedLineId, st.id);
    const isSelected = selection.kind === 'STATION' && selection.stationId === st.id;
    const isHovered = hovered?.kind === 'STATION' && hovered.stationId === st.id;
    const isHeld = Boolean(frame.stationHeld[st.id]);
    const crowd = crowds?.[st.id];
    const isRestricted = Boolean(crowd?.entryRestricted);
    const hasMission = activeMissionByStation.has(st.id);

    ctx.save();
    ctx.globalAlpha =
      isLineMatch || isSelected || isHovered || isHeld || isRestricted || hasMission ? 1.0 : 0.25;

    // Held-station pulsing red outer ring
    if (isHeld) {
      ctx.beginPath();
      ctx.arc(st.x, st.y, (st.isMajorHub ? 14 : 10) + pulse * 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.55 + pulse * 0.4})`;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Selected / hover crisp halo ring
    if (isSelected || isHovered) {
      ctx.beginPath();
      ctx.arc(st.x, st.y, st.isMajorHub ? 13.5 : 9.5, 0, Math.PI * 2);
      ctx.strokeStyle = isSelected ? COLORS.selection : COLORS.hover;
      ctx.lineWidth = isSelected ? 2.4 : 1.7;
      ctx.stroke();
    }

    if (st.isJunction) {
      // Hebikubo Junction diamond interlocking symbol
      const r = 8.5;
      ctx.save();
      ctx.translate(st.x, st.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = '#182230';
      ctx.fillRect(-r, -r, r * 2, r * 2);
      ctx.strokeStyle = isHeld ? COLORS.fault : '#F2C94C';
      ctx.lineWidth = 2.1;
      ctx.strokeRect(-r, -r, r * 2, r * 2);
      ctx.fillStyle = '#F2C94C';
      ctx.fillRect(-3, -3, 6, 6);
      ctx.restore();
    } else if (st.isMajorHub) {
      // Authentic double-ring white/slate major hub badge
      ctx.beginPath();
      ctx.arc(st.x, st.y, 8.8, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.stationDark;
      ctx.fill();
      ctx.strokeStyle = isHeld ? COLORS.fault : COLORS.hubRingOuter;
      ctx.lineWidth = 2.6;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(st.x, st.y, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = isHeld ? '#FCA5A5' : COLORS.hubRingOuter;
      ctx.fill();
    } else {
      // Crisp standard station dot
      const r = 4.4;
      const lineKeys = Object.keys(st.numbers) as LineId[];
      const accent =
        selectedLineId !== 'ALL' && st.numbers[selectedLineId]
          ? LINES[selectedLineId].color
          : lineKeys.length === 1
            ? LINES[lineKeys[0]].color
            : COLORS.stationFill;

      ctx.beginPath();
      ctx.arc(st.x, st.y, r + 1.1, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.trackCasing;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(st.x, st.y, r, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.stationDark;
      ctx.fill();
      ctx.strokeStyle = isHeld ? COLORS.fault : accent;
      ctx.lineWidth = 2.0;
      ctx.stroke();
    }

    if (isHeld) {
      drawTinyBadge(ctx, st.x, st.y - (st.isMajorHub ? 20 : 15), '抑止', '#450A0A', '#EF4444', '#FCA5A5');
    }

    // Track which stations render a platform crowding gauge for label clearance
    if (shouldShowCrowdGauge(st, crowd)) {
      gaugeRenderedStations.add(st.id);
    }
    ctx.restore();
  }

  // Pass 2: Zoom-aware, decluttered Japanese station labels with screen-space box collision check
  const occupiedRects: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const labelCandidates = [...stationsList].sort((a, b) => {
    const score = (s: StationDef): number => {
      if (selection.kind === 'STATION' && selection.stationId === s.id) return 0;
      if (hovered?.kind === 'STATION' && hovered.stationId === s.id) return 1;
      if (frame.stationHeld[s.id]) return 2;
      if (crowds?.[s.id]?.entryRestricted) return 3;
      if (activeMissionByStation.has(s.id)) return 4;
      if (incidentStationIds.has(s.id)) return 5;
      if (s.isMajorHub) return 6;
      if (selectedLineId !== 'ALL' && lineUsesStation(selectedLineId, s.id)) return 7;
      if (ALWAYS_PRIORITY_STATIONS.has(s.id)) return 8;
      return 9;
    };
    return score(a) - score(b);
  });

  ctx.save();
  for (const st of labelCandidates) {
    const isLineMatch = selectedLineId === 'ALL' || lineUsesStation(selectedLineId, st.id);
    const isRestricted = Boolean(crowds?.[st.id]?.entryRestricted);
    const hasMission = activeMissionByStation.has(st.id);
    const isForced =
      (selection.kind === 'STATION' && selection.stationId === st.id) ||
      (hovered?.kind === 'STATION' && hovered.stationId === st.id) ||
      Boolean(frame.stationHeld[st.id]) ||
      isRestricted ||
      hasMission ||
      incidentStationIds.has(st.id);

    // LOD rules
    if (!isForced) {
      if (selectedLineId !== 'ALL' && !isLineMatch) continue;
      if (cam.zoom < 0.56 && !ALWAYS_PRIORITY_STATIONS.has(st.id) && !(selectedLineId !== 'ALL' && isLineMatch)) {
        continue;
      }
    }

    const fontSize = st.isMajorHub
      ? clamp(13.5 / Math.pow(Math.max(0.45, cam.zoom), 0.16), 11.5, 16)
      : clamp(11 / Math.pow(Math.max(0.45, cam.zoom), 0.12), 9.5, 13);
    const weight = st.isMajorHub ? '700' : '500';
    ctx.font = `${weight} ${fontSize.toFixed(1)}px "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif`;

    const showCode =
      cam.zoom >= 0.86 &&
      selectedLineId !== 'ALL' &&
      Boolean(st.numbers[selectedLineId]);
    const labelText = showCode ? `${st.nameJa} (${st.numbers[selectedLineId]})` : st.nameJa;
    const tw = ctx.measureText(labelText).width;
    const th = fontSize + 2;

    const dir = STATION_LABEL_DIR[st.id] ?? 'R';
    const gap = st.isMajorHub ? 13 : 9;
    const hasGauge = gaugeRenderedStations.has(st.id);
    const bottomGaugeExtra =
      hasGauge && (dir === 'B' || dir === 'BL' || dir === 'BR') ? gaugeH + 6 : 0;
    // Extra clearance east of east spine for parallel JT/JJ/JO lines
    const eastExtra =
      ['ueno', 'tokyo', 'shimbashi', 'shinagawa'].includes(st.id) && dir === 'R' ? 18 : 0;
    const westExtra =
      ['ueno', 'tokyo', 'shimbashi', 'yurakucho', 'hamamatsucho', 'tamachi', 'takanawa-gateway', 'kanda', 'okachimachi'].includes(st.id) &&
      dir === 'L'
        ? 8
        : 0;

    let tx = st.x;
    let ty = st.y;
    let align: CanvasTextAlign = 'left';
    let baseline: CanvasTextBaseline = 'middle';

    switch (dir) {
      case 'L':
        tx = st.x - gap - westExtra;
        align = 'right';
        break;
      case 'R':
        tx = st.x + gap + eastExtra;
        align = 'left';
        break;
      case 'T':
        ty = st.y - gap;
        align = 'center';
        baseline = 'bottom';
        break;
      case 'B':
        ty = st.y + gap + bottomGaugeExtra;
        align = 'center';
        baseline = 'top';
        break;
      case 'TL':
        tx = st.x - gap * 0.78;
        ty = st.y - gap * 0.72;
        align = 'right';
        baseline = 'bottom';
        break;
      case 'TR':
        tx = st.x + gap * 0.78;
        ty = st.y - gap * 0.72;
        align = 'left';
        baseline = 'bottom';
        break;
      case 'BL':
        tx = st.x - gap * 0.78;
        ty = st.y + gap * 0.72 + bottomGaugeExtra;
        align = 'right';
        baseline = 'top';
        break;
      case 'BR':
        tx = st.x + gap * 0.78;
        ty = st.y + gap * 0.72 + bottomGaugeExtra;
        align = 'left';
        baseline = 'top';
        break;
    }

    // Approximate world bounding box for collision avoidance at lower zooms
    const rx1 = align === 'left' ? tx : align === 'right' ? tx - tw : tx - tw * 0.5;
    const ry1 = baseline === 'top' ? ty : baseline === 'bottom' ? ty - th : ty - th * 0.5;
    const rect = { x1: rx1 - 2, y1: ry1 - 1, x2: rx1 + tw + 2, y2: ry1 + th + 1 };

    // At zoom >= 0.85 show ALL station names smoothly; below 0.85 avoid overlapping clutter
    if (!isForced && cam.zoom < 0.85) {
      let overlaps = false;
      for (const other of occupiedRects) {
        if (
          rect.x1 < other.x2 &&
          rect.x2 > other.x1 &&
          rect.y1 < other.y2 &&
          rect.y2 > other.y1
        ) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
    }
    occupiedRects.push(rect);

    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.globalAlpha = isLineMatch || isForced ? 1.0 : 0.34;
    ctx.lineWidth = st.isMajorHub ? 4.2 : 3.2;
    ctx.strokeStyle = COLORS.labelHalo;
    ctx.lineJoin = 'round';
    ctx.strokeText(labelText, tx, ty);
    ctx.fillStyle = st.isJunction
      ? '#F2C94C'
      : frame.stationHeld[st.id]
        ? '#FCA5A5'
        : COLORS.labelText;
    ctx.fillText(labelText, tx, ty);
  }
  ctx.restore();

  // Pass 3: Sleek miniature platform crowding gauges + compact `入場規制` badges
  if (gaugeRenderedStations.size > 0) {
    const borderW = Math.max(0.85, 1.0 * clamp(gaugeScale * 0.8, 0.8, 1.2));
    ctx.save();
    for (const st of stationsList) {
      if (!gaugeRenderedStations.has(st.id)) continue;
      const crowd = crowds?.[st.id];
      const crowdPct = clamp(crowd?.crowdPct ?? 0, 0, 100);
      const isRestricted = Boolean(crowd?.entryRestricted);
      const isCritical = isRestricted || crowdPct >= 80;
      const isLineMatch = selectedLineId === 'ALL' || lineUsesStation(selectedLineId, st.id);
      const isSelected = selection.kind === 'STATION' && selection.stationId === st.id;
      const isHovered = hovered?.kind === 'STATION' && hovered.stationId === st.id;
      const hasMission = activeMissionByStation.has(st.id);

      const gx = st.x - gaugeW * 0.5;
      const gy = st.y + (st.isMajorHub ? 13 : 9);
      const fillColor = getCrowdBarColor(crowdPct, isRestricted);

      ctx.save();
      ctx.globalAlpha =
        isLineMatch || isSelected || isHovered || isRestricted || hasMission ? 0.96 : 0.25;

      // Dark matte frame with hairline border
      drawRoundedRect(ctx, gx, gy, gaugeW, gaugeH, 1.8 * gaugeScale);
      ctx.fillStyle = COLORS.crowdFrameBg;
      ctx.fill();

      // Inner proportional fill
      const pad = borderW;
      const innerMaxW = Math.max(0, gaugeW - pad * 2);
      const fillW = crowdPct > 0 ? Math.max(1.5, innerMaxW * (crowdPct / 100)) : 0;
      if (fillW > 0) {
        ctx.save();
        if (isCritical) {
          ctx.globalAlpha *= 0.72 + crowdPulse * 0.28;
        }
        drawRoundedRect(ctx, gx + pad, gy + pad, fillW, Math.max(1, gaugeH - pad * 2), 1.1 * gaugeScale);
        ctx.fillStyle = fillColor;
        ctx.fill();
        ctx.restore();
      }

      // Crisp border (pulses crimson at >=80% or entryRestricted)
      drawRoundedRect(ctx, gx, gy, gaugeW, gaugeH, 1.8 * gaugeScale);
      ctx.strokeStyle = isCritical
        ? `rgba(239, 68, 68, ${(0.58 + crowdPulse * 0.42).toFixed(3)})`
        : COLORS.crowdFrameBorder;
      ctx.lineWidth = isCritical ? borderW * 1.3 : borderW;
      ctx.stroke();

      // Entry restriction badge right beside the gauge
      if (isRestricted) {
        ctx.save();
        const badgeFontPx = clamp(9.2 * gaugeScale, 7.8, 12);
        ctx.font = `700 ${badgeFontPx.toFixed(1)}px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif`;
        const text = '入場規制';
        const tw = ctx.measureText(text).width;
        const bw = tw + 7 * gaugeScale;
        const bh = Math.max(13 * gaugeScale, gaugeH + 6);
        const bx = gx + gaugeW + 3.5 * gaugeScale;
        const by = gy + gaugeH * 0.5 - bh * 0.5;
        drawRoundedRect(ctx, bx, by, bw, bh, 2.5 * gaugeScale);
        ctx.fillStyle = 'rgba(69, 10, 10, 0.95)';
        ctx.fill();
        ctx.strokeStyle = `rgba(239, 68, 68, ${(0.65 + crowdPulse * 0.35).toFixed(3)})`;
        ctx.lineWidth = Math.max(1, 1.1 * gaugeScale * 0.85);
        ctx.stroke();
        ctx.fillStyle = '#FECACA';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, bx + bw * 0.5, by + bh * 0.5 + 0.3);
        ctx.restore();
      }

      ctx.restore();
    }
    ctx.restore();
  }
}

function renderTrains(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  options: NetworkRenderOptions,
  cam: CameraState,
  animTimeSec: number,
): void {
  const { selectedLineId, selection, hovered } = options;
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 6.5);
  const activeTrains = frame.trains.filter(isTrainActive);

  // Draw dimmed trains first, active/selected/faulted trains on top
  activeTrains.sort((a, b) => {
    const score = (t: TrainState): number => {
      if (selection.kind === 'TRAIN' && selection.trainId === t.id) return 5;
      if (hovered?.kind === 'TRAIN' && hovered.train.id === t.id) return 4;
      if (t.state === 'FAULTED') return 3;
      if (t.state === 'HELD' || t.heldByDispatcher) return 2;
      if (selectedLineId !== 'ALL' && t.lineId === selectedLineId) return 1;
      return 0;
    };
    return score(a) - score(b);
  });

  // Keep capsule physical footprint readable across zooms
  const invScale = clamp(1 / Math.max(0.45, cam.zoom), 0.72, 1.85);
  const capLen = (cam.zoom < 0.65 ? 16 : 20) * clamp(invScale * 0.68, 0.75, 1.28);
  const capWid = (cam.zoom < 0.65 ? 9 : 10.5) * clamp(invScale * 0.68, 0.75, 1.28);

  const labelTags: Array<{
    train: TrainState;
    x: number;
    y: number;
    isSelected: boolean;
    isHovered: boolean;
  }> = [];

  for (const train of activeTrains) {
    const line = LINES[train.lineId];
    if (!line) continue;

    const isDimmed = selectedLineId !== 'ALL' && train.lineId !== selectedLineId;
    const isSelected = selection.kind === 'TRAIN' && selection.trainId === train.id;
    const isHovered = hovered?.kind === 'TRAIN' && hovered.train.id === train.id;
    const isHeld = train.state === 'HELD' || train.heldByDispatcher;
    const isFaulted = train.state === 'FAULTED';
    const isWaiting = train.state === 'WAITING_SIGNAL';

    const pose = getRenderedTrainPose(train, frame.blocks);

    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.rotate(pose.angle);
    ctx.globalAlpha = isDimmed && !isSelected && !isHovered ? 0.2 : 1.0;

    // FAULTED pulsing red ring
    if (isFaulted) {
      ctx.beginPath();
      ctx.ellipse(0, 0, capLen * 0.72 + pulse * 4, capWid * 0.9 + pulse * 4, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.5 + pulse * 0.5})`;
      ctx.lineWidth = 2.4;
      ctx.stroke();
    } else if (isHeld) {
      // HELD amber ring
      ctx.beginPath();
      ctx.ellipse(0, 0, capLen * 0.68 + 2.5, capWid * 0.85 + 2.5, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(245, 158, 11, ${0.65 + pulse * 0.3})`;
      ctx.lineWidth = 2.1;
      ctx.stroke();
    }

    // Selection / hover outline
    if (isSelected || isHovered) {
      drawRoundedRect(
        ctx,
        -capLen * 0.5 - 3.5,
        -capWid * 0.5 - 3.5,
        capLen + 7,
        capWid + 7,
        (capWid + 7) * 0.4,
      );
      ctx.strokeStyle = isSelected ? COLORS.selection : COLORS.hover;
      ctx.lineWidth = isSelected ? 2.2 : 1.5;
      ctx.stroke();
    }

    // Directional capsule body (pointed nose forward along +x)
    const hl = capLen * 0.5;
    const hw = capWid * 0.5;
    ctx.beginPath();
    ctx.moveTo(-hl + hw * 0.6, -hw);
    ctx.lineTo(hl - hw * 0.9, -hw);
    ctx.lineTo(hl + 1.5, 0);
    ctx.lineTo(hl - hw * 0.9, hw);
    ctx.lineTo(-hl + hw * 0.6, hw);
    ctx.quadraticCurveTo(-hl, hw, -hl, 0);
    ctx.quadraticCurveTo(-hl, -hw, -hl + hw * 0.6, -hw);
    ctx.closePath();

    ctx.fillStyle = isFaulted ? '#B91C1C' : line.color;
    ctx.fill();
    ctx.strokeStyle = COLORS.trackCasing;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Crisp direction arrow / inner status dot inside capsule
    if (isWaiting) {
      // Thin red nose dot when waiting for signal
      ctx.beginPath();
      ctx.arc(hl - 2.6, 0, 2.3, 0, Math.PI * 2);
      ctx.fillStyle = '#EF4444';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 0.7;
      ctx.stroke();
    } else if (isHeld) {
      ctx.beginPath();
      ctx.arc(0, 0, 2.1, 0, Math.PI * 2);
      ctx.fillStyle = '#FEF3C7';
      ctx.fill();
    } else {
      const ink = contrastTextColor(isFaulted ? '#B91C1C' : line.color);
      ctx.fillStyle = ink;
      ctx.beginPath();
      ctx.moveTo(hl - 4.5, 0);
      ctx.lineTo(hl - 8.5, -2.5);
      ctx.lineTo(hl - 8.5, 2.5);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();

    // Queue upright readable trainNumber + delay pill tag at zoom >= 0.75 or critical/selected
    const showTag =
      (!isDimmed || isSelected || isHovered) &&
      (cam.zoom >= 0.75 ||
        isSelected ||
        isHovered ||
        isFaulted ||
        (isHeld && cam.zoom >= 0.55) ||
        (train.delaySec >= 300 && cam.zoom >= 0.58));
    if (showTag) {
      labelTags.push({
        train,
        x: pose.x,
        y: pose.y,
        isSelected,
        isHovered,
      });
    }
  }

  // Pass 2: Upright legible trainNumber + delay badges
  if (labelTags.length > 0) {
    ctx.save();
    ctx.font = '700 10px ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';

    for (const tag of labelTags) {
      const { train, x, y, isSelected, isHovered } = tag;
      const line = LINES[train.lineId];
      const delayMin = train.delaySec >= 60 ? Math.floor(train.delaySec / 60) : 0;
      const numText = train.trainNumber;
      const delayText = delayMin > 0 ? `+${delayMin}` : '';

      const numW = ctx.measureText(numText).width;
      const delayW = delayText ? ctx.measureText(delayText).width + 6 : 0;
      const w = numW + delayW + 10;
      const h = 15;
      const px = x - w * 0.5;
      const py = y - capWid * 0.5 - h - 4;

      drawRoundedRect(ctx, px, py, w, h, 3);
      ctx.fillStyle = 'rgba(11, 16, 22, 0.9)';
      ctx.fill();
      ctx.strokeStyle = isSelected
        ? COLORS.selection
        : isHovered
          ? COLORS.hover
          : train.state === 'FAULTED'
            ? COLORS.fault
            : train.state === 'HELD' || train.heldByDispatcher
              ? COLORS.held
              : line?.color ?? '#64748B';
      ctx.lineWidth = isSelected ? 1.5 : 1.0;
      ctx.stroke();

      // Left color stripe
      ctx.fillStyle = line?.color ?? '#64748B';
      ctx.fillRect(px + 1, py + 1.5, 2.5, h - 3);

      ctx.fillStyle = '#F1F5F9';
      ctx.textAlign = 'left';
      ctx.fillText(numText, px + 6, py + h * 0.5 + 0.5);

      if (delayText) {
        const dx = px + 6 + numW + 3;
        drawRoundedRect(ctx, dx, py + 2, delayW - 2, h - 4, 2);
        ctx.fillStyle = delayMin >= 5 ? '#991B1B' : '#78350F';
        ctx.fill();
        ctx.fillStyle = delayMin >= 5 ? '#FECACA' : '#FDE68A';
        ctx.textAlign = 'center';
        ctx.fillText(delayText, dx + (delayW - 2) * 0.5, py + h * 0.5 + 0.5);
      }
    }
    ctx.restore();
  }
}

function renderIncidents(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  selectedLineId: LineId | 'ALL',
  animTimeSec: number,
): void {
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 4.8);
  const trainById = new Map<string, TrainState>();
  for (const t of frame.trains) {
    trainById.set(t.id, t);
  }

  for (const inc of frame.incidents) {
    if (!inc.active || inc.resolved) continue;
    const isDimmed =
      selectedLineId !== 'ALL' && inc.lineId !== null && inc.lineId !== selectedLineId;

    let x: number | null = null;
    let y: number | null = null;
    if (inc.trainId) {
      const tr = trainById.get(inc.trainId);
      if (tr) {
        const pose = getRenderedTrainPose(tr, frame.blocks);
        x = pose.x;
        y = pose.y;
      }
    }
    if (x === null && inc.stationId && inc.toStationId) {
      const a = STATIONS[inc.stationId];
      const b = STATIONS[inc.toStationId];
      if (a && b) {
        if (inc.lineId) {
          const geom = getCorridorSegmentGeometry(inc.lineId, inc.stationId, inc.toStationId, 0);
          if (geom) {
            x = (geom.x1 + geom.x2) * 0.5;
            y = (geom.y1 + geom.y2) * 0.5;
          }
        }
        if (x === null) {
          x = (a.x + b.x) * 0.5;
          y = (a.y + b.y) * 0.5;
        }
      }
    }
    if (x === null && inc.stationId) {
      const st = STATIONS[inc.stationId];
      if (st) {
        x = st.x;
        y = st.y;
      }
    }
    if (x === null || y === null) continue;

    const needsSafetyClearance = Boolean(inc.requiresSafetyClearance && !inc.safetyCleared);
    const isCrit = needsSafetyClearance || inc.severity === 'CRITICAL' || inc.severity === 'HIGH';
    const baseColor = isCrit ? '#EF4444' : '#F59E0B';
    const r = 10 + pulse * 5;

    ctx.save();
    ctx.globalAlpha = isDimmed ? (needsSafetyClearance ? 0.68 : 0.3) : 1.0;

    // Expanding diamond pulse ring
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4);
    ctx.strokeStyle = isCrit
      ? `rgba(239, 68, 68, ${0.28 + (1 - pulse) * 0.5})`
      : `rgba(245, 158, 11, ${0.28 + (1 - pulse) * 0.45})`;
    ctx.lineWidth = 2.0;
    ctx.strokeRect(-r, -r, r * 2, r * 2);

    // Core crisp diamond marker
    const core = 6.2;
    ctx.fillStyle = isCrit ? '#450A0A' : '#451A03';
    ctx.fillRect(-core, -core, core * 2, core * 2);
    ctx.strokeStyle = baseColor;
    ctx.lineWidth = 2.0;
    ctx.strokeRect(-core, -core, core * 2, core * 2);
    ctx.restore();

    // Exclamation mark inside diamond
    ctx.fillStyle = isCrit ? '#FECACA' : '#FDE68A';
    ctx.font = '800 9px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', x, y + 0.5);

    // Short Japanese incident badge above
    const label = getIncidentTypeShortLabel(inc, !needsSafetyClearance);
    drawTinyBadge(
      ctx,
      x,
      y - 23,
      label,
      isCrit ? 'rgba(69, 10, 10, 0.94)' : 'rgba(69, 26, 3, 0.94)',
      baseColor,
      isCrit ? '#FECACA' : '#FDE68A',
    );

    // Fatal-hazard crimson sub-tag beneath diamond while site safety confirmation is pending
    if (needsSafetyClearance) {
      const subLabel = inc.protectionRadioActive ? '防護無線' : '確認中・再開厳禁';
      drawSafetyWarningBadge(ctx, x, y + 23, subLabel, pulse);
    }
    ctx.restore();
  }
}

function renderMissionBadges(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  activeMissionByStation: Map<string, DispatchMission>,
  selectedLineId: LineId | 'ALL',
  animTimeSec: number,
): void {
  if (activeMissionByStation.size === 0) return;

  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 5.2);
  const incidentStationIds = new Set<string>();
  for (const inc of frame.incidents) {
    if (!inc.active || inc.resolved) continue;
    if (inc.stationId && !inc.toStationId && !inc.trainId) {
      incidentStationIds.add(inc.stationId);
    }
  }

  ctx.save();
  for (const [stId, mission] of activeMissionByStation.entries()) {
    const st = STATIONS[stId];
    if (!st) continue;
    const isLineMatch =
      selectedLineId === 'ALL' ||
      mission.lineId === selectedLineId ||
      lineUsesStation(selectedLineId, stId);
    const isActive = mission.status === 'ACTIVE';
    const isHeld = Boolean(frame.stationHeld[stId]);
    const hasStationInc = incidentStationIds.has(stId);

    // Stack neatly above `抑止` and incident badges to prevent label overlap
    let yOffset = st.isMajorHub ? 22 : 17;
    if (isHeld) yOffset += 16;
    if (hasStationInc) yOffset += 17;

    const label = isActive ? '要請' : '追跡';
    const bg = isActive ? 'rgba(58, 34, 6, 0.96)' : 'rgba(8, 38, 56, 0.96)';
    const border = isActive
      ? `rgba(245, 158, 11, ${(0.7 + pulse * 0.3).toFixed(3)})`
      : COLORS.missionCyan;
    const fg = isActive ? '#FDE68A' : '#BAE6FD';

    ctx.globalAlpha = isLineMatch ? 1.0 : 0.55;
    drawTinyBadge(ctx, st.x, st.y - yOffset, label, bg, border, fg);
  }
  ctx.restore();
}

function renderScorePopups(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  cam: CameraState,
  popups: ScorePopupEvent[] | undefined,
): void {
  if (!popups || popups.length === 0) {
    if (POPUP_START_MS.size > 0) POPUP_START_MS.clear();
    return;
  }

  const nowMs = performance.now();
  const activeIds = new Set<string>();
  const stackByCoord = new Map<string, number>();

  ctx.save();
  ctx.font = '700 12px "Hiragino Sans", "Noto Sans JP", ui-monospace, Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  for (const popup of popups) {
    activeIds.add(popup.id);
    let startMs = POPUP_START_MS.get(popup.id);
    if (startMs === undefined) {
      startMs = nowMs;
      POPUP_START_MS.set(popup.id, startMs);
    }

    const durationSec = Math.max(0.5, popup.durationRealSec || 2.2);
    const elapsedSec = (nowMs - startMs) * 0.001;
    if (elapsedSec < 0 || elapsedSec >= durationSec) continue;

    const t = clamp(elapsedSec / durationSec, 0, 1);
    const easeOut = 1 - Math.pow(1 - t, 3);
    const fadeIn = clamp(t / 0.08, 0.35, 1);
    const fadeOut = t > 0.62 ? clamp((1 - t) / 0.38, 0, 1) : 1;
    const alpha = fadeIn * fadeOut;
    if (alpha <= 0.01) continue;

    const coordKey = `${Math.round(popup.x / 12)}:${Math.round(popup.y / 12)}`;
    const stackIdx = stackByCoord.get(coordKey) ?? 0;
    stackByCoord.set(coordKey, stackIdx + 1);

    const sp = worldToScreen(popup.x, popup.y, cam, viewW, viewH);
    const cx = sp.x;
    const cy = sp.y - 22 - easeOut * 44 - stackIdx * 24;
    if (cx < -160 || cx > viewW + 160 || cy < -60 || cy > viewH + 60) continue;

    const palette =
      popup.tone === 'GOOD'
        ? { bg: 'rgba(9, 20, 17, 0.94)', border: '#10B981', accent: '#10B981', fg: COLORS.popupGood }
        : popup.tone === 'WARN'
          ? { bg: 'rgba(26, 18, 7, 0.94)', border: '#F59E0B', accent: '#F59E0B', fg: COLORS.popupWarn }
          : { bg: 'rgba(30, 10, 13, 0.94)', border: '#EF4444', accent: '#EF4444', fg: COLORS.popupBad };

    const tw = ctx.measureText(popup.text).width;
    const pw = tw + 18;
    const ph = 22;
    const popScale = t < 0.1 ? 0.9 + (t / 0.1) * 0.1 : 1.0;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    ctx.scale(popScale, popScale);

    // Subtle crisp drop backing for readability over bright tracks
    drawRoundedRect(ctx, -pw * 0.5, -ph * 0.5 + 1.5, pw, ph, 5);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
    ctx.fill();

    // Matte dark pill backing
    drawRoundedRect(ctx, -pw * 0.5, -ph * 0.5, pw, ph, 5);
    ctx.fillStyle = palette.bg;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1.3;
    ctx.stroke();

    // Left semantic accent stripe
    ctx.fillStyle = palette.accent;
    ctx.fillRect(-pw * 0.5 + 2.5, -ph * 0.5 + 4, 2.5, ph - 8);

    // Legible popup text with thin dark stroke halo
    const tx = -pw * 0.5 + 10;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = '#090E14';
    ctx.strokeText(popup.text, tx, 0.5);
    ctx.fillStyle = palette.fg;
    ctx.fillText(popup.text, tx, 0.5);

    ctx.restore();
  }

  // Prune timestamps for popups that have left the frame buffer
  for (const id of POPUP_START_MS.keys()) {
    if (!activeIds.has(id)) POPUP_START_MS.delete(id);
  }
  ctx.restore();
}

/** Real-time recovery wave start timestamps (ms via `performance.now()`). */
const WAVE_START_MS = new Map<string, number>();

function renderRecoveryWaves(
  ctx: CanvasRenderingContext2D,
  waves: RecoveryWaveEvent[] | undefined,
): void {
  if (!waves || waves.length === 0) {
    if (WAVE_START_MS.size > 0) WAVE_START_MS.clear();
    return;
  }

  const nowMs = performance.now();
  const activeIds = new Set<string>();

  ctx.save();
  for (const w of waves) {
    activeIds.add(w.id);
    let startMs = WAVE_START_MS.get(w.id);
    if (startMs === undefined) {
      startMs = nowMs;
      WAVE_START_MS.set(w.id, startMs);
    }

    const dur = Math.max(0.4, w.durationRealSec || 1.6);
    const elapsed = (nowMs - startMs) * 0.001;
    if (elapsed < 0 || elapsed >= dur) continue;

    const t = clamp(elapsed / dur, 0, 1);
    const easeOut = 1 - Math.pow(1 - t, 3);
    const r1 = 14 + easeOut * 60;
    const r2 = 10 + clamp((t - 0.14) / 0.86, 0, 1) * 48;
    const alpha = (1 - t) * 0.72;

    ctx.strokeStyle = w.color || '#34D399';
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.arc(w.x, w.y, r1, 0, Math.PI * 2);
    ctx.stroke();

    if (t > 0.14) {
      ctx.globalAlpha = alpha * 0.6;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(w.x, w.y, r2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  for (const id of WAVE_START_MS.keys()) {
    if (!activeIds.has(id)) WAVE_START_MS.delete(id);
  }
  ctx.restore();
}

function renderPreviewHighlight(
  ctx: CanvasRenderingContext2D,
  preview: NetworkRenderOptions['previewHighlight'],
  animTimeSec: number,
): void {
  if (!preview) return;
  const targetId = preview.stationId || preview.depotStationId;
  if (!targetId) return;
  const st = STATIONS[targetId];
  if (!st) return;

  const isDepot = Boolean(preview.depotStationId && !preview.stationId);
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 6.0);
  const r = 18 + pulse * 6;
  const color = isDepot ? '#FBBF24' : '#38BDF8';

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.4;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.arc(st.x, st.y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  drawTinyBadge(
    ctx,
    st.x,
    st.y - r - 10,
    isDepot ? '出区元' : '折返先',
    isDepot ? 'rgba(69, 26, 3, 0.94)' : 'rgba(8, 47, 73, 0.94)',
    color,
    isDepot ? '#FDE68A' : '#BAE6FD',
  );
  ctx.restore();
}

function isTrainNearSafetyBlock(train: TrainState, incidents: IncidentState[]): boolean {
  for (const inc of incidents) {
    if (!inc.active || inc.resolved) continue;
    const isLock = Boolean(
      (inc.requiresSafetyClearance && !inc.safetyCleared) || inc.protectionRadioActive,
    );
    if (!isLock) continue;
    if (inc.trainId === train.id) return true;
    if (inc.lineId && inc.lineId !== train.lineId) continue;
    if (inc.blockIds.includes(train.currentBlockId)) return true;
    if (inc.stationId && (train.currentStationId === inc.stationId || train.nextStationId === inc.stationId)) {
      return true;
    }
  }
  return false;
}

function renderBunchingMarkers(
  ctx: CanvasRenderingContext2D,
  frame: LiveRenderFrame,
  options: NetworkRenderOptions,
  cam: CameraState,
  animTimeSec: number,
): void {
  // Group active trains by lineId + direction and track their block station pairs
  const activeByKey = new Map<string, TrainState[]>();
  for (const tr of frame.trains) {
    if (!isTrainActive(tr)) continue;
    if (tr.state === 'FAULTED') continue;
    if (options.selectedLineId !== 'ALL' && tr.lineId !== options.selectedLineId) continue;
    const key = `${tr.lineId}:${tr.direction}`;
    const list = activeByKey.get(key);
    if (list) list.push(tr);
    else activeByKey.set(key, [tr]);
  }

  const bunchedIds = new Set<string>();
  for (const list of activeByKey.values()) {
    // 1. Stranded between stations >= 60s (excluding safety-check stops)
    for (const tr of list) {
      if ((tr.betweenStationStoppedSec ?? 0) >= 60 && !isTrainNearSafetyBlock(tr, frame.incidents)) {
        bunchedIds.add(tr.id);
      }
    }
    if (list.length < 2) continue;
    // 2. Adjacent-station bunching (two same-line same-dir trains occupying consecutive blocks)
    const idxByTrain = new Map<string, number>();
    for (const tr of list) {
      idxByTrain.set(tr.id, tr.routeStationIndex);
    }
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i];
      if (isTrainNearSafetyBlock(a, frame.incidents)) continue;
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j];
        if (isTrainNearSafetyBlock(b, frame.incidents)) continue;
        const aBlk = frame.blocks[a.currentBlockId];
        const bBlk = frame.blocks[b.currentBlockId];
        const sameBlock = a.currentBlockId === b.currentBlockId;
        const adjacent =
          aBlk &&
          bBlk &&
          (aBlk.toStationId === bBlk.fromStationId || bBlk.toStationId === aBlk.fromStationId) &&
          Math.abs((idxByTrain.get(a.id) ?? 0) - (idxByTrain.get(b.id) ?? 0)) <= 1;
        if (sameBlock || adjacent) {
          bunchedIds.add(a.id);
          bunchedIds.add(b.id);
        }
      }
    }
  }

  if (bunchedIds.size === 0) return;

  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 4.2);
  let drawnBadges = 0;
  ctx.save();
  for (const tr of frame.trains) {
    if (!bunchedIds.has(tr.id)) continue;
    const pose = getRenderedTrainPose(tr, frame.blocks);
    const r = 12 + pulse * 4;
    ctx.strokeStyle = `rgba(245, 158, 11, ${(0.35 + (1 - pulse) * 0.45).toFixed(3)})`;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(pose.x, pose.y, r, 0, Math.PI * 2);
    ctx.stroke();

    if (cam.zoom >= 0.48 && drawnBadges < 12) {
      drawnBadges += 1;
      drawTinyBadge(
        ctx,
        pose.x,
        pose.y + 18,
        '団子警戒',
        'rgba(69, 26, 3, 0.90)',
        '#F59E0B',
        '#FDE68A',
      );
    }
  }
  ctx.restore();
}

// ============================================================================
// 10. Main Network Map Render Entrypoint
// ============================================================================

export function renderNetworkMap(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  cam: CameraState,
  frame: LiveRenderFrame,
  options: NetworkRenderOptions,
): void {
  if (viewW <= 0 || viewH <= 0) return;
  const animTimeSec = options.animTimeSec ?? frame.simTimeSec;
  const activeMissionByStation = collectActiveMissionsByStation(frame.activeMissions);

  ctx.save();
  // Clear viewport background
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, viewW, viewH);

  // Camera world transform
  ctx.translate(viewW * 0.5, viewH * 0.5);
  ctx.scale(cam.zoom, cam.zoom);
  ctx.translate(-cam.panX, -cam.panY);

  // 1. Geography backdrop (Tokyo 23-ward silhouette, Tokyo Bay, rivers — NO grid!)
  renderGeography(ctx, cam);

  // 2. Weather overlay (drifting rain cells + high-wind bridge warning arcs)
  renderWeatherOverlay(ctx, frame, animTimeSec, cam);

  // 3. Boundary portal dashed stubs & depot sidings
  renderPortalStubs(ctx, options.selectedLineId);
  renderDepotLinksAndMarkers(ctx, options.selectedLineId, cam);

  // 4. All 11 JR lines with parallel offsets + live block aspect/TSR/suspension overlays
  renderTracksAndBlocks(ctx, frame, options, cam, animTimeSec);

  // 5. Boundary portal labels
  renderBoundaryPortals(ctx, options.selectedLineId, cam);

  // 6. Active mission tactical radar rings & recovery ripples (under station icons)
  renderMissionTargetRings(ctx, activeMissionByStation, options.selectedLineId, cam, animTimeSec);
  renderRecoveryWaves(ctx, frame.recoveryWaves);
  renderPreviewHighlight(ctx, options.previewHighlight, animTimeSec);

  // 7. Stations (77 passenger + hebikubo-jn junction), labels & platform crowding gauges
  renderStationsAndLabels(ctx, frame, options, cam, animTimeSec, activeMissionByStation);

  // 8. Live train capsules & bunching warning radar rings
  renderTrains(ctx, frame, options, cam, animTimeSec);
  renderBunchingMarkers(ctx, frame, options, cam, animTimeSec);

  // 9. Active incident markers & stacked mission badges
  renderIncidents(ctx, frame, options.selectedLineId, animTimeSec);
  renderMissionBadges(ctx, frame, activeMissionByStation, options.selectedLineId, animTimeSec);

  ctx.restore();

  // 10. Subtle Day / Dawn / Dusk / Night ambient lighting tint overlay (screen-space)
  const tint = TIME_TINTS[frame.timeOfDayPhase];
  if (tint) {
    ctx.fillStyle = tint;
    ctx.fillRect(0, 0, viewW, viewH);
  }

  // 11. Real-time floating score/impact popups (screen-space for pixel-sharp legibility)
  renderScorePopups(ctx, viewW, viewH, cam, frame.scorePopups);
}
