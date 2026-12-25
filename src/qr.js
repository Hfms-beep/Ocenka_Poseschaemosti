// QR Code Model 2, version 5-L, byte mode. The URL fits in one RS block.
const SIZE = 37;
const DATA_BYTES = 108;
const PARITY_BYTES = 26;

function multiply(x, y) {
  let result = 0;
  for (let bit = 7; bit >= 0; bit--) {
    result = (result << 1) ^ ((result >>> 7) * 0x11d);
    result ^= ((y >>> bit) & 1) * x;
  }
  return result;
}

function withParity(bytes) {
  let divisor = [1];
  let root = 1;
  for (let i = 0; i < PARITY_BYTES; i++) {
    const next = new Array(divisor.length + 1).fill(0);
    for (const [j, value] of divisor.entries()) {
      next[j] ^= value;
      next[j + 1] ^= multiply(value, root);
    }
    divisor = next;
    root = multiply(root, 2);
  }
  const remainder = [...bytes, ...new Array(PARITY_BYTES).fill(0)];
  for (let i = 0; i < bytes.length; i++) {
    const lead = remainder[i];
    for (const [j, coefficient] of divisor.entries()) {
      remainder[i + j] ^= multiply(lead, coefficient);
    }
  }
  return [...bytes, ...remainder.slice(-PARITY_BYTES)];
}

export function qrSvg(url) {
  const input = Buffer.from(url, 'utf8');
  if (input.length > 106) throw new RangeError('QR URL exceeds 106 bytes');
  const bits = [];
  function append(value, count) {
    for (let bit = count - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  }
  append(4, 4);
  append(input.length, 8);
  for (const byte of input) append(byte, 8);
  append(0, 4);
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    bytes.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let i = 0; bytes.length < DATA_BYTES; i++) bytes.push(i % 2 ? 0x11 : 0xec);
  const codewords = withParity(bytes);
  const modules = Array.from({ length: SIZE }, () => new Array(SIZE).fill(null));

  for (let i = 0; i < SIZE; i++) {
    modules[6][i] = i % 2 === 0;
    modules[i][6] = i % 2 === 0;
  }
  for (const [cx, cy] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
        const radius = Math.max(Math.abs(dx), Math.abs(dy));
        modules[y][x] = radius !== 2 && radius !== 4;
      }
    }
  }
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      modules[30 + dy][30 + dx] = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
    }
  }

  // Error correction L and mask 0, including BCH check bits and format mask.
  const format = 0x77c4;
  const formatBit = (i) => Boolean((format >>> i) & 1);
  for (let i = 0; i <= 5; i++) modules[i][8] = formatBit(i);
  modules[7][8] = formatBit(6);
  modules[8][8] = formatBit(7);
  modules[8][7] = formatBit(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = formatBit(i);
  for (let i = 0; i < 8; i++) modules[8][SIZE - 1 - i] = formatBit(i);
  for (let i = 8; i < 15; i++) modules[SIZE - 15 + i][8] = formatBit(i);
  modules[SIZE - 8][8] = true;

  let bitIndex = 0;
  let upward = true;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let row = 0; row < SIZE; row++) {
      const y = upward ? SIZE - 1 - row : row;
      for (let column = 0; column < 2; column++) {
        const x = right - column;
        if (modules[y][x] !== null) continue;
        const bit = ((codewords[bitIndex >>> 3] ?? 0) >>> (7 - (bitIndex & 7))) & 1;
        modules[y][x] = Boolean(bit ^ Number((x + y) % 2 === 0));
        bitIndex++;
      }
    }
    upward = !upward;
  }
  const path = [];
  for (const [y, row] of modules.entries()) {
    for (const [x, dark] of row.entries()) {
      if (dark) path.push(`M${x + 4} ${y + 4}h1v1h-1z`);
    }
  }
  const size = SIZE + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="white" d="M0 0h${size}v${size}H0z"/><path fill="#102218" d="${path.join('')}"/></svg>`;
}
