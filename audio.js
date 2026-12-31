/* =====================================================================
   Book Reader — audio dei capitoli e dei riassunti
   - AudioLib: caricamento (con conversione WAV→MP3), nomi, gestione, esportazione testi
   - TextMap:  mappa tra posizione nel testo (caratteri) e capitolo
   - Player:   lettore integrato con sincronizzazione stimata testo↔audio
   ===================================================================== */
'use strict';

/* Regole per i nomi dei file (maiuscole, spazi, trattini ed estensione non contano):
   - riassunto del capitolo N:  R + numero  → R01, R1, riassunto 01
   - capitolo N:                qualsiasi nome che contiene il numero (vale l'ultimo) → 01, C01, cap 1, Capitolo 01, Lo Hobbit 01
   L'app li rinomina in forma standard: C01.mp3, R01.mp3 */
const AudioLib = {
  EXT_RE: /\.(mp3|m4a|aac|wav|ogg|oga|opus|webm|mp4|flac)$/i,
  MAX_CLOUD: 50 * 1024 * 1024,   // limite per file del piano gratuito di Supabase
  KBPS: 64,                      // qualità MP3 per la voce (mono)
  urls: new Map(),

  slug(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); },
  pad(n, max) { return String(n).padStart(max > 99 ? 3 : 2, '0'); },
  stdName(key, max, ext) {
    const [t, a, b] = key.split(':');
    let base;
    if (t === 'sum') base = 'R' + this.pad(+a, max);
    else if (t === 'ch') base = 'C' + this.pad(+a, max);
    else base = this.slug(a) + (b && b !== '*' ? '-' + this.pad(+b, max) : '');
    return base + (ext ? '.' + ext.toLowerCase() : '');
  },
  label(key) {
    const [t, a, b] = key.split(':');
    if (t === 'ch') { const c = Reader.meta && Reader.meta.id && Reader.chapter && Reader.chapters.length ? Reader.chapter(+a) : null; return 'Capitolo ' + a + (c ? ' · ' + c.title : ''); }
    if (t === 'sum') return 'Riassunto · capitolo ' + a;
    return `Scheda «${a}» (non più usato)`;
  },
  match(fileName, maxCh) {
    const base = this.slug(fileName.replace(/\.[^.]+$/, ''));
    const check = (n, t) => {
      if (n < 1 || (maxCh && n > maxCh)) return { error: `il libro non ha un capitolo ${n}` };
      return { key: t + ':' + n };
    };
    let m = base.match(/^(?:.*-)?(?:r|riassunto|riass|sommario|summary)-?(\d{1,3})$/);
    if (m) return check(+m[1], 'sum');
    // capitolo diviso in parti: 01-1, 01-2, C01_3, "Capitolo 1 parte 2"
    m = base.match(/(\d{1,3})-(?:parte-|part-|pt-|p-)?(\d{1,2})$/);
    if (m) { const r = check(+m[1], 'ch'); if (!r.error) r.part = +m[2]; return r; }
    m = base.match(/(\d{1,3})(?!.*\d)/);
    if (m) return check(+m[1], 'ch');
    return { error: 'nel nome non c\'è il numero del capitolo' };
  },

  objUrl(bookId, key, blob) {
    const k = bookId + ':' + key;
    if (!this.urls.has(k)) this.urls.set(k, URL.createObjectURL(blob));
    return this.urls.get(k);
  },
  forgetBook(bookId) { for (const [k, u] of [...this.urls]) if (k.startsWith(bookId + ':')) { URL.revokeObjectURL(u); this.urls.delete(k); } },
  forget(bookId, key) { const k = bookId + ':' + key; if (this.urls.has(k)) { URL.revokeObjectURL(this.urls.get(k)); this.urls.delete(k); } },
  async url(meta, key) {
    const a = meta.audio && meta.audio[key];
    let downloading = false;
    // se l'audio è stato sostituito su un altro dispositivo, qui si scarica quello nuovo
    const { blob, fresh } = await Cloud.cached(meta, 'audio:' + key, a && a.path, () => { downloading = true; toast('Scarico l\'audio…', 30000); });
    if (downloading) $('#toast').hidden = true;
    if (!blob) throw new Error(a && a.localOnly ? 'questo audio è solo sul dispositivo dove è stato caricato' : 'audio non disponibile su questo dispositivo');
    if (fresh) this.forget(meta.id, key);
    return this.objUrl(meta.id, key, blob);
  },
  async fresh(meta) { return (await DB.get('meta', meta.id)) || meta; },
  async comp(meta) {
    if (Reader.meta && Reader.meta.id === meta.id && Reader.comp) return Reader.comp;
    const { blob } = await Cloud.cached(meta, 'companion', meta.companionPath);
    if (!blob) return null;
    try { return await Companion.load(blob, meta.companionName); } catch (e) { return null; }
  },

  /** WAV → MP3 in un web worker. */
  convert(files, onProgress) {
    files = Array.isArray(files) ? files : [files];
    return new Promise((resolve, reject) => {
      const w = new Worker('audio-worker.js');
      w.onmessage = e => {
        const d = e.data;
        if (d.progress != null) onProgress && onProgress(d.progress);
        else if (d.done) { w.terminate(); resolve(d); }
        else if (d.error) { w.terminate(); reject(Object.assign(new Error(d.error), { code: d.code })); }
      };
      w.onerror = e => { w.terminate(); reject(new Error(e.message || 'errore di conversione')); };
      w.postMessage({ mode: 'wav', files, kbps: this.KBPS });
    });
  },
  /* ---- capitolo in più parti → un solo MP3 ---- */
  extOf(f) { return ((f.name.match(this.EXT_RE) || [, ''])[1] || '').toLowerCase(); },
  /** Legge l'inizio di un MP3: dove cominciano/finiscono i dati audio e le caratteristiche dei frame. */
  async mp3Info(f) {
    const head = new Uint8Array(await f.slice(0, 131072).arrayBuffer());
    let pos = 0;
    while (head[pos] === 0x49 && head[pos + 1] === 0x44 && head[pos + 2] === 0x33) { // ID3v2
      const size = (head[pos + 6] << 21) | (head[pos + 7] << 14) | (head[pos + 8] << 7) | head[pos + 9];
      pos += 10 + size + ((head[pos + 5] & 0x10) ? 10 : 0);
      if (pos >= head.length) return null;
    }
    while (pos + 4 < head.length && !(head[pos] === 0xFF && (head[pos + 1] & 0xE0) === 0xE0 && ((head[pos + 1] >> 1) & 3) === 1)) pos++;
    if (pos + 4 >= head.length) return null;
    const b1 = head[pos + 1], b2 = head[pos + 2], b3 = head[pos + 3];
    const ver = (b1 >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }[ver];
    const br = (ver === 3 ? BR1 : BR2)[b2 >> 4] * 1000, sr = SR && SR[(b2 >> 2) & 3];
    if (!br || !sr) return null;
    const mono = (b3 >> 6) === 3, pad = (b2 >> 1) & 1;
    const flen = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
    const side = ver === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const t = String.fromCharCode(...head.slice(pos + 4 + side, pos + 8 + side));
    const vbri = String.fromCharCode(...head.slice(pos + 36, pos + 40)) === 'VBRI';
    let start = pos;
    if (t === 'Info') start = pos + flen; // frame informativo di un CBR: si salta
    let end = f.size;
    if (f.size > 128) { const tail = new Uint8Array(await f.slice(f.size - 128, f.size - 125).arrayBuffer()); if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) end -= 128; } // ID3v1
    return { start, end, ver, sr, mono, br, vbr: t === 'Xing' || vbri };
  },
  /** Decodifica qualsiasi formato e ricodifica tutto in un solo MP3 (più lento, usato solo se serve). */
  async reencode(files, onProgress) {
    const RATE = 22050;
    const w = new Worker('audio-worker.js');
    const result = new Promise((resolve, reject) => {
      w.onmessage = e => { const d = e.data; if (d.progress != null) onProgress && onProgress(d.progress); else if (d.done) { w.terminate(); resolve(d); } else if (d.error) { w.terminate(); reject(new Error(d.error)); } };
      w.onerror = e => { w.terminate(); reject(new Error(e.message || 'errore di conversione')); };
    });
    w.postMessage({ mode: 'pcm-begin', rate: RATE, kbps: this.KBPS });
    for (let i = 0; i < files.length; i++) {
      const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const ctx = new Ctx(1, 1, RATE);
      const ab = await files[i].arrayBuffer();
      const buf = await new Promise((ok, ko) => { const p = ctx.decodeAudioData(ab, ok, ko); if (p && p.then) p.then(ok, ko); }) // forma compatibile con Safari
        .catch(() => { throw new Error(`impossibile leggere «${files[i].name}»`); });
      const n = buf.length, chs = buf.numberOfChannels, mono = new Int16Array(n);
      const data = []; for (let c = 0; c < chs; c++) data.push(buf.getChannelData(c));
      for (let k = 0; k < n; k++) { let v = 0; for (let c = 0; c < chs; c++) v += data[c][k]; v /= chs; mono[k] = Math.max(-1, Math.min(1, v)) * 32767; }
      w.postMessage({ mode: 'pcm', data: mono, progress: Math.round((i + 1) / files.length * 100) }, [mono.buffer]);
    }
    w.postMessage({ mode: 'pcm-end' });
    return result;
  },
  /** Unisce le parti di un capitolo. Restituisce { blob, ext, duration, how }. */
  async mergeParts(files, onProgress) {
    const exts = files.map(f => this.extOf(f));
    if (exts.every(x => x === 'wav')) {
      try { const r = await this.convert(files, onProgress); return { blob: r.blob, ext: 'mp3', duration: r.duration, how: 'WAV uniti e convertiti in MP3' }; }
      catch (e) { if (e.code !== 'RATE_MISMATCH') throw e; }
    } else if (exts.every(x => x === 'mp3')) {
      const infos = await Promise.all(files.map(f => this.mp3Info(f)));
      const a = infos[0];
      if (infos.every(i => i && !i.vbr && i.ver === a.ver && i.sr === a.sr && i.mono === a.mono)) {
        // stesse caratteristiche: si accodano i dati audio così come sono (veloce, nessuna perdita di qualità)
        const blob = new Blob(files.map((f, k) => f.slice(infos[k].start, infos[k].end)), { type: 'audio/mpeg' });
        return { blob, ext: 'mp3', duration: null, how: 'MP3 uniti' };
      }
    }
    const r = await this.reencode(files, onProgress);
    return { blob: r.blob, ext: 'mp3', duration: r.duration, how: 'parti con caratteristiche diverse: unite e ricodificate in MP3' };
  },

  duration(blob) {
    return new Promise(res => {
      const a = new Audio(); const u = URL.createObjectURL(blob); let done = false;
      const fin = v => { if (done) return; done = true; URL.revokeObjectURL(u); res(isFinite(v) ? v : null); };
      a.preload = 'metadata'; a.onloadedmetadata = () => fin(a.duration); a.onerror = () => fin(null);
      setTimeout(() => fin(null), 8000); a.src = u;
    });
  },

  pick(meta) {
    let i = $('#fileAudio');
    if (!i) { i = h('input', { type: 'file', id: 'fileAudio', multiple: true, accept: 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac', hidden: true }); document.body.append(i); }
    i.value = ''; i.onchange = () => i.files.length && this.import(meta, [...i.files]); i.click();
  },

  async import(meta, files) {
    meta = await this.fresh(meta);
    const max = meta.chapterCount || 0;
    const groups = new Map(), bad = [], notes = [];
    for (const f of files) {
      if (!this.EXT_RE.test(f.name) && !(f.type || '').startsWith('audio/')) { bad.push([f.name, 'non è un file audio']); continue; }
      const r = this.match(f.name, max);
      if (r.error) { bad.push([f.name, r.error]); continue; }
      if (!groups.has(r.key)) groups.set(r.key, []);
      groups.get(r.key).push({ f, part: r.part });
    }
    // controlla le parti: un capitolo può arrivare in un file solo o in più parti numerate (01-1, 01-2…)
    const planned = new Map();
    for (const [key, list] of groups) {
      const label = key.startsWith('ch:') ? 'capitolo ' + key.slice(3) : 'riassunto ' + key.slice(4);
      if (list.length === 1) { planned.set(key, [list[0].f]); continue; }
      if (list.some(x => x.part == null)) { list.forEach(x => bad.push([x.f.name, `${label}: più file senza numero di parte (usa nomi come 01-1, 01-2…)`])); continue; }
      const byPart = new Map();
      for (const x of list) { if (byPart.has(x.part)) bad.push([byPart.get(x.part).name, `sostituito da «${x.f.name}» (stessa parte)`]); byPart.set(x.part, x.f); }
      const nums = [...byPart.keys()].sort((x, y) => x - y);
      const missing = []; for (let n = nums[0]; n <= nums[nums.length - 1]; n++) if (!byPart.has(n)) missing.push(n);
      if (missing.length) { nums.forEach(n => bad.push([byPart.get(n).name, `${label}: manca la parte ${missing.join(', ')}`])); continue; }
      planned.set(key, nums.map(n => byPart.get(n)));
    }
    if (!planned.size) { this.report(0, bad, notes); return; }
    meta.audio = meta.audio || {};
    const replacing = [...planned.keys()].filter(k => meta.audio[k]).length;
    if (replacing && !(await Dialog.confirm('Sostituire?', `${replacing} audio sono già presenti e verranno sostituiti.`, 'Sostituisci'))) return;

    let wake = null; try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) { }
    const oldPaths = []; let i = 0, ok = 0;
    for (const [key, parts] of planned) {
      i++;
      const f = parts[0], origName = parts.length > 1 ? parts.map(x => x.name).join(' + ') : f.name;
      const label = key.startsWith('ch:') ? 'capitolo ' + key.slice(3) : f.name;
      let blob = f, ext = this.extOf(f) || 'mp3', dur = null;
      try {
        if (parts.length > 1) {
          toast(`Unisco ${parts.length} parti del ${label}…  (${i}/${planned.size})`, 60000);
          const r = await this.mergeParts(parts, p => toast(`Unisco ${parts.length} parti del ${label}… ${p}%  (${i}/${planned.size})`, 60000));
          blob = r.blob; ext = r.ext; dur = r.duration;
          notes.push([origName, `${r.how}: ${fmtMB(parts.reduce((a, x) => a + x.size, 0))} → ${fmtMB(blob.size)}`]);
        } else if (ext === 'wav' || f.type === 'audio/wav' || f.type === 'audio/x-wav') {
          try {
            const res = await this.convert([f], p => toast(`Converto «${f.name}» in MP3… ${p}%  (${i}/${planned.size})`, 60000));
            blob = res.blob; ext = 'mp3'; dur = res.duration;
            notes.push([f.name, `convertito in MP3: ${fmtMB(f.size)} → ${fmtMB(blob.size)}`]);
          } catch (e) { notes.push([f.name, 'conversione non riuscita (' + e.message + '), tenuto in WAV']); }
        } else toast(`Salvo «${f.name}»… (${i}/${planned.size})`, 60000);
      } catch (e) { bad.push([origName, 'unione non riuscita: ' + e.message]); continue; }
      // copia dei dati in un Blob autonomo (non legato ai file scelti)
      const stored = new Blob([await blob.arrayBuffer()], { type: (ext === 'mp3' ? 'audio/mpeg' : (blob.type || MIME[ext])) || 'audio/mpeg' });
      if (dur == null) dur = await this.duration(stored);
      const old = meta.audio[key];
      const name = this.stdName(key, max, ext);
      if (old && old.path) oldPaths.push(old.path); // il nuovo avrà un percorso nuovo nel cloud
      this.forget(meta.id, key);
      await DB.put('files', stored, meta.id + ':audio:' + key);
      const localOnly = stored.size > this.MAX_CLOUD;
      if (localOnly) notes.push([origName, `troppo grande per la sincronizzazione (${(stored.size / 1048576).toFixed(0)} MB, max 50): resta solo su questo dispositivo`]);
      meta.audio[key] = { name, orig: origName, parts: parts.length, size: stored.size, duration: dur, addedAt: nowISO(), path: null, localOnly, anchors: [], pos: 0 };
      ok++;
    }
    if (wake) wake.release().catch(() => {});
    meta.updatedAt = nowISO(); await DB.put('meta', meta);
    if (Reader.meta && Reader.meta.id === meta.id) Reader.meta.audio = meta.audio;
    if (oldPaths.length) Cloud.removeFiles(oldPaths);
    $('#toast').hidden = true;
    this.report(ok, bad, notes);
    if (Sheet.isOpen()) Sheet.refresh();
    Library.render();
    if (Cloud.user) toast('Carico gli audio sul cloud…', 4000);
    Cloud.pushMeta(meta).then(r => { if (r && Sheet.isOpen()) Sheet.refresh(); });
  },
  report(ok, bad, notes) {
    const li = ([n, why]) => h('li', null, h('b', null, n), ' — ', why);
    const body = h('div', null, h('p', null, `Caricati: ${ok}` + (bad.length ? ` · Non caricati: ${bad.length}` : '')));
    if (notes.length) body.append(h('ul', { style: { paddingLeft: '18px', fontSize: '14px' } }, ...notes.map(li)));
    if (bad.length) body.append(h('p', { style: { margin: '8px 0 4px', fontWeight: 600 } }, 'Non caricati'), h('ul', { style: { paddingLeft: '18px', maxHeight: '35vh', overflow: 'auto', fontSize: '14px' } }, ...bad.map(li)));
    Dialog.open({ title: 'Audio', body, buttons: [{ label: 'Ok', value: true, cls: 'primary' }] });
  },

  async remove(meta, keys) {
    meta = await this.fresh(meta);
    const paths = [];
    for (const k of keys) {
      const a = meta.audio && meta.audio[k]; if (!a) continue;
      if (a.path) paths.push(a.path);
      if (Player.key === k && Reader.meta && Reader.meta.id === meta.id) await Player.stop();
      await DB.del('files', meta.id + ':audio:' + k); this.forget(meta.id, k); delete meta.audio[k];
    }
    meta.updatedAt = nowISO(); await DB.put('meta', meta);
    if (Reader.meta && Reader.meta.id === meta.id) Reader.meta.audio = meta.audio;
    if (paths.length) Cloud.removeFiles(paths);
    Cloud.pushMeta(meta); Library.render();
    if (Sheet.isOpen()) Sheet.refresh();
  },

  /* ---- testi da dare al sintetizzatore vocale ---- */
  plain(t) { return String(t || '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1').trim(); },
  async exportChapters(meta) {
    meta = await this.fresh(meta);
    toast('Estraggo il testo dei capitoli…', 20000);
    try {
      const { book, chapters } = await AITools.chaptersOf(meta);
      const max = chapters.length, zip = new JSZip(); let n = 0;
      const mapped = chapters.filter(c => c.spine >= 0);
      const starts = [...new Set([...mapped.map(c => c.spine), ...flattenToc(book.navigation.toc).map(t => spineIndexOf(book, t.href))].filter(i => i >= 0))].sort((a, b) => a - b);
      for (const c of mapped) {
        const next = starts.find(i => i > c.spine), end = next != null ? next - 1 : book.spine.spineItems.length - 1;
        let text = '';
        for (let s = c.spine; s <= end; s++) { const it = book.spine.get(s); try { await it.load(book.load.bind(book)); text += sectionText(it.document) + '\n\n'; it.unload(); } catch (e) { } }
        zip.file(this.stdName('ch:' + c.n, max, 'txt'), text.trim()); n++;
      }
      destroyLater(book);
      zip.file('LEGGIMI.txt', `Testo dei capitoli di «${meta.title}», da dare al sintetizzatore vocale.\n\nC01.txt = capitolo 1, C02.txt = capitolo 2, …\nSalva ogni audio con lo stesso nome cambiando solo l'estensione (C01.txt → C01.mp3 o C01.wav) e caricali in app: ⋯ del libro › Audio › Carica audio. I WAV vengono convertiti in MP3 automaticamente.\n`);
      await saveBlob(slug(meta.title) + '-testo-capitoli.zip', await zip.generateAsync({ type: 'blob' }));
      toast(`${n} capitoli esportati`);
    } catch (e) { toast('Esportazione non riuscita: ' + e.message, 5000); }
  },
  async exportSummaries(meta) {
    meta = await this.fresh(meta);
    const comp = await this.comp(meta);
    if (!comp || !comp.data.summaries.size) { toast('Nessun riassunto: prima carica il pacchetto'); return; }
    const max = meta.chapterCount || Math.max(0, ...comp.data.summaries.keys());
    const zip = new JSZip(); let n = 0;
    for (const s of [...comp.data.summaries.values()].sort((a, b) => a.chapter - b.chapter)) { zip.file(this.stdName('sum:' + s.chapter, max, 'txt'), this.plain(s.text)); n++; }
    zip.file('LEGGIMI.txt', `Riassunti di «${meta.title}». R01.txt = riassunto del capitolo 1, …\nSalva ogni audio con lo stesso nome (R01.mp3) e caricalo in app: ⋯ del libro › Audio.\nATTENZIONE: contengono spoiler su tutto il libro.\n`);
    await saveBlob(slug(meta.title) + '-testo-riassunti.zip', await zip.generateAsync({ type: 'blob' }));
    toast(`${n} riassunti esportati`);
  },

  async panel(meta) {
    const render = async body => {
      const m = await this.fresh(meta);
      const comp = await this.comp(m);
      const entries = Object.entries(m.audio || {});
      body.append(
        h('p', { class: 'note' }, 'Carica gli audio uno alla volta o tutti insieme: l\'app li riconosce dal nome del file e li rinomina da sola. Maiuscole, spazi, trattini ed estensione non contano.'),
        h('ul', { class: 'note', style: { paddingLeft: '18px', marginTop: '-4px' } },
          h('li', null, h('b', null, 'Capitoli: '), 'un nome con il numero del capitolo → 01, C01, cap 1, Capitolo 01, Lo Hobbit 01'),
          h('li', null, h('b', null, 'Capitolo in più parti: '), 'numero del capitolo + numero della parte → 01-1, 01-2, 01-3 (oppure C01_1, Capitolo 1 parte 2). Caricale insieme: l\'app le unisce in un solo audio.'),
          h('li', null, h('b', null, 'Riassunti: '), 'R + numero del capitolo → R01, R1, riassunto 01'),
          h('li', null, 'I file WAV vengono convertiti in MP3 (molto più leggeri): circa un minuto ogni mezz\'ora di audio. Tieni l\'app aperta durante la conversione.')),
        h('div', { class: 'row', style: { justifyContent: 'flex-start', margin: '6px 0 4px' } },
          h('button', { class: 'btn primary', onclick: () => this.pick(m) }, 'Carica audio')),
        h('div', { class: 'section-title' }, 'Testi per il sintetizzatore vocale'),
        h('div', { class: 'row', style: { justifyContent: 'flex-start' } },
          h('button', { class: 'btn ghost small', onclick: () => this.exportChapters(m) }, 'Testo dei capitoli'),
          h('button', { class: 'btn ghost small', onclick: () => this.exportSummaries(m) }, 'Testo dei riassunti')),
        h('p', { class: 'note' }, 'Ogni file ha già il nome giusto (C01, R01…): salva l\'audio con lo stesso nome e caricalo.'));
      const nCh = m.chapterCount || 0;
      const chDone = entries.filter(([k]) => k.startsWith('ch:')).length;
      const sums = comp ? comp.data.summaries.size : 0, sDone = entries.filter(([k]) => k.startsWith('sum:')).length;
      const mb = entries.reduce((a, [, x]) => a + (x.size || 0), 0) / 1048576;
      body.append(h('p', { class: 'note' }, `Capitoli con audio: ${chDone}${nCh ? '/' + nCh : ''}` + (sums ? ` · Riassunti con audio: ${sDone}/${sums}` : '') + (entries.length ? ` · Totale ${mb.toFixed(0)} MB` : '')));
      body.append(h('div', { class: 'section-title' }, `Audio caricati (${entries.length})`));
      const ul = h('ul', { class: 'list' });
      const order = k => { const [t, a] = k.split(':'); return [t === 'ch' ? 0 : t === 'sum' ? 1 : 2, +a || 0]; };
      entries.sort(([a], [b]) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1]; });
      if (!entries.length) ul.append(h('li', null, h('div', { class: 'li muted' }, 'Nessun audio caricato.')));
      for (const [key, a] of entries) {
        const play = h('button', { class: 'icon-btn', 'aria-label': 'Ascolta' }, icon('player-play'));
        const info = [a.name, a.parts > 1 ? `da ${a.parts} parti` : null, a.duration ? fmtTime(a.duration) : null, (a.size / 1048576).toFixed(1) + ' MB', a.localOnly ? 'solo su questo dispositivo' : (a.path ? 'nel cloud' : null), a.anchors && a.anchors.length ? a.anchors.length + ' allineamenti' : null].filter(Boolean).join(' · ');
        const li = h('li', null, h('div', { class: 'li' }, play,
          h('span', { class: 'grow' }, h('div', { class: 'ttl' }, key.startsWith('ch:') ? 'Capitolo ' + key.slice(3) : this.label(key)), h('div', { class: 'sub' }, info + (a.orig && a.orig !== a.name && !(a.parts > 1) ? ' · da «' + a.orig + '»' : ''))),
          h('button', { class: 'icon-btn', 'aria-label': 'Elimina', onclick: async () => { if (await Dialog.confirm('Eliminare l\'audio?', (key.startsWith('ch:') ? 'Capitolo ' + key.slice(3) : this.label(key)) + ' — verrà eliminato da tutti i dispositivi.', 'Elimina', 'danger')) this.remove(m, [key]); } }, icon('trash'))));
        play.onclick = async () => {
          try { const u = await this.url(m, key); const au = h('audio', { controls: true, src: u, style: { width: '100%', marginBottom: '10px' } }); li.append(au); play.remove(); au.play().catch(() => {}); }
          catch (e) { toast(e.message, 4000); }
        };
        ul.append(li);
      }
      body.append(ul);
      if (entries.length) body.append(h('div', { class: 'row', style: { marginTop: '16px' } },
        h('button', { class: 'btn ghost', onclick: async () => { if (await Dialog.confirm('Eliminare tutti gli audio?', `Verranno eliminati ${entries.length} audio di questo libro da tutti i dispositivi.`, 'Elimina tutti', 'danger')) this.remove(m, entries.map(([k]) => k)); } }, 'Elimina tutti gli audio')));
    };
    // costruisce il contenuto a parte e lo inserisce alla fine (evita doppioni se il pannello si aggiorna)
    const wrap = body => { const tok = {}; body._tok = tok; const box = h('div'); render(box).then(() => { if (body._tok === tok) body.replaceChildren(box); }); };
    if (Sheet.isOpen()) Sheet.push('Audio', wrap); else Sheet.open('Audio', wrap);
  },
};

