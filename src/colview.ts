// Mountain-pass road furniture: the big foot panel, the kilometre signs, the
// red-and-white posts and the steel guard rails on the climbs.
//
// Everything is placed from the climb profiles of `cols.ts`: the signs face
// the rider coming up from the valley, the posts and rails stand on the outer
// edge of the road, where the ground falls away.

import * as THREE from 'three';
import { addBox, RGB } from './bridges';
import { ColInfo, ColPoint, ColSide, isColSide, nextKmGrade } from './cols';
import { LocalProjection } from './geo';
import { ROAD_EDGE } from './graph';
import { HeightField } from './height';

const STEEL: RGB = [0.68, 0.7, 0.72];
const DARK_STEEL: RGB = [0.24, 0.26, 0.27];
const WHITE: RGB = [0.94, 0.94, 0.93];
const RED: RGB = [0.8, 0.13, 0.11];
const BLUE = '#24508f';
const INK = '#1c1e21';
const YELLOW = '#f3df1a';

const FOOT_W = 1.15;
const FOOT_H = 2.3;
const KM_W = 1.2;
const KM_H = 0.72;
/** The first metres after the foot are often a junction with another road:
 * the sign and the roadside furniture start past them. */
const START_D = 20;
/** Furthest the foot panel looks up the climb for a clear roadside, in metres. */
const FOOT_SCAN = 150;
/** A built-up foot has no bank that falls away: the panel waits for the first
 * open verge past the junction signs, at least this far from the foot. */
const FOOT_CLEAR = 40;
/** Free space kept around the foot panel, clear of the building walls. */
const FOOT_ROOM = 2.0;
/** Free space kept around a post, clear of the building walls. */
const BORNE_ROOM = 0.6;
/** A sign starts to grow at this distance from the rider, in metres. */
const SIGN_NEAR = 45;
/** At this distance it reaches its full approach size, in metres. */
const SIGN_CLOSE = 12;
/** Scale of a sign at close range: the panel stays easy to read. */
const SIGN_SCALE = 1.75;

