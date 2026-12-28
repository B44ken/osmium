const RS_BLOCKS_L: readonly (readonly [number, number, number][])[] = [
  [[1, 26, 19]],
  [[1, 44, 34]],
  [[1, 70, 55]],
  [[1, 100, 80]],
  [[1, 134, 108]],
  [[2, 86, 68]],
  [[2, 98, 78]],
  [[2, 121, 97]],
  [[2, 146, 116]],
  [[2, 86, 68], [2, 87, 69]],
];

const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: number[], ecCount: number): number[] {
  const gen = rsGenerator(ecCount);
  const rem = new Array<number>(ecCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function dataCapacityBits(version: number): number {
  let codewords = 0;
  for (const [count, , dataCount] of RS_BLOCKS_L[version - 1]) {
    codewords += count * dataCount;
  }
  return codewords * 8;
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

function chooseVersion(byteLength: number): number {
  for (let version = 1; version <= 10; version++) {
    const countBits = version < 10 ? 8 : 16;
    const needed = 4 + countBits + byteLength * 8;
    if (needed <= dataCapacityBits(version)) return version;
  }
  throw new Error("QR payload too long: maximum is 271 bytes");
}

function encodeData(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCapacityBits(version);
  const bits: number[] = [];
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) appendBits(bits, byte, 8);

  const terminator = Math.min(4, capacity - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j++) value = (value << 1) | bits[i + j];
    data.push(value);
  }
  while (data.length * 8 < capacity) {
    data.push(0xec);
    if (data.length * 8 < capacity) data.push(0x11);
  }
  return data;
}

interface RsBlock {
  totalCount: number;
  dataCount: number;
}

function rsBlocksFor(version: number): RsBlock[] {
  const blocks: RsBlock[] = [];
  for (const [count, totalCount, dataCount] of RS_BLOCKS_L[version - 1]) {
    for (let i = 0; i < count; i++) blocks.push({ totalCount, dataCount });
  }
  return blocks;
}

function interleave(data: number[], blocks: RsBlock[]): number[] {
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  let maxData = 0;
  let maxEc = 0;

  for (const block of blocks) {
    const dc = data.slice(offset, offset + block.dataCount);
    offset += block.dataCount;
    const ecCount = block.totalCount - block.dataCount;
    const ec = rsRemainder(dc, ecCount);
    dataBlocks.push(dc);
    ecBlocks.push(ec);
    maxData = Math.max(maxData, dc.length);
    maxEc = Math.max(maxEc, ec.length);
  }

  const result: number[] = [];
  for (let i = 0; i < maxData; i++) {
    for (const dc of dataBlocks) {
      if (i < dc.length) result.push(dc[i]);
    }
  }
  for (let i = 0; i < maxEc; i++) {
    for (const ec of ecBlocks) {
      if (i < ec.length) result.push(ec[i]);
    }
  }
  return result;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      throw new Error("invalid mask");
  }
}

function bchDigit(value: number): number {
  let digit = 0;
  while (value !== 0) {
    digit++;
    value >>>= 1;
  }
  return digit;
}