function fmtMB(b) { const m = b / 1048576; return (m < 10 ? m.toFixed(1) : m.toFixed(0)).replace('.', ',') + ' MB'; }

function fmtTime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const hh = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
  return (hh ? hh + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0');
}

/* ============================================================ TEXTMAP */
/* Posizione nel capitolo misurata in caratteri: indipendente da dimensione del
   carattere, margini e orientamento dello schermo. */
const TextMap = {
  docs: new Map(), chars: new Map(),
  reset() { this.docs.clear(); this.chars.clear(); },
  live(idx) { return Reader.rendition ? Reader.rendition.getContents().find(c => c.sectionIndex === idx) : null; },
  async doc(idx) {
    const c = this.live(idx); if (c) return c.document;
    if (this.docs.has(idx)) return this.docs.get(idx);
    const sec = Reader.book.spine.get(idx);
    await sec.load(Reader.book.load.bind(Reader.book));
    const d = sec.document; this.docs.set(idx, d); return d;
  },
  async len(idx) {
    if (!this.chars.has(idx)) { const d = await this.doc(idx); this.chars.set(idx, d && d.body ? d.body.textContent.length : 0); }
    return this.chars.get(idx);
  },
  async chapterLen(ch) { let t = 0; for (let i = ch.spine; i <= ch.last; i++) t += await this.len(i); return t; },
  /** caratteri dall'inizio del capitolo fino alla posizione cfi */
  async offset(ch, cfi) {
    const c = new ePub.CFI(cfi), idx = c.spinePos;
    if (idx < ch.spine || idx > ch.last) return null;
    let before = 0; for (let i = ch.spine; i < idx; i++) before += await this.len(i);
    const d = await this.doc(idx); if (!d || !d.body) return before;
    let range; try { range = c.toRange(d); } catch (e) { range = null; }
    if (!range) return before;
    try { const r = d.createRange(); r.setStart(d.body, 0); r.setEnd(range.startContainer, range.startOffset); return before + r.toString().length; }
    catch (e) { return before; }
  },
  /** cfi della posizione a "char" caratteri dall'inizio del capitolo */
  async cfiAt(ch, char) {
    for (let i = ch.spine; i <= ch.last; i++) {
      const n = await this.len(i);
      if (char > n && i < ch.last) { char -= n; continue; }
      const d = await this.doc(i); if (!d || !d.body) continue;
      const w = d.createTreeWalker(d.body, 4); let node, acc = 0, last = null;
      while ((node = w.nextNode())) {
        last = node;
        if (acc + node.nodeValue.length >= char) break;
        acc += node.nodeValue.length;
      }
      node = node || last; if (!node) return Reader.book.spine.get(i).href;
      const r = d.createRange(); const off = Math.max(0, Math.min(node.nodeValue.length, char - acc));
      r.setStart(node, off); r.setEnd(node, off);
      const live = this.live(i);
      return live ? live.cfiFromRange(r) : new ePub.CFI(r, Reader.book.spine.get(i).cfiBase).toString();
    }
    return null;
  },
};