/** A building footprint in world metres, with its bounding box. */
export interface Block {
  pts: { x: number; z: number }[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface SignPos {
  x: number;
  z: number;
  dx: number;
  dz: number;
  ele: number;
}

interface PlacedSign {
  root: THREE.Group;
  x: number;
  z: number;
  scale: number;
}

function fr(value: number, digits = 0): string {
  return value.toLocaleString('fr-FR', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  size: number,
  weight = 'bold',
): number {
  let s = size;
  ctx.font = `${weight} ${s}px Arial, Helvetica, sans-serif`;
  const w = ctx.measureText(text).width;
  if (w > maxWidth) {
    s = Math.max(10, (s * maxWidth) / w);
    ctx.font = `${weight} ${s}px Arial, Helvetica, sans-serif`;
  }
  return s;
}

/** Small bicycle pictogram, black wheels and a green rider on a slope. */
function drawCyclist(ctx: CanvasRenderingContext2D, x: number, y: number, s: number): void {
  ctx.save();
  ctx.lineWidth = Math.max(3, s * 0.035);
  ctx.strokeStyle = '#3d8a3a';
  ctx.beginPath();
  ctx.moveTo(x + s * 0.02, y + s * 0.9);
  ctx.lineTo(x + s * 0.98, y + s * 0.58);
  ctx.stroke();

  ctx.strokeStyle = '#17181a';
  ctx.lineWidth = Math.max(3, s * 0.04);
  const rw = { x: x + s * 0.27, y: y + s * 0.76 };
  const fw = { x: x + s * 0.76, y: y + s * 0.67 };
  const r = s * 0.16;
  for (const w of [rw, fw]) {
    ctx.beginPath();
    ctx.arc(w.x, w.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  // Frame.
  const seat = { x: x + s * 0.36, y: y + s * 0.5 };
  const crank = { x: x + s * 0.52, y: y + s * 0.74 };
  const bar = { x: x + s * 0.64, y: y + s * 0.46 };
  ctx.beginPath();
  ctx.moveTo(rw.x, rw.y);
  ctx.lineTo(seat.x, seat.y);
  ctx.lineTo(crank.x, crank.y);
  ctx.closePath();
  ctx.moveTo(seat.x, seat.y);
  ctx.lineTo(bar.x, bar.y);
  ctx.lineTo(fw.x, fw.y);
  ctx.lineTo(crank.x, crank.y);
  ctx.moveTo(bar.x, bar.y);
  ctx.lineTo(x + s * 0.7, y + s * 0.42);
  ctx.stroke();
  // Rider: green back and arm, black head.
  ctx.strokeStyle = '#3d9a3f';
  ctx.lineWidth = Math.max(6, s * 0.1);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(seat.x + s * 0.02, seat.y - s * 0.08);
  ctx.lineTo(seat.x + s * 0.13, seat.y - s * 0.28);
  ctx.lineTo(bar.x, bar.y - s * 0.02);
  ctx.stroke();
  ctx.fillStyle = '#17181a';
  ctx.beginPath();
  ctx.arc(seat.x + s * 0.15, seat.y - s * 0.37, s * 0.07, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawBikeBadge(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  ctx.fillStyle = INK;
  roundRect(ctx, x, y, w, h, 8);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3;
  const r = h * 0.24;
  const c1 = { x: x + w * 0.26, y: y + h * 0.64 };
  const c2 = { x: x + w * 0.74, y: y + h * 0.64 };
  for (const c of [c1, c2]) {
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(c1.x, c1.y);
  ctx.lineTo(x + w * 0.38, y + h * 0.36);
  ctx.lineTo(x + w * 0.62, y + h * 0.36);
  ctx.lineTo(x + w * 0.52, y + h * 0.64);
  ctx.lineTo(c1.x, c1.y);
  ctx.moveTo(x + w * 0.62, y + h * 0.36);
  ctx.lineTo(c2.x, c2.y);
  ctx.stroke();
}

function drawFlag(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  ctx.save();
  roundRect(ctx, x, y, w, h, 6);
  ctx.clip();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#d5282c';
  const cols = 4;
  const rows = 3;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      if ((i + j) % 2 === 1) ctx.fillRect(x + (i * w) / cols, y + (j * h) / rows, w / cols, h / rows);
    }
  }
  ctx.restore();
  ctx.strokeStyle = '#8e1b1f';
  ctx.lineWidth = 4;
  roundRect(ctx, x, y, w, h, 6);
  ctx.stroke();
}

function drawMountainLogo(ctx: CanvasRenderingContext2D, x: number, y: number, s: number): void {
  ctx.fillStyle = '#1e4b8f';
  roundRect(ctx, x, y, s, s, s * 0.14);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(x + s * 0.12, y + s * 0.78);
  ctx.lineTo(x + s * 0.42, y + s * 0.3);
  ctx.lineTo(x + s * 0.58, y + s * 0.55);
  ctx.lineTo(x + s * 0.7, y + s * 0.4);
  ctx.lineTo(x + s * 0.9, y + s * 0.78);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#58a646';
  ctx.beginPath();
  ctx.moveTo(x + s * 0.2, y + s * 0.78);
  ctx.lineTo(x + s * 0.42, y + s * 0.5);
  ctx.lineTo(x + s * 0.62, y + s * 0.78);
  ctx.closePath();
  ctx.fill();
}

/** Foot panel of a climb, after the historic-route panels (photo 1). */
function paintFootSign(col: ColInfo, side: ColSide): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 1024;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.fillStyle = '#e9eaec';
  ctx.fillRect(0, 0, 512, 1024);
  ctx.strokeStyle = '#c7cacd';
  ctx.lineWidth = 8;
  roundRect(ctx, 12, 12, 488, 1000, 18);
  ctx.stroke();

  const historic = col.since !== null;
  ctx.textBaseline = 'alphabetic';

  // Header: Tour de France badge and route name, road number at the right.
  if (historic) {
    ctx.strokeStyle = INK;
    ctx.lineWidth = 4;
    roundRect(ctx, 42, 44, 168, 82, 8);
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.textAlign = 'center';
    ctx.font = 'bold 27px Arial, Helvetica, sans-serif';
    ctx.fillText('TOUR DE', 126, 76);
    ctx.fillText('FRANCE', 126, 108);
    ctx.textAlign = 'left';
    ctx.font = 'bold 22px Arial, Helvetica, sans-serif';
    ctx.fillText('ROUTE', 222, 76);
    ctx.fillText('HISTORIQUE', 222, 104);
  } else {
    ctx.fillStyle = INK;
    ctx.textAlign = 'left';
    ctx.font = 'bold 34px Arial, Helvetica, sans-serif';
    ctx.fillText('COL', 46, 84);
    ctx.font = 'bold 21px Arial, Helvetica, sans-serif';
    ctx.fillText('ROUTE DE MONTAGNE', 46, 112);
  }
  if (side.roadRef) {
    ctx.fillStyle = INK;
    roundRect(ctx, 366, 48, 104, 48, 8);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    fitText(ctx, side.roadRef, 92, 27);
    ctx.fillText(side.roadRef, 418, 82);
  }

  // Title: the first word of the name on its own line, the rest below.
  const parts = col.name.split(/\s+/);
  const head = (parts[0] ?? col.name).toUpperCase();
  const rest = parts.slice(1).join(' ').toUpperCase();
  ctx.fillStyle = INK;
  ctx.textAlign = 'center';
  if (rest) {
    fitText(ctx, head, 430, 46);
    ctx.fillText(head, 256, 190);
    fitText(ctx, rest, 440, 76);
    ctx.fillText(rest, 256, 272);
  } else {
    fitText(ctx, head, 440, 70);
    ctx.fillText(head, 256, 236);
  }
  const par = side.footName ? `PAR ${side.footName.toUpperCase()} ` : '';
  fitText(ctx, `${par}(Alt. ${fr(Math.round(col.ele))} m)`, 444, 25);
  ctx.fillText(`${par}(Alt. ${fr(Math.round(col.ele))} m)`, 256, 316);

  // Little profile sketch with the yellow marker of the pass.
  ctx.strokeStyle = INK;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(70, 404);
  ctx.lineTo(140, 392);
  ctx.lineTo(215, 396);
  ctx.lineTo(290, 376);
  ctx.lineTo(360, 366);
  ctx.lineTo(440, 372);
  ctx.stroke();
  ctx.fillStyle = YELLOW;
  ctx.fillRect(362, 340, 70, 16);
  ctx.fillStyle = INK;
  ctx.fillRect(356, 356, 34, 10);

  // CARACTÉRISTIQUES band.
  ctx.fillStyle = '#25282b';
  roundRect(ctx, 36, 432, 440, 56, 10);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.font = 'bold 31px Arial, Helvetica, sans-serif';
  ctx.fillText('CARACTÉRISTIQUES', 256, 471);

  // Yellow block: length and grades.
  ctx.fillStyle = YELLOW;
  roundRect(ctx, 36, 496, 440, 292, 14);
  ctx.fill();
  ctx.fillStyle = INK;
  ctx.textAlign = 'left';

  const kmText = `${fr(side.length / 1000, 1)} KM`;
  drawFlag(ctx, 62, 520, 86, 56);
  ctx.fillStyle = INK;
  ctx.textAlign = 'center';
  fitText(ctx, kmText, 290, 62);
  ctx.fillText(kmText, 302, 576);
  fitText(ctx, "D'ASCENSION", 290, 24);
  ctx.fillText("D'ASCENSION", 302, 602);

  drawBikeBadge(ctx, 66, 628, 82, 50);
  ctx.textAlign = 'left';
  fitText(ctx, `${fr(side.avg, 1)}%`, 290, 46);
  ctx.fillText(`${fr(side.avg, 1)}%`, 168, 660);
  fitText(ctx, 'DE PENTE MOYENNE', 300, 20);
  ctx.fillText('DE PENTE MOYENNE', 170, 682);
  fitText(ctx, `${fr(side.max, 1)}%`, 290, 46);
  ctx.fillText(`${fr(side.max, 1)}%`, 168, 730);
  fitText(ctx, 'DE PENTE MAXIMALE', 300, 20);
  ctx.fillText('DE PENTE MAXIMALE', 170, 752);

  // Dark band at the bottom.
  ctx.fillStyle = '#18191b';
  roundRect(ctx, 36, 804, 440, 88, 10);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  if (historic) {
    ctx.font = 'bold 23px Arial, Helvetica, sans-serif';
    ctx.fillText('ROUTE HISTORIQUE', 256, 838);
    ctx.fillText('DU TOUR DE FRANCE', 256, 863);
    ctx.fillText(`DEPUIS ${col.since}`, 256, 888);
  } else {
    ctx.font = 'bold 26px Arial, Helvetica, sans-serif';
    ctx.fillText('COL DE MONTAGNE', 256, 855);
  }

  // Logos: only the historic route carries the real partners.
  if (historic) {
    ctx.fillStyle = INK;
    ctx.textAlign = 'left';
    ctx.font = 'italic bold 30px Arial, Helvetica, sans-serif';
    ctx.fillText('TOUR', 56, 966);
    ctx.font = 'italic bold 20px Arial, Helvetica, sans-serif';
    ctx.fillText('de', 137, 958);
    ctx.font = 'italic bold 30px Arial, Helvetica, sans-serif';
    ctx.fillText('France', 154, 972);
    ctx.fillStyle = '#1e4b8f';
    roundRect(ctx, 252, 924, 108, 58, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = 'bold 15px Arial, Helvetica, sans-serif';
    ctx.fillText('HAUTES-', 306, 946);
    ctx.fillText('PYRÉNÉES', 306, 964);
    ctx.fillStyle = '#e2462c';
    ctx.textAlign = 'left';
    ctx.font = 'bold 22px Arial, Helvetica, sans-serif';
    ctx.fillText('STRAVA', 378, 955);
    ctx.fillStyle = INK;
    ctx.font = 'bold 13px Arial, Helvetica, sans-serif';
    ctx.fillText('CYCLINTRIP', 378, 972);
  }
  return canvas;
}

/** Kilometre sign on the climb, after the Haute-Bigorre panels (photo 2). */
function paintKmSign(
  col: ColInfo,
  ele: number,
  remainingKm: number,
  nextGrade: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 308;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.fillStyle = '#f1f2f3';
  ctx.fillRect(0, 0, 512, 308);
  ctx.strokeStyle = '#141516';
  ctx.lineWidth = 12;
  roundRect(ctx, 12, 12, 488, 284, 26);
  ctx.stroke();

  drawMountainLogo(ctx, 30, 30, 74);

  ctx.fillStyle = BLUE;
  ctx.textAlign = 'left';
  fitText(ctx, col.name, 356, 46);
  ctx.fillText(col.name, 122, 60);
  fitText(ctx, `${fr(Math.round(col.ele))} m`, 300, 36);
  ctx.fillText(`${fr(Math.round(col.ele))} m`, 156, 100);

  ctx.fillStyle = BLUE;
  fitText(ctx, `Altitude : ${fr(Math.round(ele))} m`, 300, 34);
  ctx.fillText(`Altitude : ${fr(Math.round(ele))} m`, 34, 164);
  fitText(ctx, `Sommet à : ${remainingKm} km`, 300, 34);
  ctx.fillText(`Sommet à : ${remainingKm} km`, 34, 208);

  drawCyclist(ctx, 340, 112, 140);

  ctx.textAlign = 'center';
  const nextText = `Pente du prochain km : ${fr(nextGrade, 1)} %`;
  fitText(ctx, nextText, 450, 32);
  ctx.fillText(nextText, 256, 270);
  return canvas;
}

export class ColLayer {
  readonly group = new THREE.Group();
  private textures = new Map<string, THREE.Texture>();
  private faceMats = new Map<string, THREE.MeshStandardMaterial>();
  private postMat = new THREE.MeshStandardMaterial({ color: 0xc3c7ca, roughness: 0.55, metalness: 0.35 });
  private backMat = new THREE.MeshStandardMaterial({ color: 0xb7bbbe, roughness: 0.7, metalness: 0.25 });
  private paintMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.5,
    metalness: 0.3,
  });
  private hf: HeightField | null = null;
  private proj: LocalProjection | null = null;
  private radius = 0;
  private centerX = 0;
  private centerZ = 0;
  private blocks: Block[] = [];
  private signs: PlacedSign[] = [];

  constructor() {
    this.group.name = 'cols';
  }

  /** Remove the built furniture; textures and materials stay cached. */
  clear(): void {
    this.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) mesh.geometry.dispose();
    });
    this.group.clear();
    this.signs = [];
  }

  build(
    hf: HeightField,
    proj: LocalProjection,
    radius: number,
    cols: ColInfo[],
    blocks: Block[] = [],
    centerX = 0,
    centerZ = 0,
  ): void {
    this.clear();
    this.hf = hf;
    this.proj = proj;
    this.radius = radius;
    this.centerX = centerX;
    this.centerZ = centerZ;
    this.blocks = blocks;
    if (cols.length === 0) return;
    const railPos: number[] = [];
    const railCol: number[] = [];
    const bornePos: number[] = [];
    const borneCol: number[] = [];
    for (const col of cols) {
      for (const side of col.sides) {
        this.buildSide(col, side, railPos, railCol, bornePos, borneCol);
      }
    }
    this.addMerged(railPos, railCol, 'col-guardrails');
    this.addMerged(bornePos, borneCol, 'col-bornes');
  }

  dispose(): void {
    this.clear();
    for (const tex of this.textures.values()) tex.dispose();
    this.textures.clear();
    for (const mat of this.faceMats.values()) mat.dispose();
    this.faceMats.clear();
    this.postMat.dispose();
    this.backMat.dispose();
    this.paintMat.dispose();
  }

  private ground(x: number, z: number, fallback: number): number {
    const g = this.hf?.groundAt(x, z);
    return g === null || g === undefined ? fallback : g;
  }

  /** Face material for a drawn sign, cached by its content key. */
  private faceMaterial(kind: string, key: string, canvas: HTMLCanvasElement): THREE.MeshStandardMaterial {
    const id = `${kind}:${key}`;
    const hit = this.faceMats.get(id);
    if (hit) return hit;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.textures.set(id, tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.55,
      metalness: 0.05,
      side: THREE.FrontSide,
    });
    this.faceMats.set(id, mat);
    return mat;
  }

