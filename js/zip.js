// 最小限の zip 読み書き（外部ライブラリなし）。
// 書き: 無圧縮（stored）。写真・PDF はもともと圧縮済みなので十分。JSON は createZipDeflate で圧縮（deflate）できる。
// 読み: stored と deflate（DecompressionStream('deflate-raw')）。Zip64（4GB超）は未対応。

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** entries: [{ name, data: Uint8Array }] → Blob(application/zip) */
export function createZip(entries) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const e of entries) {
    const name = enc.encode(e.name), data = e.data, crc = crc32(data);
    const body = e.comp || data, method = e.comp ? 8 : 0;  // comp: deflate 済みの中身
    if (offset + body.length > 0xFFFFFFFF) throw new Error('バックアップが 4GB を超えるため作れません');
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, body.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, body);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, method, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, body.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

/** 中身を deflate で圧縮して zip にする（CompressionStream が無いブラウザでは無圧縮） */
export async function createZipDeflate(entries) {
  if (typeof CompressionStream === 'undefined') return createZip(entries);
  const out = [];
  for (const e of entries) {
    if (e.store) { out.push(e); continue; }  // 写真など圧縮済みのものはそのまま
    const comp = new Uint8Array(await new Response(new Blob([e.data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    out.push(comp.length < e.data.length ? { ...e, comp } : e);
  }
  return createZip(out);
}

/** Blob → [{ name, size, read(): Promise<Uint8Array> }] */
export async function readZip(blob) {
  const tailLen = Math.min(blob.size, 22 + 65535);
  const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip ファイルとして読めませんでした');
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if (cdOff === 0xFFFFFFFF || count === 0xFFFF) throw new Error('4GB を超える zip（Zip64）には対応していません。中の JSON を取り出して選んでください');
  const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const utf8 = new TextDecoder('utf-8'), sjis = (() => { try { return new TextDecoder('shift_jis'); } catch { return utf8; } })();
  const out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('zip の目次が壊れています');
    const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
    const csize = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true);
    const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
    const lho = cd.getUint32(p + 42, true), crc = cd.getUint32(p + 16, true);
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen);
    const name = (flags & 0x0800 ? utf8 : sjis).decode(nameBytes);
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    out.push({
      name, size, method,
      async read() {
        const lh = new DataView(await blob.slice(lho, lho + 30).arrayBuffer());
        const start = lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
        const raw = blob.slice(start, start + csize);
        let u8;
        if (method === 0) u8 = new Uint8Array(await raw.arrayBuffer());
        else if (method === 8) {
          if (typeof DecompressionStream === 'undefined') throw new Error('このブラウザは圧縮 zip を開けません。zip を展開して中の JSON を選んでください');
          u8 = new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
        } else throw new Error(`未対応の圧縮方式です（${method}）: ${name}`);
        // 中身が壊れていないか（サイズと CRC）を確かめる
        if (u8.length !== size || crc32(u8) !== crc) throw new Error(`zip の中身が壊れています: ${name}`);
        return u8;
      },
    });
  }
  return out;
}
