// Width and height read from an image's headers; nothing is decoded.
export interface Dimensions { width: number; height: number }

const largest = (found: Dimensions[]): Dimensions | null => {
  if (!found.length || found.some((d) => d.width < 1 || d.height < 1)) return null;
  return { width: Math.max(...found.map((d) => d.width)), height: Math.max(...found.map((d) => d.height)) };
};

function png(b: Buffer): Dimensions | null {
  if (b.length < 24 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return largest([{ width: b.readUInt32BE(16), height: b.readUInt32BE(20) }]);
}

function jpeg(b: Buffer): Dimensions | null {
  const found: Dimensions[] = [];
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null;
    while (b[i] === 0xff) i++;
    const m = b[i++];
    if (m === undefined || m === 0xd9 || m === 0xda) break;
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
    if (i + 2 > b.length) return null;
    const len = b.readUInt16BE(i);
    if (len < 2 || i + len > b.length) return null;
    // Start-of-frame markers; C4 (tables), C8 (reserved) and CC (arithmetic coding) are not.
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 7) return null;
      found.push({ height: b.readUInt16BE(i + 3), width: b.readUInt16BE(i + 5) });
    }
    i += len;
  }
  return largest(found);
}

function webp(b: Buffer): Dimensions | null {
  const found: Dimensions[] = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const type = b.toString('latin1', i, i + 4), len = b.readUInt32LE(i + 4), d = i + 8;
    if (d + len > b.length) return null;
    if (type === 'VP8X') {
      if (len < 10) return null;
      found.push({ width: b.readUIntLE(d + 4, 3) + 1, height: b.readUIntLE(d + 7, 3) + 1 });
    } else if (type === 'VP8 ') {
      if (len < 10 || b.readUIntBE(d + 3, 3) !== 0x9d012a) return null;
      found.push({ width: b.readUInt16LE(d + 6) & 0x3fff, height: b.readUInt16LE(d + 8) & 0x3fff });
    } else if (type === 'VP8L') {
      if (len < 5 || b[d] !== 0x2f) return null;
      const bits = b.readUInt32LE(d + 1);
      found.push({ width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 });
    }
    i = d + len + (len & 1);
  }
  return largest(found);
}

export function imageDimensions(data: Buffer, type: 'image/jpeg' | 'image/png' | 'image/webp'): Dimensions | null {
  if (type === 'image/png') return png(data);
  if (type === 'image/jpeg') return jpeg(data);
  return webp(data);
}
