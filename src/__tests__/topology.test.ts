/**
 * TOKYO ATOS-23 — Infrastructure & Track Topology Tests
 *
 * Verifies exact station/line/hub/depot/portal/rolling-stock counts,
 * full coverage of the 77 Tokyo 23-ward passenger stations (+ hebikubo-jn),
 * fresh network isolation, zero broken references, symmetric graph/conflict
 * invariants, shared physical corridors, and Hebikubo diamond crossing conflicts.
 */

import { describe, expect, it } from 'vitest';
import { LINE_LIST, LINE_ORDER, LINES } from '../sim/data/lines';
import { ROLLING_STOCK, ROLLING_STOCK_LIST } from '../sim/data/rollingStock';
import {
  BOUNDARY_PORTALS,
  DEPOT_LIST,
  DEPOTS,
  MAJOR_HUB_IDS,
  PASSENGER_STATION_IDS,
  STATIONS,
} from '../sim/data/stations';
import { buildTrackNetwork, getSegmentBlocks } from '../sim/data/tracks';
import { platformSupportsLineDir } from '../sim/interlocking';
import type { DirectionId, LineId } from '../sim/types';

const EXPECTED_LINES: ReadonlyArray<{
  id: LineId;
  color: string;
  signalSystem: 'D-ATC' | 'ATS-P' | 'CS-ATC';
  directionLabels: Partial<Record<DirectionId, string>>;
}> = [
  { id: 'JY', color: '#9ACD32', signalSystem: 'D-ATC', directionLabels: { CW: '外回り', CCW: '内回り' } },
  { id: 'JK', color: '#00B2E5', signalSystem: 'D-ATC', directionLabels: { UP: '大宮方面', DOWN: '大船方面' } },
  { id: 'JC', color: '#F15A22', signalSystem: 'ATS-P', directionLabels: { UP: '東京方面', DOWN: '高尾方面' } },
  { id: 'JB', color: '#FFD400', signalSystem: 'ATS-P', directionLabels: { UP: '三鷹方面', DOWN: '千葉方面' } },
  { id: 'JO', color: '#0070C0', signalSystem: 'ATS-P', directionLabels: { UP: '千葉方面', DOWN: '横須賀方面' } },
  { id: 'JT', color: '#F68B1E', signalSystem: 'ATS-P', directionLabels: { UP: '大宮方面', DOWN: '熱海方面' } },
  { id: 'JJ', color: '#00B261', signalSystem: 'ATS-P', directionLabels: { UP: '取手・柏方面', DOWN: '品川・東京方面' } },
  { id: 'JL', color: '#888888', signalSystem: 'CS-ATC', directionLabels: { UP: '代々木上原方面', DOWN: '取手方面' } },
  { id: 'JA', color: '#00AC9A', signalSystem: 'ATS-P', directionLabels: { UP: '大宮・川越方面', DOWN: '大崎・りんかい線方面' } },
  { id: 'JS', color: '#E21F26', signalSystem: 'ATS-P', directionLabels: { UP: '大宮方面', DOWN: '横浜方面' } },
  { id: 'JE', color: '#C9242F', signalSystem: 'ATS-P', directionLabels: { UP: '東京方面', DOWN: '蘇我方面' } },
];