  private addMerged(positions: number[], colors: number[], name: string): void {
    if (positions.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, this.paintMat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.group.add(mesh);
  }

  /** World position, climbing direction and altitude at a distance from the foot. */
  private at(side: ColSide, d: number): SignPos | null {
    const proj = this.proj;
    if (!proj) return null;
    const pts = side.points;
    if (pts.length < 2) return null;
    let i = 1;
    while (i < pts.length - 1 && pts[i].d < d) i++;
    const a = pts[i - 1];
    const b = pts[i];
    const span = b.d - a.d;
    const t = span > 1e-6 ? Math.min(1, Math.max(0, (d - a.d) / span)) : 0;
    const wa = proj.toWorld(a.lon, a.lat);
    const wb = proj.toWorld(b.lon, b.lat);
    const x = wa.x + (wb.x - wa.x) * t;
    const z = wa.z + (wb.z - wa.z) * t;
    const ele = a.ele + (b.ele - a.ele) * t;
    // Climbing direction from the neighbouring profile points.
    const p0 = pts[Math.max(0, i - 2)];
    const p1 = pts[Math.min(pts.length - 1, i + 1)];
    const w0 = proj.toWorld(p0.lon, p0.lat);
    const w1 = proj.toWorld(p1.lon, p1.lat);
    let dx = w1.x - w0.x;
    let dz = w1.z - w0.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.01) return null;
    dx /= len;
    dz /= len;
    return { x, z, dx, dz, ele };
  }

