import * as THREE from "three";
import { CHUNK_SIZE } from "shared";
import type { BlockFace, UVRect } from "./textures.ts";

/**
 * Visible-face meshing for 16x16x16 chunks.
 *
 * Geometry is emitted in world coordinates (x..x+1 etc.), so chunk meshes sit
 * at the origin. Faces are only emitted when the neighbouring cell (sampled
 * from the global block array across chunk borders) is air.
 */

export type UVFor = (blockId: number, face: BlockFace) => UVRect;

interface FaceDef {
  /** Neighbour offset. */
  dx: number;
  dy: number;
  dz: number;
  nx: number;
  ny: number;
  nz: number;
  kind: BlockFace;
  /** Corners BL, BR, TR, TL relative to the cell's min corner; CCW seen from outside. */
  corners: ReadonlyArray<readonly [number, number, number]>;
}

// Winding check: for each face, cross(BR - BL, TR - BL) equals the outward normal.
const FACES: readonly FaceDef[] = [
  // +X (east)
  {
    dx: 1,
    dy: 0,
    dz: 0,
    nx: 1,
    ny: 0,
    nz: 0,
    kind: "side",
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  // -X (west)
  {
    dx: -1,
    dy: 0,
    dz: 0,
    nx: -1,
    ny: 0,
    nz: 0,
    kind: "side",
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  // +Y (top)
  {
    dx: 0,
    dy: 1,
    dz: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    kind: "top",
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
  },
  // -Y (bottom)
  {
    dx: 0,
    dy: -1,
    dz: 0,
    nx: 0,
    ny: -1,
    nz: 0,
    kind: "bottom",
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  // +Z (south)
  {
    dx: 0,
    dy: 0,
    dz: 1,
    nx: 0,
    ny: 0,
    nz: 1,
    kind: "side",
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  // -Z (north)
  {
    dx: 0,
    dy: 0,
    dz: -1,
    nx: 0,
    ny: 0,
    nz: -1,
    kind: "side",
    corners: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  },
];

/**
 * Builds one BufferGeometry for the chunk (cx, cy, cz).
 * `uvFor` must return an inset [u0, v0, u1, v1] rect (bottom-left / top-right in
 * texture space, v up).
 */
export function buildChunkGeometry(
  blocks: Uint8Array,
  size: { x: number; y: number; z: number },
  cx: number,
  cy: number,
  cz: number,
  uvFor: UVFor,
): THREE.BufferGeometry {
  const cs = CHUNK_SIZE;
  const sx = size.x;
  const sy = size.y;
  const sz = size.z;
  const x0 = cx * cs;
  const y0 = cy * cs;
  const z0 = cz * cs;
  const x1 = Math.min(x0 + cs, sx);
  const y1 = Math.min(y0 + cs, sy);
  const z1 = Math.min(z0 + cs, sz);

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const layer = sx * sz;

  // Is the neighbour cell opaque (i.e. culls the face)?
  // Out of bounds: below the world (y < 0) is occluded; anywhere else is air.
  const isOpaqueAt = (x: number, y: number, z: number): boolean => {
    if (y < 0) return true;
    if (y >= sy || x < 0 || z < 0 || x >= sx || z >= sz) return false;
    return blocks[x + sx * z + layer * y] !== 0;
  };

  for (let y = y0; y < y1; y++) {
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) {
        const id = blocks[x + sx * z + layer * y];
        if (id === 0) continue;
        for (let f = 0; f < 6; f++) {
          const face = FACES[f];
          if (isOpaqueAt(x + face.dx, y + face.dy, z + face.dz)) continue;

          const uv = uvFor(id, face.kind);
          const u0 = uv[0];
          const v0 = uv[1];
          const u1 = uv[2];
          const v1 = uv[3];
          const c = face.corners;

          // BL
          positions.push(x + c[0][0], y + c[0][1], z + c[0][2]);
          normals.push(face.nx, face.ny, face.nz);
          uvs.push(u0, v0);
          // BR
          positions.push(x + c[1][0], y + c[1][1], z + c[1][2]);
          normals.push(face.nx, face.ny, face.nz);
          uvs.push(u1, v0);
          // TR
          positions.push(x + c[2][0], y + c[2][1], z + c[2][2]);
          normals.push(face.nx, face.ny, face.nz);
          uvs.push(u1, v1);
          // TL
          positions.push(x + c[3][0], y + c[3][1], z + c[3][2]);
          normals.push(face.nx, face.ny, face.nz);
          uvs.push(u0, v1);

          indices.push(vertCount, vertCount + 1, vertCount + 2, vertCount, vertCount + 2, vertCount + 3);
          vertCount += 4;
        }
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(normals), 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(uvs), 2));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
  if (vertCount > 0) geometry.computeBoundingSphere();
  return geometry;
}