describe('TOKYO ATOS-23 Infrastructure & Topology', () => {
  it('contains exact 77 unique physical Tokyo 23-ward passenger stations plus hebikubo-jn (78 entries total)', () => {
    expect(PASSENGER_STATION_IDS).toHaveLength(77);
    expect(new Set(PASSENGER_STATION_IDS).size).toBe(77);

    const stationKeys = Object.keys(STATIONS);
    expect(stationKeys).toHaveLength(78);

    // Every passenger ID exists and is not a junction
    for (const id of PASSENGER_STATION_IDS) {
      const st = STATIONS[id];
      expect(st, `missing station ${id}`).toBeDefined();
      expect(st.id).toBe(id);
      expect(st.isJunction).not.toBe(true);
      expect(st.nameJa.length).toBeGreaterThan(0);
      expect(st.nameEn.length).toBeGreaterThan(0);
      expect(st.ward.length).toBeGreaterThan(0);
      expect(Number.isFinite(st.x)).toBe(true);
      expect(Number.isFinite(st.y)).toBe(true);
    }

    // Signal junction entry
    const hebikubo = STATIONS['hebikubo-jn'];
    expect(hebikubo).toBeDefined();
    expect(hebikubo.isJunction).toBe(true);
    expect(hebikubo.isMajorHub).toBe(true);
    expect(PASSENGER_STATION_IDS).not.toContain('hebikubo-jn');

    // No extra unknown keys
    const expectedSet = new Set([...PASSENGER_STATION_IDS, 'hebikubo-jn']);
    expect(new Set(stationKeys)).toEqual(expectedSet);

    // Ensure no Shinkansen stations or lines slipped in
    for (const st of Object.values(STATIONS)) {
      expect(st.nameJa).not.toContain('新幹線');
    }
    for (const line of LINE_LIST) {
      expect(line.nameJa).not.toContain('新幹線');
    }
  });

  it('defines exact 11 lines covering 100% of all 77 passenger stations with exact metadata & direction alignment', () => {
    expect(LINE_ORDER).toHaveLength(11);
    expect(LINE_LIST).toHaveLength(11);
    expect(Object.keys(LINES)).toHaveLength(11);

    const coveredStations = new Set<string>();

    for (const spec of EXPECTED_LINES) {
      const line = LINES[spec.id];
      expect(line, `missing line ${spec.id}`).toBeDefined();
      expect(line.id).toBe(spec.id);
      expect(line.color).toBe(spec.color);
      expect(line.signalSystem).toBe(spec.signalSystem);
      expect(line.directionLabels).toEqual(spec.directionLabels);
      expect(line.maxSpeedKmh).toBeGreaterThan(0);
      expect(ROLLING_STOCK[line.defaultRollingStockId]).toBeDefined();
      if (line.expressRollingStockId) {
        expect(ROLLING_STOCK[line.expressRollingStockId]).toBeDefined();
      }

      // Unique stations per line & all exist in STATIONS
      expect(new Set(line.stations).size).toBe(line.stations.length);
      for (const sid of line.stations) {
        expect(STATIONS[sid], `line ${line.id} references unknown station ${sid}`).toBeDefined();
        coveredStations.add(sid);
      }

      // Segment count & alignment with DOWN: 0->n-1, UP: n-1->0 (or loop for JY)
      const expectedSegCount = line.isLoop ? line.stations.length : line.stations.length - 1;
      expect(line.segments).toHaveLength(expectedSegCount);

      for (let i = 0; i < expectedSegCount; i += 1) {
        const expectedFrom = line.stations[i];
        const expectedTo = line.stations[(i + 1) % line.stations.length];
        const seg = line.segments[i];
        expect(seg.fromStationId).toBe(expectedFrom);
        expect(seg.toStationId).toBe(expectedTo);
        expect(Number.isFinite(seg.distanceM) && seg.distanceM > 0).toBe(true);
        expect(Number.isFinite(seg.maxSpeedKmh) && seg.maxSpeedKmh > 0).toBe(true);
      }

      // Rapid pass stations belong to the line
      if (line.rapidPassStations) {
        for (const [trainType, passList] of Object.entries(line.rapidPassStations)) {
          for (const psid of passList) {
            expect(
              line.stations.includes(psid),
              `line ${line.id} ${trainType} pass station ${psid} is not on line`,
            ).toBe(true);
          }
        }
      }
    }

    // Direction ordering sanity for non-loop lines: stations[0] -> north/west/origin side of DOWN
    expect(LINES.JK.stations[0]).toBe('akabane');
    expect(LINES.JK.stations[LINES.JK.stations.length - 1]).toBe('kamata');
    expect(LINES.JC.stations[0]).toBe('tokyo');
    expect(LINES.JC.stations[LINES.JC.stations.length - 1]).toBe('nishi-ogikubo');
    expect(LINES.JB.stations[0]).toBe('nishi-ogikubo');
    expect(LINES.JB.stations[LINES.JB.stations.length - 1]).toBe('koiwa');
    expect(LINES.JO.stations[0]).toBe('shin-koiwa');
    expect(LINES.JO.stations[LINES.JO.stations.length - 1]).toBe('nishi-oi');
    expect(LINES.JT.stations[0]).toBe('akabane');
    expect(LINES.JT.stations[LINES.JT.stations.length - 1]).toBe('shinagawa');
    expect(LINES.JJ.stations[0]).toBe('kita-senju');
    expect(LINES.JJ.stations[LINES.JJ.stations.length - 1]).toBe('shinagawa');
    expect(LINES.JL.stations[0]).toBe('ayase');
    expect(LINES.JL.stations[LINES.JL.stations.length - 1]).toBe('kanamachi');
    expect(LINES.JA.stations[0]).toBe('ukima-funado');
    expect(LINES.JA.stations[LINES.JA.stations.length - 1]).toBe('osaki');
    expect(LINES.JS.stations[0]).toBe('akabane');
    expect(LINES.JS.stations[LINES.JS.stations.length - 1]).toBe('nishi-oi');
    expect(LINES.JE.stations[0]).toBe('tokyo');
    expect(LINES.JE.stations[LINES.JE.stations.length - 1]).toBe('kasai-rinkai-koen');
    expect(LINES.JY.isLoop).toBe(true);
    expect(LINES.JY.stations).toHaveLength(30);
    expect(LINES.JY.directions).toEqual(['CW', 'CCW']);

    // 100% coverage of all 77 passenger stations
    for (const pid of PASSENGER_STATION_IDS) {
      expect(coveredStations.has(pid), `passenger station ${pid} not covered by any line`).toBe(true);
    }
    expect(coveredStations.has('hebikubo-jn')).toBe(true);
  });

  it('defines exact 15 major hubs, 8 bidirectionally linked depots, 12 boundary portals, and 15 rolling stock classes', () => {
    // 15 major interlocking hubs
    expect(MAJOR_HUB_IDS).toHaveLength(15);
    expect(new Set(MAJOR_HUB_IDS).size).toBe(15);
    const hubStations = Object.values(STATIONS).filter((s) => s.isMajorHub);
    expect(hubStations).toHaveLength(15);
    expect(new Set(hubStations.map((s) => s.id))).toEqual(new Set(MAJOR_HUB_IDS));

    // 8 depots bidirectionally linked to their host stations
    expect(DEPOT_LIST).toHaveLength(8);
    expect(Object.keys(DEPOTS)).toHaveLength(8);
    for (const depot of DEPOT_LIST) {
      const host = STATIONS[depot.stationId];
      expect(host, `depot ${depot.id} host station ${depot.stationId} missing`).toBeDefined();
      expect(host.depotIds, `station ${host.id} missing back-link to ${depot.id}`).toContain(depot.id);
      expect(depot.capacity).toBeGreaterThanOrEqual(depot.initialSpareCount);
      expect(depot.initialSpareCount).toBeGreaterThan(0);
      expect(depot.supportedLines.length).toBeGreaterThan(0);
      expect(Number.isFinite(depot.x) && Number.isFinite(depot.y)).toBe(true);
    }
    // Reverse check: every station depotId resolves to a valid depot pointing back
    for (const st of Object.values(STATIONS)) {
      for (const did of st.depotIds ?? []) {
        const depot = DEPOTS[did];
        expect(depot, `station ${st.id} links unknown depot ${did}`).toBeDefined();
        expect(depot.stationId).toBe(st.id);
      }
    }

    // 12 boundary portals
    expect(BOUNDARY_PORTALS).toHaveLength(12);
    expect(new Set(BOUNDARY_PORTALS.map((p) => p.id)).size).toBe(12);
    for (const portal of BOUNDARY_PORTALS) {
      expect(STATIONS[portal.stationId], `portal ${portal.id} references unknown station`).toBeDefined();
      expect(portal.lineIds.length).toBeGreaterThan(0);
      for (const lid of portal.lineIds) {
        expect(LINES[lid]).toBeDefined();
      }
      expect(Number.isFinite(portal.x) && Number.isFinite(portal.y)).toBe(true);
    }

    // 15 rolling stock classes
    expect(ROLLING_STOCK_LIST).toHaveLength(15);
    expect(Object.keys(ROLLING_STOCK)).toHaveLength(15);
    for (const rs of ROLLING_STOCK_LIST) {
      expect(rs.carCount).toBeGreaterThan(0);
      expect(rs.lengthM).toBeGreaterThan(0);
      expect(rs.maxSpeedKmh).toBeGreaterThan(0);
      expect(rs.accelKmhPerSec).toBeGreaterThan(0);
      expect(rs.serviceDecelKmhPerSec).toBeGreaterThan(0);
      expect(rs.emergencyDecelKmhPerSec).toBeGreaterThanOrEqual(rs.serviceDecelKmhPerSec);
      expect(rs.minDwellSec).toBeGreaterThan(0);
      expect(rs.standardDwellSec).toBeGreaterThanOrEqual(rs.minDwellSec);
      expect(rs.lineIds.length).toBeGreaterThan(0);
      for (const lid of rs.lineIds) {
        expect(LINES[lid]).toBeDefined();
      }
    }
  });

  it('produces completely isolated fresh networks on each buildTrackNetwork() call', () => {
    const netA = buildTrackNetwork();
    const netB = buildTrackNetwork();

    expect(netA).not.toBe(netB);
    expect(netA.blocks).not.toBe(netB.blocks);
    expect(netA.stationLayouts).not.toBe(netB.stationLayouts);
    expect(netA.depots).not.toBe(netB.depots);
    expect(netA.junctionPriority).not.toBe(netB.junctionPriority);

    const firstBlockId = netA.blockOrder[0];
    netA.blocks[firstBlockId].suspended = true;
    netA.blocks[firstBlockId].tsrSpeedKmh = 25;
    netA.blocks[firstBlockId].occupiedByTrainIds.push('train-iso-test');
    netA.junctionPriority['hebikubo-jn'] = 'JO_PRIORITY';
    netA.depots['depot-osaki'].spareCount = 0;

    expect(netB.blocks[firstBlockId].suspended).toBe(false);
    expect(netB.blocks[firstBlockId].tsrSpeedKmh).toBeNull();
    expect(netB.blocks[firstBlockId].occupiedByTrainIds).toEqual([]);
    expect(netB.junctionPriority['hebikubo-jn']).toBe('FIFO');
    expect(netB.depots['depot-osaki'].spareCount).toBe(DEPOTS['depot-osaki'].initialSpareCount);
  });

  it('has zero broken references, valid finite coordinates, and symmetric route conflicts across all 78 layouts', () => {
    const network = buildTrackNetwork();

    expect(Object.keys(network.stationLayouts)).toHaveLength(78);
    expect(Object.keys(network.depots)).toHaveLength(8);
    expect(network.blockOrder.length).toBe(Object.keys(network.blocks).length);

    // Block integrity
    for (const [bid, blk] of Object.entries(network.blocks)) {
      expect(blk.id).toBe(bid);
      expect(blk.lengthM).toBeGreaterThan(0);
      expect(Number.isFinite(blk.lengthM)).toBe(true);
      expect(Number.isFinite(blk.baseSpeedLimitKmh) && blk.baseSpeedLimitKmh > 0).toBe(true);
      expect(Number.isFinite(blk.startX) && Number.isFinite(blk.startY)).toBe(true);
      expect(Number.isFinite(blk.endX) && Number.isFinite(blk.endY)).toBe(true);
      expect(STATIONS[blk.fromStationId], `block ${bid} unknown fromStationId`).toBeDefined();
      expect(STATIONS[blk.toStationId], `block ${bid} unknown toStationId`).toBeDefined();

      for (const nextId of blk.nextBlockIds) {
        const nb = network.blocks[nextId];
        expect(nb, `block ${bid} nextBlockId ${nextId} missing`).toBeDefined();
        expect(nb.prevBlockIds, `missing reverse link ${nextId}.prevBlockIds -> ${bid}`).toContain(bid);
      }
      for (const prevId of blk.prevBlockIds) {
        const pb = network.blocks[prevId];
        expect(pb, `block ${bid} prevBlockId ${prevId} missing`).toBeDefined();
        expect(pb.nextBlockIds, `missing reverse link ${prevId}.nextBlockIds -> ${bid}`).toContain(bid);
      }
    }

    // Station layout integrity
    const hubCountInLayouts = Object.values(network.stationLayouts).filter((l) => l.isMajorHub).length;
    expect(hubCountInLayouts).toBe(15);

    for (const [stationId, layout] of Object.entries(network.stationLayouts)) {
      expect(layout.stationId).toBe(stationId);
      expect(STATIONS[stationId]).toBeDefined();
      expect(layout.platforms.length).toBeGreaterThan(0);
      expect(layout.signals.length).toBeGreaterThan(0);
      expect(layout.routes.length).toBeGreaterThan(0);

      const turnoutIds = new Set(layout.turnouts.map((t) => t.id));
      const signalMap = new Map(layout.signals.map((s) => [s.id, s]));
      const routeMap = new Map(layout.routes.map((r) => [r.id, r]));
      const platIds = new Set(layout.platforms.map((p) => p.id));

      // Platforms -> blocks + coordinates
      for (const plat of layout.platforms) {
        expect(network.blocks[plat.blockId], `${stationId} plat ${plat.id} missing block ${plat.blockId}`).toBeDefined();
        expect(Number.isFinite(plat.x) && Number.isFinite(plat.y) && Number.isFinite(plat.width)).toBe(true);
        expect(plat.lengthM).toBeGreaterThan(0);
        expect(plat.lineIds.length).toBeGreaterThan(0);
      }

      // Turnouts
      for (const t of layout.turnouts) {
        expect(Number.isFinite(t.x1) && Number.isFinite(t.y1)).toBe(true);
        expect(Number.isFinite(t.x2) && Number.isFinite(t.y2)).toBe(true);
        expect(Number.isFinite(t.branchX) && Number.isFinite(t.branchY)).toBe(true);
        if (t.linkedBlockId) {
          expect(network.blocks[t.linkedBlockId], `${stationId} turnout ${t.id} missing block`).toBeDefined();
        }
      }

      // Signals -> routes & platforms
      for (const sig of layout.signals) {
        expect(Number.isFinite(sig.x) && Number.isFinite(sig.y)).toBe(true);
        if (sig.linkedPlatformId) {
          expect(platIds.has(sig.linkedPlatformId), `${stationId} signal ${sig.id} missing platform ${sig.linkedPlatformId}`).toBe(true);
        }
        for (const rid of sig.routeIds) {
          expect(routeMap.has(rid), `${stationId} signal ${sig.id} references missing route ${rid}`).toBe(true);
        }
      }

      // Routes -> signals, turnouts, blocks, symmetric conflictingRouteIds
      for (const route of layout.routes) {
        const sig = signalMap.get(route.signalId);
        expect(sig, `${stationId} route ${route.id} missing signal ${route.signalId}`).toBeDefined();
        expect(sig?.routeIds, `${stationId} signal ${route.signalId} missing back-link to ${route.id}`).toContain(route.id);

        for (const bid of route.blockIds) {
          expect(network.blocks[bid], `${stationId} route ${route.id} missing block ${bid}`).toBeDefined();
        }
        for (const ts of route.turnoutSettings) {
          expect(turnoutIds.has(ts.turnoutId), `${stationId} route ${route.id} missing turnout ${ts.turnoutId}`).toBe(true);
        }
        for (const cid of route.conflictingRouteIds) {
          expect(cid, `${stationId} route ${route.id} conflicts with itself`).not.toBe(route.id);
          const peer = routeMap.get(cid);
          expect(peer, `${stationId} route ${route.id} references missing conflict ${cid}`).toBeDefined();
          expect(
            peer?.conflictingRouteIds,
            `${stationId} conflict ${route.id} -> ${cid} is not symmetric`,
          ).toContain(route.id);
        }
      }

      // Depot links
      for (const dl of layout.depotLinks) {
        expect(DEPOTS[dl.depotId], `${stationId} depotLink unknown depot ${dl.depotId}`).toBeDefined();
        expect(Number.isFinite(dl.x) && Number.isFinite(dl.y)).toBe(true);
      }
    }

    // Confirm all 8 depots appear in their host station layouts
    for (const depot of DEPOT_LIST) {
      const hostLayout = network.stationLayouts[depot.stationId];
      expect(
        hostLayout.depotLinks.some((dl) => dl.depotId === depot.id),
        `depot ${depot.id} missing from ${depot.stationId} layout.depotLinks`,
      ).toBe(true);
    }
  });

  it('genuinely shares physical block IDs on JA_JS, JT_JJ, and JO_JS corridors and models Hebikubo diamond crossing', () => {
    const network = buildTrackNetwork();

    // JA & JS shared corridor: ikebukuro <-> shinjuku <-> shibuya <-> ebisu <-> osaki
    const jaJsPairs: Array<[string, string]> = [
      ['ikebukuro', 'shinjuku'],
      ['shinjuku', 'shibuya'],
      ['shibuya', 'ebisu'],
      ['ebisu', 'osaki'],
    ];
    for (const [a, b] of jaJsPairs) {
      for (const dir of ['DOWN', 'UP'] as const) {
        const from = dir === 'DOWN' ? a : b;
        const to = dir === 'DOWN' ? b : a;
        const jaBlocks = getSegmentBlocks(network, 'JA', from, to, dir).map((blk) => blk.id);
        const jsBlocks = getSegmentBlocks(network, 'JS', from, to, dir).map((blk) => blk.id);
        expect(jaBlocks.length).toBeGreaterThanOrEqual(2);
        expect(jaBlocks).toEqual(jsBlocks);
        expect(jaBlocks[0].startsWith('JA_JS:')).toBe(true);
      }
    }

    // JT & JJ shared corridor: ueno <-> tokyo <-> shimbashi <-> shinagawa
    const jtJjPairs: Array<[string, string]> = [
      ['ueno', 'tokyo'],
      ['tokyo', 'shimbashi'],
      ['shimbashi', 'shinagawa'],
    ];
    for (const [a, b] of jtJjPairs) {
      for (const dir of ['DOWN', 'UP'] as const) {
        const from = dir === 'DOWN' ? a : b;
        const to = dir === 'DOWN' ? b : a;
        const jtBlocks = getSegmentBlocks(network, 'JT', from, to, dir).map((blk) => blk.id);
        const jjBlocks = getSegmentBlocks(network, 'JJ', from, to, dir).map((blk) => blk.id);
        expect(jtBlocks.length).toBeGreaterThanOrEqual(2);
        expect(jtBlocks).toEqual(jjBlocks);
        expect(jtBlocks[0].startsWith('JT_JJ:')).toBe(true);
      }
    }

    // JO & JS shared corridor: hebikubo-jn <-> nishi-oi
    for (const dir of ['DOWN', 'UP'] as const) {
      const from = dir === 'DOWN' ? 'hebikubo-jn' : 'nishi-oi';
      const to = dir === 'DOWN' ? 'nishi-oi' : 'hebikubo-jn';
      const joBlocks = getSegmentBlocks(network, 'JO', from, to, dir).map((blk) => blk.id);
      const jsBlocks = getSegmentBlocks(network, 'JS', from, to, dir).map((blk) => blk.id);
      expect(joBlocks.length).toBeGreaterThanOrEqual(2);
      expect(joBlocks).toEqual(jsBlocks);
      expect(joBlocks[0].startsWith('JO_JS:')).toBe(true);
    }

    // Hebikubo diamond crossing conflicts between JO and JS
    const hebikubo = network.stationLayouts['hebikubo-jn'];
    const rJoUp = hebikubo.routes.find((r) => r.id === 'R_JO_UP');
    const rJsDn = hebikubo.routes.find((r) => r.id === 'R_JS_DN');
    const rJoDn = hebikubo.routes.find((r) => r.id === 'R_JO_DN');
    const rJsUp = hebikubo.routes.find((r) => r.id === 'R_JS_UP');

    expect(rJoUp?.isDiamondCrossing).toBe(true);
    expect(rJsDn?.isDiamondCrossing).toBe(true);
    expect(rJoUp?.crossingGroup).toBe('JO');
    expect(rJsDn?.crossingGroup).toBe('JS');
    expect(rJoUp?.conflictingRouteIds).toContain('R_JS_DN');
    expect(rJsDn?.conflictingRouteIds).toContain('R_JO_UP');
    expect(rJoDn?.conflictingRouteIds).toContain('R_JS_DN');
    expect(rJoUp?.conflictingRouteIds).toContain('R_JS_UP');
  });

  it('maintains 2..7 blocks per segment and continuous directed graph connectivity for every station pair', () => {
    const network = buildTrackNetwork();

    for (const line of LINE_LIST) {
      const n = line.stations.length;
      const segCount = line.isLoop ? n : n - 1;
      const dirs: Array<{ dir: DirectionId; forward: boolean }> = line.isLoop
        ? [
            { dir: 'CW', forward: true },
            { dir: 'CCW', forward: false },
          ]
        : [
            { dir: 'DOWN', forward: true },
            { dir: 'UP', forward: false },
          ];

      for (const { dir, forward } of dirs) {
        for (let i = 0; i < segCount; i += 1) {
          const fromId = forward ? line.stations[i] : line.stations[(i + 1) % n];
          const toId = forward ? line.stations[(i + 1) % n] : line.stations[i];
          const segBlocks = getSegmentBlocks(network, line.id, fromId, toId, dir);

          expect(
            segBlocks.length,
            `${line.id} ${dir} ${fromId}->${toId} block count out of [2,7]`,
          ).toBeGreaterThanOrEqual(2);
          expect(segBlocks.length).toBeLessThanOrEqual(7);

          // Internal chain connectivity
          for (let k = 0; k < segBlocks.length - 1; k += 1) {
            const cur = segBlocks[k];
            const nxt = segBlocks[k + 1];
            expect(cur.nextBlockIds).toContain(nxt.id);
            expect(nxt.prevBlockIds).toContain(cur.id);
          }

          // Station-to-first-block connectivity
          const firstBlk = segBlocks[0];
          const fromPlatIds = new Set(
            network.stationLayouts[fromId].platforms.map((p) => p.blockId),
          );
          expect(
            firstBlk.prevBlockIds.some((pid) => fromPlatIds.has(pid)),
            `${line.id} ${dir} ${fromId}->${toId}: first block ${firstBlk.id} not linked from any ${fromId} platform`,
          ).toBe(true);

          // Last-block-to-station connectivity
          const lastBlk = segBlocks[segBlocks.length - 1];
          const toPlatIds = new Set(
            network.stationLayouts[toId].platforms.map((p) => p.blockId),
          );
          expect(
            lastBlk.nextBlockIds.some((nid) => toPlatIds.has(nid)),
            `${line.id} ${dir} ${fromId}->${toId}: last block ${lastBlk.id} not linked to any ${toId} platform`,
          ).toBe(true);
        }
      }
    }
  });

  it('has zero SHUNT signals, zero route/platform mismatches, valid turnback hubs across all 78 layouts, and no ghost JS turnback at oku', () => {
    const network = buildTrackNetwork();

    expect(STATIONS['oku'].canTurnbackLines).not.toContain('JS');

    for (const [stId, layout] of Object.entries(network.stationLayouts)) {
      const shuntSignals = layout.signals.filter((sig) => sig.kind === 'SHUNT');
      expect(shuntSignals, `${stId} contains SHUNT signals`).toHaveLength(0);

      for (const route of layout.routes) {
        expect(route.blockIds.length, `${stId}:${route.id} has empty blockIds`).toBeGreaterThan(0);
        const plat = layout.platforms.find((p) => p.id === route.fromId || p.id === route.toId);
        if (!plat) continue;
        const role = route.toId === plat.id ? 'ENTRY' : 'EXIT';
        for (const lid of route.lineIds) {
          expect(
            plat.lineIds.includes(lid),
            `${stId}:${route.id} (${role}) references unsupported line ${lid} on ${plat.id}`,
          ).toBe(true);
          expect(
            plat.directions.some((d) => platformSupportsLineDir(plat, lid, d, role)),
            `${stId}:${route.id} (${role}) has incompatible direction for ${lid} on ${plat.id}`,
          ).toBe(true);
        }
      }
    }

    for (const line of LINE_LIST) {
      for (const stId of line.stations) {
        if (!STATIONS[stId].canTurnbackLines.includes(line.id)) continue;
        const hasTurnback = network.stationLayouts[stId].platforms.some(
          (p) => p.isTurnback && p.lineIds.includes(line.id),
        );
        expect(hasTurnback, `${stId}:${line.id} missing turnback platform`).toBe(true);
      }
    }
  });
});
