/**
 * 零外部依赖 ISO/IEC 18004 二维码编码器（Byte 模式 · ECC Level M · Version 1–10）
 *
 * 专为桌面端 CSP `default-src 'self'` 设计：纯本地计算矩阵并输出内联 SVG，不加载任何外链脚本或图片。
 * 容量最高支持 213 字节 UTF-8（配对二维码 JSON 载荷约 110–140 字节，绰绰有余）。
 */

interface VersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: ReadonlyArray<[count: number, dataCodewords: number]>;
  alignments: readonly number[];
}

/** ISO/IEC 18004 Table 9（ECC Level M，Versions 1–10） */
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 10, blocks: [[1, 16]], alignments: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 16, blocks: [[1, 28]], alignments: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 26, blocks: [[1, 44]], alignments: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 18, blocks: [[2, 32]], alignments: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 24, blocks: [[2, 43]], alignments: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 16, blocks: [[4, 27]], alignments: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 18, blocks: [[4, 31]], alignments: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], alignments: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], alignments: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], alignments: [6, 28, 50] },
];

/** GF(256) 指数/对数查表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d） */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

/** 计算 BCH(15,5) 格式信息位（ECC Level M 对应 00） */
function formatInfoBits(mask: number): number {
  const data = (0b00 << 3) | (mask & 0b111); // Level M = 00
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** 计算 BCH(18,6) 版本信息位（仅 Version >= 7） */
function versionInfoBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function totalDataCodewords(spec: VersionSpec): number {
  return spec.blocks.reduce((sum, [count, cw]) => sum + count * cw, 0);
}

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const capacityBits = totalDataCodewords(spec) * 8;
    if (headerBits + byteLen * 8 <= capacityBits) return spec;
  }
  throw new Error(`二维码数据过长（${byteLen} 字节，超出 Version 10-M 上限）`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const cap = totalDataCodewords(spec);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  // Terminator (up to 4 zero bits)
  const capBits = cap * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(cap);
  const writtenBytes = bits.length / 8;
  for (let i = 0; i < writtenBytes; i += 1) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) val = (val << 1) | bits[i * 8 + b]!;
    out[i] = val;
  }
  const padBytes = [0xec, 0x11];
  for (let i = writtenBytes; i < cap; i += 1) {
    out[i] = padBytes[(i - writtenBytes) & 1]!;
  }
  return out;
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [count, len] of spec.blocks) {
    maxDataLen = Math.max(maxDataLen, len);
    for (let i = 0; i < count; i += 1) {
      const slice = data.subarray(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
    }
  }
  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result[pos++] = blk[i]!;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      result[pos++] = ec[i]!;
    }
  }
  return result;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(grid: Uint8Array, size: number): number {
  let score = 0;
  const at = (r: number, c: number) => grid[r * size + c]!;

  // Rule 1: 5+ consecutive same-color modules in row/column
  for (let r = 0; r < size; r += 1) {
    let runColor = at(r, 0);
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (at(r, c) === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = at(r, c);
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = at(0, c);
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (at(r, c) === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = at(r, c);
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3;
    }
  }

  // Rule 4: dark ratio balance
  let dark = 0;
  for (let i = 0; i < grid.length; i += 1) dark += grid[i]!;
  const ratio = (dark * 100) / grid.length;
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
  return score;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array; // row-major 0 | 1
}

/** 编码字符串为标准 QR 矩阵（Byte 模式、ECC Level M） */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersion(bytes.length);
  const size = spec.size;
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, spec), spec);

  // Build base template: modules + function-pattern mask
  const base = new Uint8Array(size * size);
  const isFn = new Uint8Array(size * size);
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFn[r * size + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const border = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(top + dr, left + dc, border || core);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const pts = spec.alignments;
  for (const ar of pts) {
    for (const ac of pts) {
      if ((ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Dark module & reserve format info areas
  setFn(size - 8, 8, true);
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, false);
    if (i < 7) setFn(size - 1 - i, 8, false);
  }

  // Version info (Version >= 7)
  if (spec.version >= 7) {
    const vBits = versionInfoBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vBits >> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data bits in 2-column zigzag from bottom-right
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (isFn[r * size + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3]! >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        base[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestGrid = base;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFn[r * size + c] && maskCondition(mask, r, c)) {
          candidate[r * size + c] ^= 1;
        }
      }
    }
    // Write format info bits for this mask
    const fmt = formatInfoBits(mask);
    const bit = (i: number) => (fmt >> i) & 1;
    // Top-left horizontal & vertical
    for (let i = 0; i <= 5; i += 1) candidate[8 * size + i] = bit(14 - i);
    candidate[8 * size + 7] = bit(8);
    candidate[8 * size + 8] = bit(7);
    candidate[7 * size + 8] = bit(6);
    for (let i = 0; i <= 5; i += 1) candidate[(5 - i) * size + 8] = bit(5 - i);
    // Bottom-left vertical & top-right horizontal
    for (let i = 0; i <= 6; i += 1) candidate[(size - 1 - i) * size + 8] = bit(14 - i);
    for (let i = 0; i <= 7; i += 1) candidate[8 * size + (size - 8 + i)] = bit(7 - i);

    const score = penaltyScore(candidate, size);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestGrid = candidate;
    }
  }

  return { version: spec.version, size, modules: bestGrid };
}

/** 将文本渲染为纯本地单路径内联 SVG 二维码（含标准 4-module 静区，黑底白块保持最高扫码对比度） */
export function renderQrSvg(text: string, options: { size?: number; label?: string } = {}): string {
  const { size, modules } = encodeQrMatrix(text);
  const quiet = 4;
  const full = size + quiet * 2;
  const px = options.size ?? 200;
  const parts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r * size + c]) {
        parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  const aria = (options.label ?? '配对二维码').replace(/"/g, '&quot;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${full} ${full}" role="img" aria-label="${aria}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${parts.join('')}" fill="#181818"/></svg>`;
}