  private buildSide(
    col: ColInfo,
    side: ColSide,
    railPos: number[],
    railCol: number[],
    bornePos: number[],
    borneCol: number[],
  ): void {
    const proj = this.proj;
    if (!proj || side.points.length < 2) return;
    // A short named pass gets no foot panel, kilometre signs, posts or rails.
    if (!isColSide(side.length, side.gain)) return;
    const reach = this.radius + 80;

    // Foot panel beside the road, clear of the junction at the foot.
    const foot = this.footSpot(side);
    if (foot && Math.hypot(foot.x - this.centerX, foot.z - this.centerZ) <= reach) {
      this.addFootSign(col, side, foot);
    }

    // A panel every kilometre below the summit: 1 km, 2 km, 3 km...
    const kmSigns = Math.floor((side.length - 150) / 1000);
    for (let k = 1; k <= kmSigns; k++) {
      const d = side.length - k * 1000;
      const pos = this.at(side, d);
      if (pos && Math.hypot(pos.x - this.centerX, pos.z - this.centerZ) <= reach) {
        this.addKmSign(col, side, pos, k, nextKmGrade(side, d));
      }
    }

    // Outer edge: guard rail where the ground drops, red-and-white posts elsewhere.
    const fall = side.halfWidth + ROAD_EDGE;
    let prevRail: { x: number; z: number; y: number } | null = null;
    let lastBorne = -Infinity;
    for (let i = 0; i < side.points.length; i++) {
      const p: ColPoint = side.points[i];
      if (p.d < START_D) continue;
      const w = proj.toWorld(p.lon, p.lat);
      if (Math.hypot(w.x - this.centerX, w.z - this.centerZ) > reach) {
        prevRail = null;
        continue;
      }
      const prevP = side.points[Math.max(0, i - 1)];
      const nextP = side.points[Math.min(side.points.length - 1, i + 1)];
      const w0 = proj.toWorld(prevP.lon, prevP.lat);
      const w1 = proj.toWorld(nextP.lon, nextP.lat);
      let dx = w1.x - w0.x;
      let dz = w1.z - w0.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.01) continue;
      dx /= len;
      dz /= len;
      // Right of the climbing rider.
      const rx = -dz;
      const rz = dx;
      const sideSign = p.dropSide;
      const off = sideSign * (fall + 0.45);
      const ex = w.x + rx * off;
      const ez = w.z + rz * off;
      const ey = this.ground(ex, ez, p.ele);

      if (p.drop >= 2.5) {
        if (prevRail) {
          this.addRail(railPos, railCol, prevRail, { x: ex, z: ez, y: ey });
        } else {
          this.addPost(railPos, railCol, ex, ez, ey, 0.62);
        }
        prevRail = { x: ex, z: ez, y: ey };
        lastBorne = -Infinity;
      } else {
        prevRail = null;
        if (p.d - lastBorne >= 49) {
          lastBorne = p.d;
          if (this.blocked(ex, ez, BORNE_ROOM)) continue;
          addBox(bornePos, borneCol, ex, ez, 1, 0, 0.13, 0.13, ey - 0.15, ey + 0.95, WHITE);
          addBox(bornePos, borneCol, ex, ez, 1, 0, 0.16, 0.16, ey + 0.95, ey + 1.16, RED);
        }
      }
    }
  }

  /** Steel guard rail between two points, posts every four metres. */
  private addRail(
    positions: number[],
    colors: number[],
    a: { x: number; z: number; y: number },
    b: { x: number; z: number; y: number },
  ): void {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const tx = dx / len;
    const tz = dz / len;
    const pieces = Math.max(1, Math.ceil(len / 2.5));
    let counted = 0;
    for (let k = 0; k < pieces; k++) {
      const t0 = k / pieces;
      const t1 = (k + 1) / pieces;
      const mx = a.x + dx * ((t0 + t1) / 2);
      const mz = a.z + dz * ((t0 + t1) / 2);
      const my = a.y + (b.y - a.y) * ((t0 + t1) / 2);
      const seg = len / pieces;
      addBox(positions, colors, mx, mz, tx, tz, seg + 0.04, 0.07, my + 0.42, my + 0.72, STEEL);
      counted++;
      if (counted >= 2) {
        counted = 0;
        const px = a.x + dx * t1;
        const pz = a.z + dz * t1;
        const py = a.y + (b.y - a.y) * t1;
        this.addPost(positions, colors, px, pz, py, 0.62);
      }
    }
  }

  private addPost(
    positions: number[],
    colors: number[],
    x: number,
    z: number,
    y: number,
    top: number,
  ): void {
    addBox(positions, colors, x, z, 1, 0, 0.09, 0.09, y - 0.25, y + top, DARK_STEEL);
  }

  /** True when the point or the space around it falls inside a building. */
  private blocked(x: number, z: number, room: number): boolean {
    const r2 = room * room;
    for (const b of this.blocks) {
      if (x < b.minX - room || x > b.maxX + room || z < b.minZ - room || z > b.maxZ + room) continue;
      const pts = b.pts;
      let inside = false;
      let best = r2;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const a = pts[i];
        const c = pts[j];
        if (a.z > z !== c.z > z && x < ((c.x - a.x) * (z - a.z)) / (c.z - a.z) + a.x) inside = !inside;
        const dx = c.x - a.x;
        const dz = c.z - a.z;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
        const px = a.x + t * dx - x;
        const pz = a.z + t * dz - z;
        const d2 = px * px + pz * pz;
        if (d2 < best) best = d2;
      }
      if (inside || best < r2) return true;
    }
    return false;
  }

  /** True when the verge stays clear of buildings just before and after d. */
  private openRun(side: ColSide, d: number): boolean {
    const off = side.halfWidth + ROAD_EDGE + 1.0;
    for (const gap of [-8, 8]) {
      if (gap < 0 && d + gap < START_D) continue;
      const p = this.at(side, d + gap);
      if (!p) continue;
      if (this.blocked(p.x - p.dz * off, p.z + p.dx * off, FOOT_ROOM)) return false;
    }
    return true;
  }

  /**
   * Foot panel position: at the foot, or the first point up the climb where
   * the ground beyond the panel falls away. A road cut into the slope can
   * leave a high bank right at the foot, with the panel hidden behind it.
   * In a village the road has no bank to fall away: the panel stands on the
   * first open verge past the junction signs, clear of the house walls so
   * the rider sees it from far enough.
   */
  private footSpot(side: ColSide): SignPos | null {
    const off = side.halfWidth + ROAD_EDGE + 1.0;
    const last = Math.min(FOOT_SCAN, side.length * 0.05);
    let clear: SignPos | null = null;
    for (let d = START_D; d <= last; d += 4) {
      const pos = this.at(side, d);
      if (!pos) break;
      const px = pos.x - pos.dz * off;
      const pz = pos.z + pos.dx * off;
      if (this.blocked(px, pz, FOOT_ROOM)) continue;
      const base = this.ground(px, pz, pos.ele);
      const back = this.ground(
        pos.x - pos.dz * (off + 5),
        pos.z + pos.dx * (off + 5),
        pos.ele,
      );
      if (back <= base - 0.3) return pos;
      if (d >= FOOT_CLEAR) {
        if (this.openRun(side, d)) return pos;
        if (!clear) clear = pos;
      }
    }
    return clear ?? this.at(side, START_D);
  }

  /** Group on the outer edge of the climb, facing the rider coming up. */
  private signRoot(side: ColSide, pos: SignPos, offset: number): THREE.Group {
    const x = pos.x - pos.dz * offset;
    const z = pos.z + pos.dx * offset;
    const root = new THREE.Group();
    root.position.set(x, this.ground(x, z, pos.ele), z);
    root.rotation.y = Math.atan2(-pos.dx, -pos.dz);
    return root;
  }

  /** Painted face and plain back of a sign board. */
  private addBoard(
    root: THREE.Group,
    w: number,
    h: number,
    midY: number,
    mat: THREE.Material,
    half: number,
  ): void {
    const geo = new THREE.PlaneGeometry(w, h);
    const face = new THREE.Mesh(geo, mat);
    face.position.set(0, midY, half);
    root.add(face);
    const back = new THREE.Mesh(geo, this.backMat);
    back.position.set(0, midY, -half);
    back.rotation.y = Math.PI;
    root.add(back);
  }

  private addFootSign(col: ColInfo, side: ColSide, pos: SignPos): void {
    const root = this.signRoot(side, pos, side.halfWidth + ROAD_EDGE + 1.0);
    const key = [
      col.name,
      col.ele,
      col.since,
      side.footName,
      side.roadRef,
      Math.round(side.length / 100) * 100,
      side.avg.toFixed(1),
      side.max.toFixed(1),
    ].join('|');
    const mat = this.faceMaterial('foot', key, paintFootSign(col, side));
    this.addBoard(root, FOOT_W, FOOT_H, 0.62 + FOOT_H / 2, mat, 0.035);

    const postGeo = new THREE.BoxGeometry(0.09, 3.25, 0.09);
    for (const sx of [-0.45, 0.45]) {
      const post = new THREE.Mesh(postGeo, this.postMat);
      post.position.set(sx, 1.5, -0.075);
      root.add(post);
    }
    this.placeSign(root);
  }

  private addKmSign(
    col: ColInfo,
    side: ColSide,
    pos: SignPos,
    remainingKm: number,
    nextGrade: number,
  ): void {
    const root = this.signRoot(side, pos, side.halfWidth + ROAD_EDGE + 0.95);
    const ele = Math.round(pos.ele);
    const key = [col.name, col.ele, ele, remainingKm, nextGrade.toFixed(1)].join('|');
    const mat = this.faceMaterial('km', key, paintKmSign(col, ele, remainingKm, nextGrade));
    this.addBoard(root, KM_W, KM_H, 1.85, mat, 0.03);

    const post = new THREE.Mesh(new THREE.BoxGeometry(0.07, 2.25, 0.07), this.postMat);
    post.position.set(0, 1.0, -0.065);
    root.add(post);
    this.placeSign(root);
  }

  /** Add a finished sign and keep it for the approach zoom. */
  private placeSign(root: THREE.Group): void {
    this.shadow(root);
    this.group.add(root);
    this.signs.push({ root, x: root.position.x, z: root.position.z, scale: 1 });
  }

  /** Signs grow as the rider comes close, then return to their own size. */
  update(px: number, pz: number, dt: number): void {
    if (this.signs.length === 0) return;
    const ease = 1 - Math.exp(-6 * Math.max(0, Math.min(0.1, dt)));
    for (const sign of this.signs) {
      const dx = px - sign.x;
      const dz = pz - sign.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      const t = Math.max(0, Math.min(1, (SIGN_NEAR - dist) / (SIGN_NEAR - SIGN_CLOSE)));
      const smooth = t * t * (3 - 2 * t);
      const target = 1 + (SIGN_SCALE - 1) * smooth;
      sign.scale += (target - sign.scale) * ease;
      if (Math.abs(target - sign.scale) < 0.002) sign.scale = target;
      sign.root.scale.setScalar(sign.scale);
    }
  }

  private shadow(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    });
  }
}