function formatBits(mask: number): number {
  const data = (1 << 3) | mask;
  const g15 = 0x537;
  let rem = data << 10;
  while (bchDigit(rem) - bchDigit(g15) >= 0) {
    rem ^= g15 << (bchDigit(rem) - bchDigit(g15));
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  const g18 = 0x1f25;
  let rem = version << 12;
  while (bchDigit(rem) - bchDigit(g18) >= 0) {
    rem ^= g18 << (bchDigit(rem) - bchDigit(g18));
  }
  return (version << 12) | rem;
}

function placeFinder(modules: (boolean | null)[][], row0: number, col0: number): void {
  const size = modules.length;
  for (let r = -1; r <= 7; r++) {
    const row = row0 + r;
    if (row < 0 || row >= size) continue;
    for (let c = -1; c <= 7; c++) {
      const col = col0 + c;
      if (col < 0 || col >= size) continue;
      const dark =
        (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
        (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
        (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      modules[row][col] = dark;
    }
  }
}

function placeFunctionPatterns(modules: (boolean | null)[][], version: number, test: boolean): void {
  const size = modules.length;
  placeFinder(modules, 0, 0);
  placeFinder(modules, size - 7, 0);
  placeFinder(modules, 0, size - 7);

  const positions = ALIGNMENT_POSITIONS[version - 1];
  for (const row of positions) {
    for (const col of positions) {
      if (modules[row][col] !== null) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          modules[row + r][col + c] = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (modules[6][i] === null) modules[6][i] = i % 2 === 0;
    if (modules[i][6] === null) modules[i][6] = i % 2 === 0;
  }

  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = !test && ((bits >> i) & 1) === 1;
      modules[Math.floor(i / 3)][(i % 3) + size - 11] = bit;
      modules[(i % 3) + size - 11][Math.floor(i / 3)] = bit;
    }
  }
}

function placeFormat(modules: (boolean | null)[][], mask: number, test: boolean): void {
  const size = modules.length;
  const bits = formatBits(mask);
  for (let i = 0; i < 15; i++) {
    const bit = !test && ((bits >> i) & 1) === 1;
    let row: number;
    if (i < 6) row = i;
    else if (i < 8) row = i + 1;
    else row = size - 15 + i;
    modules[row][8] = bit;
  }
  for (let i = 0; i < 15; i++) {
    const bit = !test && ((bits >> i) & 1) === 1;
    let col: number;
    if (i < 8) col = size - i - 1;
    else if (i < 9) col = 15 - i;
    else col = 15 - i - 1;
    modules[8][col] = bit;
  }
  modules[size - 8][8] = !test;
}

function placeData(modules: boolean[][], codewords: number[], mask: number): void {
  const size = modules.length;
  let row = size - 1;
  let inc = -1;
  let bitIndex = 7;
  let byteIndex = 0;

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    while (true) {
      for (let c = 0; c < 2; c++) {
        const x = col - c;
        if (modules[row][x] === null || (modules as any)[row][x] === undefined) {
          let dark = false;
          if (byteIndex < codewords.length) {
            dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1;
          }
          if (maskPredicate(mask, row, x)) dark = !dark;
          modules[row][x] = dark;
          bitIndex--;
          if (bitIndex === -1) {
            byteIndex++;
            bitIndex = 7;
          }
        }
      }
      row += inc;
      if (row < 0 || row >= size) {
        row -= inc;
        inc = -inc;
        break;
      }
    }
  }
}

function buildMatrix(version: number, codewords: number[], mask: number, test: boolean): boolean[][] {
  const size = version * 4 + 17;
  const modules: (boolean | null)[][] = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  placeFunctionPatterns(modules, version, test);
  placeFormat(modules, mask, test);
  const filled = modules as boolean[][];
  placeData(filled, codewords, mask);
  return filled;
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let sameCount = 0;
      const dark = modules[row][col];
      for (let r = -1; r <= 1; r++) {
        if (row + r < 0 || row + r >= size) continue;
        for (let c = -1; c <= 1; c++) {
          if (col + c < 0 || col + c >= size) continue;
          if (r === 0 && c === 0) continue;
          if (dark === modules[row + r][col + c]) sameCount++;
        }
      }
      if (sameCount > 5) score += 3 + sameCount - 5;
    }
  }

  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      let count = 0;
      if (modules[row][col]) count++;
      if (modules[row + 1][col]) count++;
      if (modules[row][col + 1]) count++;
      if (modules[row + 1][col + 1]) count++;
      if (count === 0 || count === 4) score += 3;
    }
  }

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size - 6; col++) {
      if (
        modules[row][col] &&
        !modules[row][col + 1] &&
        modules[row][col + 2] &&
        modules[row][col + 3] &&
        modules[row][col + 4] &&
        !modules[row][col + 5] &&
        modules[row][col + 6]
      ) {
        score += 40;
      }
    }
  }
  for (let col = 0; col < size; col++) {
    for (let row = 0; row < size - 6; row++) {
      if (
        modules[row][col] &&
        !modules[row + 1][col] &&
        modules[row + 2][col] &&
        modules[row + 3][col] &&
        modules[row + 4][col] &&
        !modules[row + 5][col] &&
        modules[row + 6][col]
      ) {
        score += 40;
      }
    }
  }

  let darkCount = 0;
  for (let col = 0; col < size; col++) {
    for (let row = 0; row < size; row++) {
      if (modules[row][col]) darkCount++;
    }
  }
  const ratio = Math.abs((100 * darkCount) / size / size - 50) / 5;
  score += ratio * 10;

  return score;
}

export function encodeQr(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 271) {
    throw new Error("QR payload too long: maximum is 271 bytes");
  }
  const version = chooseVersion(bytes.length);
  const data = encodeData(bytes, version);
  const codewords = interleave(data, rsBlocksFor(version));

  let bestMask = 0;
  let bestScore = 0;
  for (let mask = 0; mask < 8; mask++) {
    const matrix = buildMatrix(version, codewords, mask, true);
    const score = penaltyScore(matrix);
    if (mask === 0 || score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
  }
  return buildMatrix(version, codewords, bestMask, false);
}

export function qrTerminal(text: string): string {
  const matrix = encodeQr(text);
  const size = matrix.length;
  const quiet = 2;
  const total = size + quiet * 2;
  const lines: string[] = [];
  const isDark = (x: number, y: number): boolean => {
    const mx = x - quiet;
    const my = y - quiet;
    if (mx < 0 || my < 0 || mx >= size || my >= size) return false;
    return matrix[my][mx];
  };
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x++) {
      const top = isDark(x, y);
      const bottom = y + 1 < total ? isDark(x, y + 1) : false;
      if (top && bottom) line += "\u2588";
      else if (top && !bottom) line += "\u2580";
      else if (!top && bottom) line += "\u2584";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