/* ============================================================= PLAYER */
const RATES = [0.8, 1, 1.15, 1.3, 1.5, 1.75, 2];
const setFabIcon = (el, k) => { if (el.dataset.icon !== k) { el.innerHTML = iconSvg({ audio: 'headphones', play: 'player-play', pause: 'player-pause' }[k]); el.dataset.icon = k; } };

const Player = {
  el: null, key: null, ch: 0, total: 0, started: false, follow: false, busy: false, navigating: false,
  page: null, timer: null, saveTimer: null, wake: null, loading: false,

  init() {
    const el = this.el = document.createElement('audio');
    el.preload = 'auto'; el.setAttribute('playsinline', ''); el.setAttribute('webkit-playsinline', '');
    el.style.display = 'none'; document.body.append(el);
    el.addEventListener('timeupdate', () => this.ui());
    el.addEventListener('play', () => this.onPlayState());
    el.addEventListener('pause', () => { this.onPlayState(); this.savePos(); });
    el.addEventListener('ended', () => this.onEnded());
    el.addEventListener('ratechange', () => this.ui());
    const seek = $('#plSeek');
    RangeTip.attach(seek, v => el.duration ? fmtTime(v / 1000 * el.duration) + ' / ' + fmtTime(el.duration) : '');
    seek.addEventListener('input', () => { if (el.duration) $('#plCur').textContent = fmtTime(seek.value / 1000 * el.duration); this.seeking = true; });
    seek.addEventListener('change', () => { if (el.duration) el.currentTime = seek.value / 1000 * el.duration; this.seeking = false; this.started = true; });
    $('#plPlay').onclick = () => this.playPause();
    $('#plBack').onclick = () => { el.currentTime = Math.max(0, el.currentTime - 15); this.started = true; };
    $('#plFwd').onclick = () => { el.currentTime = Math.min(el.duration || 0, el.currentTime + 15); this.started = true; };
    $('#plRate').onclick = () => { const i = RATES.indexOf(prefs.audioRate || 1); prefs.audioRate = RATES[(i + 1) % RATES.length]; el.playbackRate = prefs.audioRate; savePrefs(); this.ui(); };
    $('#plHere').onclick = () => this.fromPage(true);
    $('#plFollow').onclick = () => this.setFollow(!this.follow);
    $('#plAlign').onclick = () => this.alignInfo();
    $('#plClose').onclick = () => this.stop();
    $('#plFab').onclick = e => { e.stopPropagation(); this.fabTap(); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { this.ui(); if (!this.el.paused && this.follow) { this.lockScreen(true); this.tick(); } } else this.savePos(); });
    this.mediaSession();
  },

  entry() { return Reader.meta && Reader.meta.audio ? Reader.meta.audio[this.key] : null; },
  has(n) { return !!(Reader.meta && Reader.meta.audio && Reader.meta.audio['ch:' + n]); },

  /** Bottone circolare: apre il lettore oppure, con i menu nascosti, li fa ricomparire insieme al lettore. */
  async fabTap() {
    if (this.key) { if (!$('#reader').classList.contains('chrome')) await this.playPause(); return; } // menu nascosti: play/pausa
    const c = Reader.curChapter;
    if (this.has(c)) await this.load(c);
  },
  /** Il lettore non tocca mai l'impaginazione: è sovrapposto al testo.
      Menu visibili  → lettore completo se attivo, altrimenti bottone (solo se il capitolo ha l'audio).
      Menu nascosti  → solo il bottone, e solo se il lettore è attivo. */
  refresh() {
    const p = $('#player'), fab = $('#plFab'); if (!p || !fab) return;
    const chrome = $('#reader').classList.contains('chrome');
    const bb = $('#bottomBar').offsetHeight || 0;
    if (chrome && this.key) { p.hidden = false; p.style.bottom = (bb + 8) + 'px'; fab.hidden = true; }
    else {
      p.hidden = true;
      fab.hidden = !(this.key || (chrome && Reader.meta && this.has(Reader.curChapter)));
      fab.style.bottom = chrome ? (bb + 12) + 'px' : '';
    }
    this.fabUi();
  },
  fabUi() {
    const fab = $('#plFab'); if (!fab) return;
    const icon = fab.querySelector('span');
    fab.classList.toggle('active', !!this.key);
    if (!this.key) { setFabIcon(icon, 'audio'); fab.style.setProperty('--p', '0deg'); fab.setAttribute('aria-label', 'Apri il lettore audio'); return; }
    setFabIcon(icon, this.el.paused ? 'play' : 'pause');
    const d = this.el.duration || 0;
    fab.style.setProperty('--p', d ? (this.el.currentTime / d * 360).toFixed(1) + 'deg' : '0deg');
    fab.setAttribute('aria-label', this.el.paused ? 'Riprendi l\'audio' : 'Metti in pausa l\'audio');
  },

  async load(n, { keepPlaying = false } = {}) {
    if (this.loading) return; this.loading = true;
    try {
      const key = 'ch:' + n, m = Reader.meta;
      const url = await AudioLib.url(m, key);
      this.savePos();
      this.key = key; this.ch = n; this.started = false; this.page = null;
      this.el.src = url; this.el.playbackRate = prefs.audioRate || 1;
      await new Promise(res => { const f = () => { this.el.removeEventListener('loadedmetadata', f); res(); }; this.el.addEventListener('loadedmetadata', f); setTimeout(res, 8000); });
      const e = this.entry();
      if (e && this.el.duration && Math.abs((e.duration || 0) - this.el.duration) > 1) { e.duration = this.el.duration; DB.put('meta', m); }
      const ch = Reader.chapter(n);
      this.total = ch ? await TextMap.chapterLen(ch) : 0;
      this.mediaMeta();
      this.refresh(); this.ui();
      if (Reader.loc) this.onRelocated(Reader.loc);
      if (keepPlaying) { this.started = true; await this.el.play().catch(() => {}); }
    } catch (e) { toast(e.message, 4000); }
    this.loading = false;
  },

  async stop() {
    this.savePos();
    this.el.pause(); this.el.removeAttribute('src'); this.el.load();
    this.key = null; this.ch = 0; this.follow = false; this.page = null;
    $('#plFollow').classList.remove('on');
    this.refresh();
    this.lockScreen(false); clearInterval(this.timer); this.timer = null;
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  },

  async playPause() {
    if (!this.key) return;
    if (this.el.paused) {
      if (!this.started) {
        const e = this.entry();
        if (Reader.curChapter === this.ch) await this.fromPage(false);
        else if (e && e.pos) this.el.currentTime = e.pos;
        this.started = true;
      }
      await this.el.play().catch(err => toast('Riproduzione non avviata: ' + err.message));
    } else this.el.pause();
  },

  /* ----- stima testo ↔ tempo (lineare a tratti, corretta dai punti di allineamento) ----- */
  points() {
    const dur = this.el.duration || (this.entry() && this.entry().duration) || 0, T = this.total;
    const pts = [[0, 0]];
    for (const p of ((this.entry() && this.entry().anchors) || []).slice().sort((a, b) => a[0] - b[0])) {
      const last = pts[pts.length - 1];
      if (p[0] > last[0] && p[1] > last[1] && p[0] < T && p[1] < dur) pts.push(p);
    }
    pts.push([Math.max(T, pts[pts.length - 1][0] + 1), Math.max(dur, pts[pts.length - 1][1] + 1)]);
    return pts;
  },
  interp(x, i, j) {
    const pts = this.points();
    for (let k = 1; k < pts.length; k++) {
      if (x <= pts[k][i] || k === pts.length - 1) {
        const a = pts[k - 1], b = pts[k], f = (x - a[i]) / ((b[i] - a[i]) || 1);
        return a[j] + Math.max(0, Math.min(1, f)) * (b[j] - a[j]);
      }
    }
    return 0;
  },
  timeAt(char) { return this.interp(char, 0, 1); },
  charAt(t) { return this.interp(t, 1, 0); },

  async fromPage(play) {
    const c = Reader.curChapter;
    if (!c || !Reader.loc) return;
    if (c !== this.ch) { if (!this.has(c)) { toast(`Nessun audio per il capitolo ${c}`); return; } await this.load(c); }
    const off = await TextMap.offset(Reader.chapter(c), Reader.loc.start.cfi);
    if (off == null) return;
    this.el.currentTime = Math.max(0, this.timeAt(off) - 3); this.started = true;
    if (play) await this.el.play().catch(() => {});
  },
  async playFromCfi(cfi) {
    const n = Reader.chapterAt(new ePub.CFI(cfi).spinePos);
    if (!this.has(n)) { toast(`Nessun audio per il capitolo ${n}`); return; }
    if (n !== this.ch) await this.load(n);
    const off = await TextMap.offset(Reader.chapter(n), cfi); if (off == null) return;
    this.el.currentTime = Math.max(0, this.timeAt(off) - 1.5); this.started = true;
    await this.el.play().catch(() => {});
  },
  async anchorAt(cfi) {
    const n = Reader.chapterAt(new ePub.CFI(cfi).spinePos);
    if (!this.key || n !== this.ch) { toast('Avvia l\'audio di questo capitolo, poi segna la parola che senti'); return; }
    const off = await TextMap.offset(Reader.chapter(n), cfi); if (off == null) return;
    const e = this.entry(), t = Math.max(0, this.el.currentTime - 0.6); // tempo di reazione
    // il nuovo punto vince: si scartano quelli troppo vicini o incoerenti (testo e tempo devono crescere insieme)
    e.anchors = (e.anchors || []).filter(p => Math.abs(p[0] - off) > 150 && ((p[0] < off && p[1] < t) || (p[0] > off && p[1] > t)));
    e.anchors.push([off, Math.round(t * 10) / 10]);
    e.anchors.sort((a, b) => a[0] - b[0]);
    Reader.meta.updatedAt = nowISO(); DB.put('meta', Reader.meta); Reader.saveCloud();
    this.page = null; if (Reader.loc) this.onRelocated(Reader.loc);
    toast(`Audio allineato (${e.anchors.length} punt${e.anchors.length === 1 ? 'o' : 'i'} in questo capitolo)`);
  },

  /** Finestra «Allineare audio e testo»: spiegazione, punti inseriti in questo capitolo, azzeramento. */
  async alignInfo() {
    const e = this.entry(), n = (e && e.anchors || []).length;
    const body = h('div', null,
      h('p', null, 'La posizione dell\'audio è stimata in base alla lunghezza del testo, quindi può essere un po\' avanti o indietro.'),
      h('p', null, 'Se succede: mentre ascolti, tieni premuta la parola che senti in quel momento e scegli ', h('b', null, icon('headphones'), ' L\'audio è qui'), '. L\'app userà quel punto per correggere la stima in tutto il capitolo. Puoi farlo più volte: ogni punto viene salvato e sincronizzato.'),
      h('p', { class: 'align-count' }, e ? (n ? `In questo capitolo hai inserito ${n} punt${n === 1 ? 'o' : 'i'} di allineamento.` : 'In questo capitolo non hai ancora inserito punti di allineamento.') : ''));
    const buttons = [{ label: 'Ho capito', value: false, cls: 'primary' }];
    if (n) buttons.unshift({ label: n === 1 ? 'Elimina il punto' : `Elimina i ${n} punti`, value: true, cls: 'danger' });
    if (!(await Dialog.open({ title: 'Allineare audio e testo', body, buttons }))) return;
    if (!(await Dialog.confirm('Eliminare i punti di allineamento?', `Verranno eliminati i punti inseriti a mano nel capitolo ${this.ch}. L\'audio tornerà alla posizione stimata.`, 'Elimina', 'danger'))) return;
    e.anchors = [];
    Reader.meta.updatedAt = nowISO(); DB.put('meta', Reader.meta); Reader.saveCloud();
    this.page = null; if (Reader.loc) this.onRelocated(Reader.loc);
    toast('Punti di allineamento eliminati');
  },

  /* ----- segui la lettura: gira le pagine seguendo l'audio ----- */
  setFollow(on, silent) {
    this.follow = on;
    $('#plFollow').classList.toggle('on', on);
    this.lockScreen(on && !this.el.paused);
    if (on) { this.tick(); if (!silent) toast('Le pagine seguono l\'audio. Girando pagina a mano si disattiva.'); }
  },
  userNav() { if (this.follow && !this.navigating) { this.setFollow(false, true); toast('«Segui» disattivato: hai cambiato pagina'); } },
  async onRelocated(loc) {
    this.refresh(); // il bottone dipende dall'audio del capitolo corrente
    if (!this.key || !Reader.chapter(this.ch)) { this.page = null; return; }
    const ch = Reader.chapter(this.ch);
    const s = await TextMap.offset(ch, loc.start.cfi), e = await TextMap.offset(ch, loc.end.cfi);
    this.page = s == null || e == null ? null : { s, e: Math.max(e, s + 1) };
  },
  async tick() {
    if (!this.follow || this.el.paused || this.busy || !this.key || document.visibilityState !== 'visible') return;
    const ch = Reader.chapter(this.ch); if (!ch) return;
    const target = this.charAt(this.el.currentTime);
    this.busy = true; this.navigating = true;
    try {
      if (Reader.curChapter !== this.ch || !this.page) {
        const cfi = await TextMap.cfiAt(ch, target); if (cfi) await Reader.rendition.display(cfi);
      } else if (target > this.page.e) {
        const pageLen = this.page.e - this.page.s;
        if (target - this.page.e < pageLen * 1.2) await Reader.rendition.next();
        else { const cfi = await TextMap.cfiAt(ch, target); if (cfi) await Reader.rendition.display(cfi); }
      } else if (target < this.page.s - 30) {
        const cfi = await TextMap.cfiAt(ch, target); if (cfi) await Reader.rendition.display(cfi);
      }
    } catch (e) { console.warn('segui', e); }
    this.navigating = false;
    await sleep(250); this.busy = false;
  },

  onPlayState() {
    const playing = !this.el.paused;
    setFabIcon($('#plPlay'), playing ? 'pause' : 'play');
    $('#plPlay').setAttribute('aria-label', playing ? 'Pausa' : 'Riproduci');
    this.fabUi();
    clearInterval(this.timer); this.timer = null;
    clearInterval(this.saveTimer); this.saveTimer = null;
    if (playing) { this.timer = setInterval(() => this.tick(), 700); this.saveTimer = setInterval(() => this.savePos(), 10000); }
    this.lockScreen(playing && this.follow);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  },
  async onEnded() {
    const e = this.entry(); if (e) e.pos = 0;
    const next = this.ch + 1;
    if (this.has(next)) {
      const follow = this.follow;
      await this.load(next, { keepPlaying: true });
      if (follow) { this.setFollow(true, true); const ch = Reader.chapter(next); if (ch && ch.spine >= 0) { this.busy = this.navigating = true; await Reader.rendition.display(Reader.book.spine.get(ch.spine).href); this.busy = this.navigating = false; } }
    } else { this.setFollow(false, true); toast('Fine dell\'audio'); }
  },
  savePos() {
    const e = this.entry(); if (!e || !this.el.duration) return;
    const t = this.el.ended ? 0 : Math.round(this.el.currentTime);
    if (Math.abs((e.pos || 0) - t) < 2) return;
    e.pos = t; Reader.meta.updatedAt = nowISO(); DB.put('meta', Reader.meta); Reader.saveCloud();
  },

  ui() {
    if (!this.key) return;
    const el = this.el, d = el.duration || 0;
    this.fabUi();
    const ch = Reader.chapter(this.ch);
    $('#plTitle').textContent = `Cap. ${this.ch}` + (ch ? ' · ' + ch.title : '');
    if (!this.seeking) { $('#plCur').textContent = fmtTime(el.currentTime); $('#plSeek').value = d ? Math.round(el.currentTime / d * 1000) : 0; }
    $('#plDur').textContent = fmtTime(d);
    $('#plRate').textContent = String(el.playbackRate).replace('.', ',') + '×';
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && d && isFinite(d)) {
      try { navigator.mediaSession.setPositionState({ duration: d, playbackRate: el.playbackRate, position: Math.min(el.currentTime, d) }); } catch (e) { }
    }
  },

  /* ----- schermata di blocco / centro di controllo ----- */
  mediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession, el = this.el;
    const set = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { } };
    set('play', () => { this.started = true; el.play(); });
    set('pause', () => el.pause());
    set('seekbackward', d => { el.currentTime = Math.max(0, el.currentTime - ((d && d.seekOffset) || 15)); });
    set('seekforward', d => { el.currentTime = Math.min(el.duration || 0, el.currentTime + ((d && d.seekOffset) || 15)); });
    set('seekto', d => { if (d && d.seekTime != null) el.currentTime = d.seekTime; });
    set('previoustrack', () => { if (this.has(this.ch - 1)) this.load(this.ch - 1, { keepPlaying: true }); else el.currentTime = 0; });
    set('nexttrack', () => { if (this.has(this.ch + 1)) this.load(this.ch + 1, { keepPlaying: true }); });
  },
  mediaMeta() {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    const m = Reader.meta, ch = Reader.chapter(this.ch);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `Capitolo ${this.ch}` + (ch ? ' – ' + ch.title : ''), artist: m.author || '', album: m.title || '',
        artwork: m.cover ? [{ src: m.cover, sizes: '300x450', type: 'image/jpeg' }] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
      });
    } catch (e) { }
  },
  /* tiene lo schermo acceso mentre le pagine seguono l'audio */
  async lockScreen(on) {
    try {
      if (on && !this.wake && navigator.wakeLock && document.visibilityState === 'visible') {
        this.wake = await navigator.wakeLock.request('screen');
        this.wake.addEventListener('release', () => { this.wake = null; });
      } else if (!on && this.wake) { await this.wake.release(); this.wake = null; }
    } catch (e) { this.wake = null; }
  },
};

Player.init();
