/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code (Model 2, Byte mode, ECC Level M, Versions 1-10)
 * Renders a crisp high-contrast SVG for redemption tokens in browser and Node.js.
 */
(function (root) {
  "use strict";

  // [dataCodewords, ecCodewordsPerBlock, [group1Blocks, group1Data, group2Blocks, group2Data]] for ECC Level M
  const VERSION_TABLE_M = {
    1:  [16,  10, [1, 16, 0, 0]],
    2:  [28,  16, [1, 28, 0, 0]],
    3:  [44,  26, [1, 44, 0, 0]],
    4:  [64,  18, [2, 32, 0, 0]],
    5:  [86,  24, [2, 43, 0, 0]],
    6:  [108, 16, [4, 27, 0, 0]],
    7:  [124, 18, [4, 31, 0, 0]],
    8:  [154, 22, [2, 38, 2, 39]],
    9:  [182, 22, [3, 36, 2, 37]],
    10: [216, 26, [4, 43, 1, 44]]
  };

  const ALIGNMENT_CENTERS = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
  };

  const REMAINDER_BITS = { 1: 0, 2: 7, 3: 7, 4: 7, 5: 7, 6: 7, 7: 0, 8: 0, 9: 0, 10: 0 };

  // Precomputed GF(256) log/exp tables with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGalois() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const res = new Uint8Array(data.length + ecCount);
    res.set(data);
    for (let i = 0; i < data.length; i++) {
      const factor = res[i];
      if (factor !== 0) {
        for (let j = 0; j < gen.length; j++) {
          res[i + j] ^= gfMul(gen[j], factor);
        }
      }
    }
    return res.slice(data.length);
  }

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(str));
    }
    return Array.from(Buffer.from(str, "utf8"));
  }

  function chooseVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const capBits = VERSION_TABLE_M[v][0] * 8;
      const headerBits = v < 10 ? 4 + 8 : 4 + 16;
      if (headerBits + byteLen * 8 <= capBits) return v;
    }
    throw new Error("QR payload exceeds supported version 10-M capacity.");
  }

  function buildCodewords(bytes, version) {
    const [totalDataCodewords, ecPerBlock, blockSpec] = VERSION_TABLE_M[version];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };

    // Byte mode (0100)
    pushBits(0b0100, 4);
    pushBits(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);

    const maxBits = totalDataCodewords * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      data.push(byte);
    }
    const pads = [0xec, 0x11];
    let padIdx = 0;
    while (data.length < totalDataCodewords) {
      data.push(pads[padIdx % 2]);
      padIdx++;
    }

    const [g1Count, g1Len, g2Count, g2Len] = blockSpec;
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < g1Count + g2Count; b++) {
      const len = b < g1Count ? g1Len : g2Len;
      const block = Uint8Array.from(data.slice(offset, offset + len));
      offset += len;
      dataBlocks.push(block);
      ecBlocks.push(rsComputeRemainder(block, ecPerBlock));
    }

    const out = [];
    const maxDataLen = Math.max(g1Len, g2Len);
    for (let i = 0; i < maxDataLen; i++) {
      for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const blk of ecBlocks) out.push(blk[i]);
    }
    return out;
  }

  function createMatrix(version) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Int8Array(size)); // 0/1
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, val) => {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        modules[r][c] = val ? 1 : 0;
        isFunc[r][c] = 1;
      }
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const on =
            dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(r, c, on);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const centers = ALIGNMENT_CENTERS[version];
    for (const r of centers) {
      for (const c of centers) {
        if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const on = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
            setFunc(r + dr, c + dc, on);
          }
        }
      }
    }

    // Reserve format info areas
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFunc(8, i, 0);
        setFunc(i, 8, 0);
      }
    }
    for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, 0);
    for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, 0);
    setFunc(size - 8, 8, 1); // Dark module

    // Version info for versions >= 7
    if (version >= 7) {
      let rem = version;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const bits = (version << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = (bits >>> i) & 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    return { size, modules, isFunc };
  }

  function placeData(matrix, codewords, version) {
    const { size, modules, isFunc } = matrix;
    const totalBits = codewords.length * 8 + REMAINDER_BITS[version];
    let bitIndex = 0;
    let upward = true;

    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (!isFunc[row][c]) {
            let bit = 0;
            if (bitIndex < codewords.length * 8) {
              bit = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
            }
            modules[row][c] = bit;
            bitIndex++;
          }
        }
      }
      upward = !upward;
    }
  }

  function maskCondition(mask, r, c) {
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

  function applyMaskAndFormat(matrix, mask) {
    const { size, modules, isFunc } = matrix;
    const m = modules.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          m[r][c] ^= 1;
        }
      }
    }

    // ECC Level M = 00
    const data = (0b00 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fmt = ((data << 10) | rem) ^ 0x5412;

    for (let i = 0; i <= 5; i++) m[8][i] = (fmt >>> i) & 1;
    m[8][7] = (fmt >>> 6) & 1;
    m[8][8] = (fmt >>> 7) & 1;
    m[7][8] = (fmt >>> 8) & 1;
    for (let i = 9; i < 15; i++) m[14 - i][8] = (fmt >>> i) & 1;

    for (let i = 0; i < 8; i++) m[8][size - 1 - i] = (fmt >>> i) & 1;
    for (let i = 8; i < 15; i++) m[size - 15 + i][8] = (fmt >>> i) & 1;
    m[size - 8][8] = 1;
    return m;
  }

  function scorePenalty(m) {
    const n = m.length;
    let penalty = 0;

    // Rule 1: 5+ consecutive same-color modules
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (m[r][c] === m[r][c - 1]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (m[r][c] === m[r - 1][c]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }

    // Rule 2: 2x2 blocks
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) penalty += 3;
      }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns
    const checkSeq = (arr) => {
      let hits = 0;
      for (let i = 0; i <= arr.length - 11; i++) {
        if (
          arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 0 && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0
        ) hits++;
        if (
          arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 1 && arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1
        ) hits++;
      }
      return hits * 40;
    };
    for (let r = 0; r < n; r++) penalty += checkSeq(m[r]);
    for (let c = 0; c < n; c++) {
      const col = new Int8Array(n);
      for (let r = 0; r < n; r++) col[r] = m[r][c];
      penalty += checkSeq(col);
    }

    // Rule 4: dark ratio
    let dark = 0;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
    const pct = (dark * 100) / (n * n);
    penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return penalty;
  }

  function encodeQrMatrix(text) {
    if (typeof text !== "string" || !text) {
      throw new Error("QR content must be a non-empty string.");
    }
    const bytes = toUtf8Bytes(text);
    const version = chooseVersion(bytes.length);
    const codewords = buildCodewords(bytes, version);
    const base = createMatrix(version);
    placeData(base, codewords, version);

    let bestMatrix = null;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = applyMaskAndFormat(base, mask);
      const score = scorePenalty(candidate);
      if (score < bestScore) {
        bestScore = score;
        bestMatrix = candidate;
      }
    }
    return bestMatrix;
  }

  function renderQrSvg(text, { margin = 4, darkColor = "#000000", lightColor = "#FFFFFF" } = {}) {
    const matrix = encodeQrMatrix(text);
    const n = matrix.length;
    const total = n + margin * 2;
    let paths = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (matrix[r][c]) {
          paths += `M${c + margin},${r + margin}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Offer redemption QR code"><rect width="${total}" height="${total}" fill="${lightColor}"/><path d="${paths}" fill="${darkColor}"/></svg>`;
  }

  const api = { encodeQrMatrix, renderQrSvg };
  if (typeof root !== "undefined") root.MozonQrCode = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
