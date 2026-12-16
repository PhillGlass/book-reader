/* Codifica MP3 (mono) dentro un web worker, con lamejs (vendor/lame.min.js).
   Modalità:
   - { mode: 'wav', files: [File, ...], kbps }  → uno o più WAV letti a blocchi e uniti in un solo MP3
   - { mode: 'pcm-begin', rate, kbps }, { mode: 'pcm', data: Int16Array }, { mode: 'pcm-end' }
       → campioni già decodificati (usato per unire MP3/M4A con caratteristiche diverse) */
importScripts('vendor/lame.min.js');

const RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const tag = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

async function readWavHeader(file) {
  const head = new DataView(await file.slice(0, 12).arrayBuffer());
  if (head.byteLength < 12 || tag(head, 0) !== 'RIFF' || tag(head, 8) !== 'WAVE') throw new Error(`«${file.name}» non è un file WAV valido`);
  let pos = 12, fmt = null;
  while (pos + 8 <= file.size) {
    const ch = new DataView(await file.slice(pos, pos + 8).arrayBuffer());
    const id = tag(ch, 0), size = ch.getUint32(4, true);
    if (id === 'fmt ') {
      const f = new DataView(await file.slice(pos + 8, pos + 8 + Math.min(size, 40)).arrayBuffer());
      let format = f.getUint16(0, true);
      if (format === 0xFFFE && size >= 26) format = f.getUint16(24, true); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels: f.getUint16(2, true), rate: f.getUint32(4, true), bits: f.getUint16(14, true) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('intestazione WAV incompleta');
      let len = size;
      if (!len || len === 0xFFFFFFFF || pos + 8 + len > file.size) len = file.size - pos - 8;
      if (!((fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && fmt.bits === 32))) throw new Error(`formato WAV non supportato (${fmt.format}/${fmt.bits} bit)`);
      return { ...fmt, offset: pos + 8, length: len, frames: Math.floor(len / (fmt.bits / 8 * fmt.channels)) };
    }
    pos += 8 + size + (size % 2);
  }
  throw new Error('dati audio non trovati nel WAV');
}

let enc = null, out = [], samples = 0, rate = 0;
const begin = (r, kbps) => { enc = new lamejs.Mp3Encoder(1, r, kbps || 64); out = []; samples = 0; rate = r; };
const push = mono => { const mp3 = enc.encodeBuffer(mono); if (mp3.length) out.push(new Uint8Array(mp3)); samples += mono.length; };
const finish = () => {
  const end = enc.flush(); if (end.length) out.push(new Uint8Array(end));
  postMessage({ done: true, blob: new Blob(out, { type: 'audio/mpeg' }), duration: samples / rate });
  enc = null; out = [];
};

async function encodeWavs(files, kbps) {
  const heads = [];
  for (const f of files) heads.push(await readWavHeader(f));
  const r = heads[0].rate;
  if (heads.some(h => h.rate !== r)) throw Object.assign(new Error('le parti hanno frequenze di campionamento diverse'), { code: 'RATE_MISMATCH' });
  if (!RATES.includes(r)) throw Object.assign(new Error('frequenza di campionamento non supportata: ' + r), { code: 'RATE_MISMATCH' });
  begin(r, kbps);
  const totalFrames = heads.reduce((a, h) => a + h.frames, 0);
  let doneAll = 0, lastPct = -1;
  for (let k = 0; k < files.length; k++) {
    const file = files[k], h = heads[k], bps = h.bits / 8, frameBytes = bps * h.channels;
    const block = 1152 * 200;
    let done = 0;
    while (done < h.frames) {
      const n = Math.min(block, h.frames - done);
      const start = h.offset + done * frameBytes;
      const dv = new DataView(await file.slice(start, start + n * frameBytes).arrayBuffer());
      const mono = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let c = 0; c < h.channels; c++) {
          const o = i * frameBytes + c * bps; let v;
          if (h.format === 3) v = Math.max(-1, Math.min(1, dv.getFloat32(o, true))) * 32767;
          else if (h.bits === 16) v = dv.getInt16(o, true);
          else if (h.bits === 24) v = (dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 256;
          else if (h.bits === 32) v = dv.getInt32(o, true) / 65536;
          else v = (dv.getUint8(o) - 128) * 256;
          sum += v;
        }
        mono[i] = sum / h.channels;
      }
      push(mono);
      done += n; doneAll += n;
      const pct = Math.floor(doneAll / totalFrames * 100);
      if (pct !== lastPct) { lastPct = pct; postMessage({ progress: pct }); }
    }
  }
  finish();
}

onmessage = async e => {
  const d = e.data;
  try {
    if (d.mode === 'pcm-begin') begin(d.rate, d.kbps);
    else if (d.mode === 'pcm') { push(d.data); if (d.progress != null) postMessage({ progress: d.progress }); }
    else if (d.mode === 'pcm-end') finish();
    else await encodeWavs(d.files || [d.file], d.kbps);
  } catch (err) {
    postMessage({ error: err.message || String(err), code: err.code || null });
  }
};
