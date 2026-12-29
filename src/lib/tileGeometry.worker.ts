/// <reference lib="webworker" />
import type { BuildingsOrigin, BuildingsTilePack, TileElevationGrid } from '../../shared/types';
import {
  buildPackedTileGeometry,
  type PackedTileGeometryResult,
  type TileGeometryInput,
} from './tileGeometryBuilder';

export type TileWorkerRequest =
  | {
      type: 'build';
      id: number;
      tileKey: string;
      input: TileGeometryInput;
    }
  | {
      type: 'fetch-and-build';
      id: number;
      tileKey: string;
      url: string;
    }
  | {
      type: 'abort';
      id: number;
    };

export interface TileWorkerResponse {
  id: number;
  tileKey: string;
  aborted?: boolean;
  error?: string;
  origin?: BuildingsOrigin;
  elevation?: TileElevationGrid;
  result?: PackedTileGeometryResult;
}

const TILE_FETCH_TIMEOUT_MS = 15_000;
const activeAborts = new Map<number, AbortController>();

function collectTransferables(result: PackedTileGeometryResult): Transferable[] {
  const buffers: Transferable[] = [
    result.bldgPositions.buffer,
    result.bldgTerrainY.buffer,
    result.bldgNormals.buffer,
    result.bldgColors.buffer,
    result.edgePositions.buffer,
    result.edgeTerrainY.buffer,
    result.terrainPositions.buffer,
    result.terrainNormals.buffer,
    result.terrainIndices.buffer,
    result.treeArchetypes[0].posRad.buffer,
    result.treeArchetypes[0].meta.buffer,
    result.treeArchetypes[1].posRad.buffer,
    result.treeArchetypes[1].meta.buffer,
    result.treeArchetypes[2].posRad.buffer,
    result.treeArchetypes[2].meta.buffer,
    result.treeArchetypes[3].posRad.buffer,
    result.treeArchetypes[3].meta.buffer,
  ];
  const seen = new Set<Transferable>(buffers);
  for (const arr of [result.aoPositions, result.aoTerrainY, result.aoAlphas]) {
    if (arr.byteLength > 0 && !seen.has(arr.buffer)) {
      seen.add(arr.buffer);
      buffers.push(arr.buffer);
    }
  }
  return buffers;
}

self.onmessage = (event: MessageEvent<TileWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'abort') {
    const ctrl = activeAborts.get(msg.id);
    if (ctrl) {
      ctrl.abort();
      activeAborts.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'build') {
    const result = buildPackedTileGeometry(msg.input);
    const response: TileWorkerResponse = { id: msg.id, tileKey: msg.tileKey, result };
    self.postMessage(response, collectTransferables(result));
    return;
  }

  // Zero-main-thread JSON fetch + parse + packed geometry build
  const { id, tileKey, url } = msg;
  const ctrl = new AbortController();
  activeAborts.set(id, ctrl);
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, TILE_FETCH_TIMEOUT_MS);

  fetch(url, { signal: ctrl.signal })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pack = (await res.json()) as BuildingsTilePack;
      if (ctrl.signal.aborted) {
        self.postMessage({
          id,
          tileKey,
          aborted: !timedOut,
          error: timedOut ? 'Fetch timeout' : undefined,
        } satisfies TileWorkerResponse);
        return;
      }
      if (!Array.isArray(pack?.buildings)) {
        throw new Error('Malformed tile payload');
      }
      const result = buildPackedTileGeometry({
        schemaVersion: pack.schemaVersion,
        buildings: pack.buildings,
        buildingHoles: pack.buildingHoles,
        canopies: pack.canopies,
        trees: pack.trees,
        elevation: pack.elevation,
      });
      const response: TileWorkerResponse = {
        id,
        tileKey: pack.tileKey || tileKey,
        origin: pack.origin,
        elevation: pack.elevation,
        result,
      };
      self.postMessage(response, collectTransferables(result));
    })
    .catch((err) => {
      const aborted =
        !timedOut &&
        (ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError'));
      const response: TileWorkerResponse = {
        id,
        tileKey,
        aborted,
        error: aborted
          ? undefined
          : timedOut
            ? 'Fetch timeout'
            : err instanceof Error
              ? err.message
              : String(err),
      };
      self.postMessage(response);
    })
    .finally(() => {
      clearTimeout(timeoutId);
      activeAborts.delete(id);
    });
};
