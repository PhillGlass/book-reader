/* =====================================================================
   Book Reader — lettore EPUB con riassunti e schede "senza spoiler"
   Librerie (cartella vendor/): epub.js, JSZip, supabase-js
   ===================================================================== */
'use strict';

/* ---------------------------------------------------------------- utils */
const $ = s => document.querySelector(s);
const nowISO = () => new Date().toISOString();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  }));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const debounce = (fn, ms) => { let t; const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; d.flush = (...a) => { clearTimeout(t); fn(...a); }; return d; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ----------------------------------------------------------- IndexedDB */
const DB = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('bookreader', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('meta', { keyPath: 'id' });
      d.createObjectStore('files');
      d.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  async function run(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  return {
    get: (s, k) => run(s, 'readonly', st => st.get(k)),
    put: (s, v, k) => run(s, 'readwrite', st => (k === undefined ? st.put(v) : st.put(v, k))),
    del: (s, k) => run(s, 'readwrite', st => st.delete(k)),
    all: s => run(s, 'readonly', st => st.getAll()),
    /** elimina tutte le chiavi che iniziano con prefix (es. tutti i file di un libro) */
    keys: s => run(s, 'readonly', st => st.getAllKeys()),
    delPrefix: (s, prefix) => run(s, 'readwrite', st => st.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
  };
})();

/* --------------------------------------------------------- preferenze */
const THEMES = {
  light: { bg: '#fbfaf7', fg: '#1d1b18', link: '#b4562f', hl: 'rgba(180,86,47,.16)', label: 'Chiaro' },
  sepia: { bg: '#f4ecd8', fg: '#3b2f22', link: '#a24d27', hl: 'rgba(162,77,39,.16)', label: 'Seppia' },
  dark: { bg: '#1c1c1e', fg: '#dcd7cf', link: '#e08a5f', hl: 'rgba(224,138,95,.22)', label: 'Scuro' },
  black: { bg: '#000000', fg: '#c4c0b9', link: '#e08a5f', hl: 'rgba(224,138,95,.22)', label: 'Nero' },
};
const FONTS = {
  publisher: { label: 'Editore', css: null },
  serif: { label: 'Serif', css: '"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif' },
  sans: { label: 'Sans', css: '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif' },
  readable: { label: 'Leggibile', css: 'Verdana,"Trebuchet MS",Tahoma,sans-serif' },
};
const MARGINS = { s: 12, m: 22, l: 38 };
const DEFAULT_PREFS = { theme: 'light', fontSize: 105, lineHeight: 1.55, font: 'publisher', margin: 'm', flow: 'paginated', highlightTerms: true, justify: true, ttsRate: 1, audioRate: 1, pageAnim: true, spread: true, footCh: 'ch', footPg: 'chPage', footPct: 'pct', updatedAt: '1970-01-01T00:00:00Z' };
let prefs = { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem('br_prefs') || '{}') };

/** Tema effettivo: "auto" segue l'impostazione chiaro/scuro del sistema. */
const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function themeKey() {
  if (prefs.theme === 'auto') return darkQuery && darkQuery.matches ? 'dark' : 'light';
  return THEMES[prefs.theme] ? prefs.theme : 'light';
}
if (darkQuery) {
  const onScheme = () => { if (prefs.theme !== 'auto') return; applyChromeTheme(); if (typeof Reader !== 'undefined' && Reader.rendition) Reader.refreshTerms(); };
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', onScheme); else if (darkQuery.addListener) darkQuery.addListener(onScheme);
}

function savePrefs(pushCloud = true) {
  prefs.updatedAt = nowISO();
  localStorage.setItem('br_prefs', JSON.stringify(prefs));
  applyChromeTheme();
  if (pushCloud) Cloud.pushPrefs();
}
function applyChromeTheme() {
  document.body.className = document.body.className.replace(/\btheme-\w+/g, '').replace(/\bflow-\w+/g, '').trim();
  const auto = prefs.theme === 'auto';
  document.body.classList.add('theme-' + (auto ? 'auto' : themeKey()), 'flow-' + prefs.flow);
  // anche sulla radice della pagina: su iPhone è lo sfondo che si vede ai bordi (rimbalzo, zona della barra Home)
  document.documentElement.className = document.documentElement.className.replace(/\btheme-\w+/g, '').trim();
  document.documentElement.classList.add('theme-' + (auto ? 'auto' : themeKey()));
  document.documentElement.style.setProperty('--margin', MARGINS[prefs.margin] + 'px');
  // barra di stato: con "Sistema" decide il telefono (due colori, uno per modalità)
  const light = $('#tcLight'), dark = $('#tcDark');
  if (light && dark) {
    if (auto) { light.content = THEMES.light.bg; light.setAttribute('media', '(prefers-color-scheme: light)'); dark.content = THEMES.dark.bg; dark.setAttribute('media', '(prefers-color-scheme: dark)'); }
    else { light.content = THEMES[themeKey()].bg; light.removeAttribute('media'); dark.content = THEMES[themeKey()].bg; dark.setAttribute('media', 'not all'); }
  }
}

/* ============================================================ SEGNI (sync)
   Segnalibri ed evidenziazioni si uniscono per id tra i dispositivi.
   Un elemento eliminato resta come «lapide» { id, deleted: true, at } così la cancellazione arriva anche agli altri. */
const Marks = {
  live: list => (list || []).filter(x => x && !x.deleted),
  stamp: x => x.at || x.createdAt || '',
  merge(a, b) {
    const map = new Map();
    for (const x of [...(a || []), ...(b || [])]) {
      if (!x || !x.id) continue;
      const cur = map.get(x.id);
      if (!cur || Marks.stamp(x) > Marks.stamp(cur) || (x.deleted && !cur.deleted && Marks.stamp(x) >= Marks.stamp(cur))) map.set(x.id, x);
    }
    const old = new Date(Date.now() - 90 * 864e5).toISOString(); // le lapidi più vecchie di 90 giorni si possono dimenticare
    return [...map.values()].filter(x => !x.deleted || Marks.stamp(x) > old);
  },
  remove(list, id) { return (list || []).map(x => x.id === id ? { id, deleted: true, at: nowISO() } : x); },
  same(a, b) { const k = l => JSON.stringify((l || []).map(x => [x.id, Marks.stamp(x), !!x.deleted]).sort()); return k(a) === k(b); },
};

/* ============================================================ CLOUD */
const Cloud = {
  sb: null, user: null, syncing: false,
  /** si risolve quando si sa se c'è una sessione (o dopo 3 s): serve per riaprire il libro con la posizione aggiornata */
  ready: null, _readyResolve: null,

  configured() { return !!this.sb; },
  init() {
    this.ready = new Promise(r => { this._readyResolve = r; setTimeout(r, 3000); });
    const cfg = window.BR_CONFIG || {};
    const url = localStorage.getItem('br_sb_url') || cfg.SUPABASE_URL;
    const key = localStorage.getItem('br_sb_key') || cfg.SUPABASE_ANON_KEY;
    if (!url || !key || !window.supabase) { this.badge(); this._readyResolve(); return; }
    try {
      this.sb = window.supabase.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    } catch (e) { console.warn(e); this.badge(); this._readyResolve(); return; }
    this.sb.auth.onAuthStateChange((ev, session) => {
      const had = !!this.user;
      this.user = session ? session.user : null;
      this.badge(); this._readyResolve();
      if (this.user && !had) setTimeout(() => { this.syncAll(); if (Reader.meta) Reader.syncRemote(); }, 50);
    });
  },
  badge(state) {
    const b = $('#syncBadge'); if (!b) return;
    if (!this.sb) b.textContent = 'solo locale';
    else if (!this.user) b.textContent = 'non connesso';
    else { const [ic, txt] = state === 'error' ? ['cloud-x', 'errore sync'] : state === 'syncing' ? ['refresh', 'sincronizzo…'] : navigator.onLine ? ['cloud-check', 'sincronizzato'] : ['cloud-off', 'offline']; b.replaceChildren(icon(ic), ' ' + txt); }
  },
  path(id, name) { return `${this.user.id}/${id}/${name}`; },
  /** nome unico per ogni caricamento: se un file viene sostituito, cambia il percorso e gli altri dispositivi se ne accorgono */
  stamp() { return Date.now().toString(36); },
  /**
   * File di un libro (pacchetto, audio): usa la copia sul dispositivo se corrisponde a quella nel cloud,
   * altrimenti scarica quella nuova. m.localFiles (solo locale) ricorda quale versione del cloud è salvata qui.
   * Restituisce { blob, fresh, replaced } (fresh = appena scaricato; replaced = c'era una versione vecchia).
   */
  async cached(m, key, remotePath, onDownload) {
    const local = await DB.get('files', m.id + ':' + key);
    const have = (m.localFiles || {})[key];
    if (local && (!remotePath || have === remotePath || !this.user || !navigator.onLine)) return { blob: local, fresh: false };
    if (!remotePath || !this.user) return { blob: local || null, fresh: false };
    try {
      if (onDownload) onDownload();
      const blob = await this.download(remotePath);
      await DB.put('files', blob, m.id + ':' + key);
      m.localFiles = { ...(m.localFiles || {}), [key]: remotePath };
      const saved = await DB.get('meta', m.id); if (saved) { saved.localFiles = m.localFiles; await DB.put('meta', saved); }
      return { blob, fresh: true, replaced: !!local };
    } catch (e) { console.warn('download', remotePath, e); return { blob: local || null, fresh: false }; }
  },

  async upload(path, blob) {
    const { error } = await this.sb.storage.from('books').upload(path, blob, { upsert: true, contentType: blob.type || 'application/octet-stream' });
    if (error) throw error;
  },
  async download(path) {
    const { data, error } = await this.sb.storage.from('books').download(path);
    if (error) throw error; return data;
  },
  /** Elimina file dal cloud. Se non si può adesso (offline, non collegati, errore) li mette in coda e riprova alla prossima sincronizzazione. */
  async removeFiles(paths) {
    paths = (paths || []).filter(Boolean); if (!paths.length) return;
    const queue = add => { try { const q = JSON.parse(localStorage.getItem('br_pending_files') || '[]'); localStorage.setItem('br_pending_files', JSON.stringify([...new Set([...q, ...add])])); } catch (e) { } };
    if (!this.user || !navigator.onLine) { queue(paths); return; }
    try { const { error } = await this.sb.storage.from('books').remove(paths); if (error) throw error; }
    catch (e) { console.warn('rimozione file', e); queue(paths); }
  },
  pendingDeletes() { try { return JSON.parse(localStorage.getItem('br_pending_del') || '[]'); } catch (e) { return []; } },

  toRow(m) {
    return {
      id: m.id, title: m.title, author: m.author, cover: m.cover || null,
      epub_path: m.epubPath || null, companion_path: m.companionPath || null, companion_name: m.companionName || null,
      cfi: m.cfi || null, percent: m.percent || 0, read_up_to: m.readUpTo || 0, prev_read_up_to: m.prevReadUpTo ?? null,
      bookmarks: m.bookmarks || [], highlights: m.highlights || [],
      added_at: m.addedAt, last_opened_at: m.lastOpenedAt || null, updated_at: m.updatedAt,
      chapter_sel: m.chapterSel || null, audio: m.audio || {},
    };
  },
  fromRow(r, base = {}) {
    return {
      ...base, id: r.id, title: r.title, author: r.author, cover: r.cover,
      epubPath: r.epub_path, companionPath: r.companion_path, companionName: r.companion_name,
      hasCompanion: !!r.companion_path || !!base.hasCompanion,
      cfi: r.cfi, percent: r.percent || 0, readUpTo: r.read_up_to || 0, prevReadUpTo: r.prev_read_up_to !== undefined ? r.prev_read_up_to : base.prevReadUpTo,
      bookmarks: Marks.merge(base.bookmarks, r.bookmarks), highlights: Marks.merge(base.highlights, r.highlights),
      addedAt: r.added_at, lastOpenedAt: r.last_opened_at, updatedAt: r.updated_at, dirty: false,
      chapterSel: r.chapter_sel !== undefined ? r.chapter_sel : base.chapterSel,
      audio: r.audio !== undefined && r.audio !== null ? r.audio : (base.audio || {}),
    };
  },

  /** Salva la riga del libro su Supabase (se connesso). */
  async pushMeta(m) {
    if (!this.user || !navigator.onLine) { m.dirty = true; await DB.put('meta', m); return false; }
    try {
      await this.ensureFiles(m);
      await this.mergeRemote(m);
      let { error } = await this.sb.from('books').upsert(this.toRow(m));
      if (error && /chapter_sel|audio|prev_read_up_to/.test(error.message || '')) { // schema vecchio: riprova senza le colonne nuove
        console.warn('Esegui di nuovo supabase/schema.sql per abilitare tutte le funzioni di sincronizzazione');
        const row = this.toRow(m); delete row.chapter_sel; delete row.audio; delete row.prev_read_up_to; ({ error } = await this.sb.from('books').upsert(row));
      }
      if (error) throw error;
      m.dirty = false; await DB.put('meta', m); this.badge(); return true;
    } catch (e) {
      console.warn('pushMeta', e); m.dirty = true; await DB.put('meta', m); this.badge('error'); return false;
    }
  },
  /** Prima di scrivere: unisce segni e note di altri dispositivi e, se l'altro dispositivo ha letto più di recente, ne prende la posizione. */
  async mergeRemote(m) {
    const { data: r, error } = await this.sb.from('books').select('cfi, percent, bookmarks, highlights, updated_at').eq('id', m.id).maybeSingle();
    if (error || !r) return;
    m.bookmarks = Marks.merge(m.bookmarks, r.bookmarks); m.highlights = Marks.merge(m.highlights, r.highlights);
    const remoteAt = r.updated_at ? new Date(r.updated_at) : null;
    if (r.cfi && r.cfi !== m.cfi && remoteAt && remoteAt > new Date(m.posAt || 0)) {
      m.cfi = r.cfi; m.percent = r.percent || 0; m.posAt = r.updated_at;
      if (Reader.meta && Reader.meta.id === m.id) Reader.jumpRemote(r.cfi);
    }
    if (remoteAt && remoteAt > new Date(m.updatedAt)) m.updatedAt = nowISO(); // la riga unita è la più recente
    if (Reader.meta && Reader.meta.id === m.id) Reader.refreshMarks();
  },
  /** Carica su storage i file locali non ancora caricati. */
  async ensureFiles(m) {
    if (!m.epubPath) {
      const blob = await DB.get('files', m.id + ':epub');
      if (blob) { const p = this.path(m.id, 'book.epub'); await this.upload(p, blob); m.epubPath = p; }
    }
    if (m.hasCompanion && !m.companionPath) {
      const blob = await DB.get('files', m.id + ':companion');
      if (blob) {
        const ext = (m.companionName || '').toLowerCase().endsWith('.json') ? 'json' : 'zip';
        const p = this.path(m.id, `companion-${this.stamp()}.${ext}`); await this.upload(p, blob); m.companionPath = p;
        m.localFiles = { ...(m.localFiles || {}), companion: p };
      }
    }
    for (const [key, a] of Object.entries(m.audio || {})) {
      if (a.path || a.localOnly) continue;
      const blob = await DB.get('files', m.id + ':audio:' + key);
      if (!blob) continue;
      try { const p = this.path(m.id, `audio/${this.stamp()}-${a.name}`); await this.upload(p, blob); a.path = p; m.localFiles = { ...(m.localFiles || {}), ['audio:' + key]: p }; }
      catch (e) { console.warn('upload audio', a.name, e); if (/size|large|413|exceed/i.test(e.message || '')) a.localOnly = true; }
    }
  },
  /** Elimina il libro dal cloud: riga, EPUB, pacchetto e audio. Resta in coda finché non riesce (anche offline). */
  async deleteBook(m) {
    const paths = [m.epubPath, m.companionPath, ...Object.values(m.audio || {}).map(a => a.path)].filter(Boolean);
    const q = this.pendingDeletes().filter(d => d.id !== m.id); q.push({ id: m.id, paths });
    localStorage.setItem('br_pending_del', JSON.stringify(q));
    if (this.user && navigator.onLine) await this.flushDeletes();
  },
  async flushDeletes() {
    const left = [];
    for (const d of this.pendingDeletes()) {
      try {
        const { error } = await this.sb.from('books').delete().eq('id', d.id); if (error) throw error;
        await this.removeFiles(d.paths || []);
      } catch (e) { console.warn('eliminazione', d.id, e); left.push(d); }
    }
    left.length ? localStorage.setItem('br_pending_del', JSON.stringify(left)) : localStorage.removeItem('br_pending_del');
    try { // file rimasti da eliminare (sostituiti o rimossi quando non si poteva)
      const files = JSON.parse(localStorage.getItem('br_pending_files') || '[]');
      if (files.length) { localStorage.removeItem('br_pending_files'); await this.removeFiles(files); }
    } catch (e) { }
  },

  async syncAll() {
    if (!this.user || this.syncing || !navigator.onLine) return;
    this.syncing = true; this.badge('syncing');
    try {
      // cancellazioni rimaste in sospeso (offline o non riuscite)
      await this.flushDeletes();
      const deleting = new Set(this.pendingDeletes().map(d => d.id));

      const { data: rows, error } = await this.sb.from('books').select('*');
      if (error) throw error;
      const locals = await DB.all('meta');
      const map = new Map(locals.map(m => [m.id, m]));
      const openId = Reader.meta && Reader.meta.id;
      for (const r of rows) {
        const l = map.get(r.id); map.delete(r.id);
        if (deleting.has(r.id)) continue; // eliminato qui, la cancellazione nel cloud non è ancora riuscita: non farlo ricomparire
        if (!l) { await DB.put('meta', this.fromRow(r)); continue; }
        const remoteNewer = new Date(r.updated_at) > new Date(l.updatedAt);
        if (r.id === openId) continue; // il libro aperto si aggiorna con Reader.syncRemote
        if (remoteNewer && !l.dirty) await DB.put('meta', this.fromRow(r, l));
        else if (l.dirty || new Date(l.updatedAt) > new Date(r.updated_at)) await this.pushMeta(l);
      }
      for (const l of map.values()) {
        if (l.epubPath) { // era sul cloud ed è stato eliminato da un altro dispositivo
          if (l.id === openId) continue;
          await Library.purgeLocal(l.id);
        } else await this.pushMeta(l);
      }
      await this.pullPrefs();
      if (openId) await Reader.syncRemote();
      this.badge();
    } catch (e) { console.warn('sync', e); this.badge('error'); }
    this.syncing = false;
    if (!$('#library').hidden) Library.render();
  },
  /** Aggiorna un singolo libro dal cloud (all'apertura). */
  async pullOne(m) {
    if (this.ready) await this.ready;
    if (!this.user || !navigator.onLine) return m;
    try {
      const q = this.sb.from('books').select('*').eq('id', m.id).maybeSingle();
      const { data } = await Promise.race([q, sleep(3500).then(() => ({ data: null }))]);
      if (data && new Date(data.updated_at) > new Date(m.updatedAt) && !m.dirty) {
        m = this.fromRow(data, m); m.posAt = data.updated_at; await DB.put('meta', m);
      } else if (data) { // modifiche locali non ancora inviate: si uniscono segni e note, la posizione resta la più recente
        m.bookmarks = Marks.merge(m.bookmarks, data.bookmarks); m.highlights = Marks.merge(m.highlights, data.highlights);
        if (data.cfi && new Date(data.updated_at) > new Date(m.posAt || 0)) { m.cfi = data.cfi; m.percent = data.percent || 0; m.posAt = data.updated_at; }
        await DB.put('meta', m);
      }
    } catch (e) { console.warn(e); }
    return m;
  },
  async pushPrefs() {
    if (!this.user || !navigator.onLine) return;
    try { await this.sb.from('settings').upsert({ user_id: this.user.id, prefs, updated_at: prefs.updatedAt }); } catch (e) { console.warn(e); }
  },
  async pullPrefs() {
    const { data } = await this.sb.from('settings').select('*').maybeSingle();
    if (data && new Date(data.updated_at) > new Date(prefs.updatedAt)) {
      prefs = { ...DEFAULT_PREFS, ...data.prefs, updatedAt: data.updated_at };
      localStorage.setItem('br_prefs', JSON.stringify(prefs)); applyChromeTheme();
    } else if (!data || new Date(prefs.updatedAt) > new Date(data.updated_at)) await this.pushPrefs();
  },
};

/* ======================================================== COMPANION */
/* Formato: vedi FORMATO-PACCHETTO.md */
const TYPE_LABELS = { personaggio: 'Personaggi', luogo: 'Luoghi', evento: 'Eventi', termine: 'Termini', oggetto: 'Oggetti', gruppo: 'Gruppi', concetto: 'Concetti' };
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg' };

const Companion = {
  /** JSON scritto da un'AI: tollera ```json ... ```, testo prima/dopo e virgole finali. */
  parseLoose(text) {
    try { return JSON.parse(text); } catch (e) { }
    let t = String(text).replace(/^\uFEFF/, '').replace(/```(?:json)?/gi, '');
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('il file non contiene un JSON');
    t = t.slice(a, b + 1);
    try { return JSON.parse(t); } catch (e) { }
    try { return JSON.parse(t.replace(/,\s*([}\]])/g, '$1')); }
    catch (e) { throw new Error('JSON non valido (' + e.message + '). Probabilmente la risposta dell\'AI è stata troncata: rigenera quel blocco.'); }
  },
  /** Contenuto grezzo di un file pacchetto: { json, zip, entry } */
  async loadRaw(blob, name) {
    const head = await blob.slice(0, 2).text();
    if (head === 'PK' || /\.zip$/i.test(name || '')) {
      const zip = await JSZip.loadAsync(blob);
      const entry = zip.file(/(^|\/)companion\.json$/i)[0] || zip.file(/\.json$/i)[0];
      if (!entry) throw new Error('nel file .zip manca companion.json');
      return { json: this.parseLoose(await entry.async('string')), zip, entry: entry.name };
    }
    return { json: this.parseLoose(await blob.text()), zip: null, entry: null };
  },
  /** Unisce un blocco al pacchetto: riassunti per capitolo, schede per id (nomi uniti, versioni per "from"). */
  mergeRaw(base, add) {
    const out = JSON.parse(JSON.stringify(base || {}));
    for (const k of ['format', 'version', 'language']) if (add[k] != null) out[k] = add[k];
    for (const k of ['book', 'types']) if (add[k] && typeof add[k] === 'object') out[k] = { ...(out[k] || {}), ...add[k] };
    if (Array.isArray(add.chapters) && add.chapters.length) out.chapters = add.chapters;
    if (Array.isArray(add.summaries)) {
      const m = new Map((out.summaries || []).map(x => [Number(x.chapter), x]));
      for (const x of add.summaries) if (x && x.chapter != null) m.set(Number(x.chapter), x);
      out.summaries = [...m.values()].sort((a, b) => a.chapter - b.chapter);
    }
    if (Array.isArray(add.entities)) {
      const m = new Map((out.entities || []).map(e => [e.id, e]));
      for (const e of add.entities) {
        if (!e || !e.id) continue;
        const old = m.get(e.id);
        if (!old) { m.set(e.id, e); continue; }
        const merged = { ...old, ...e, type: old.type || e.type };
        const names = new Map();
        for (const n of [...(old.names || []), ...(e.names || [])]) {
          const o = typeof n === 'string' ? { text: n } : { ...n };
          if (!o.text) continue;
          const prev = names.get(o.text);
          if (!prev) { names.set(o.text, o); continue; }
          const f = [prev.from, o.from].filter(x => x != null).map(Number);
          names.set(o.text, { ...prev, ...o, ...(f.length ? { from: Math.min(...f) } : {}) });
        }
        merged.names = [...names.values()];
        const vers = new Map();
        for (const v of [...(old.versions || []), ...(e.versions || [])]) vers.set(Number(v.from || 1), v);
        merged.versions = [...vers.values()].sort((a, b) => Number(a.from || 1) - Number(b.from || 1));
        const fa = [old.first_appearance, e.first_appearance].filter(x => x != null).map(Number);
        if (fa.length) merged.first_appearance = Math.min(...fa);
        // fusioni con altre schede: si sommano per "from" (stesso "from" → vince il pacchetto nuovo)
        const mg = new Map();
        for (const x of [...Companion.mergeList(old.merge), ...Companion.mergeList(e.merge)]) mg.set(x.from, x);
        if (mg.size) merged.merge = [...mg.values()].sort((a, b) => a.from - b.from); else delete merged.merge;
        m.set(e.id, merged);
      }
      out.entities = [...m.values()];
    }
    return out;
  },
  async load(blob, name) {
    const head = await blob.slice(0, 2).text();
    const isZip = head === 'PK' || /\.zip$/i.test(name || '');
    let json, media = new Map();
    if (isZip) {
      const zip = await JSZip.loadAsync(blob);
      const entry = zip.file(/(^|\/)companion\.json$/i)[0] || zip.file(/\.json$/i)[0];
      if (!entry) throw new Error('Nel file .zip manca companion.json');
      const base = entry.name.includes('/') ? entry.name.slice(0, entry.name.lastIndexOf('/') + 1) : '';
      json = this.parseLoose(await entry.async('string'));
      zip.forEach((p, f) => { if (!f.dir && !/\.json$/i.test(p)) media.set(p.startsWith(base) ? p.slice(base.length) : p, f); });
    } else json = this.parseLoose(await blob.text());
    const { data, warnings } = this.normalize(json);
    return { data, warnings, media, urls: new Map() };
  },

  normalize(j) {
    const warnings = [];
    if (!j || typeof j !== 'object') throw new Error('File JSON non valido');
    const data = { book: j.book || {}, language: j.language || 'it-IT', types: j.types || {}, chapters: [], summaries: new Map(), entities: [] };
    if (Array.isArray(j.chapters)) {
      data.chapters = j.chapters.map((c, i) => ({ n: Number(c.n ?? i + 1), title: c.title || '', href: c.href || '' }))
        .sort((a, b) => a.n - b.n);
    }
    for (const s of j.summaries || []) {
      const n = Number(s.chapter);
      if (!n) { warnings.push('Riassunto senza "chapter"'); continue; }
      data.summaries.set(n, { chapter: n, title: s.title || '', text: s.text || '', audio: s.audio || null, image: s.image || null });
    }
    const ids = new Set();
    for (const e of j.entities || []) {
      if (!e.id) { warnings.push('Scheda senza "id"'); continue; }
      if (ids.has(e.id)) warnings.push('id duplicato: ' + e.id);
      ids.add(e.id);
      const versions = (e.versions || []).map(v => ({ from: Number(v.from || 1), text: v.text || '', image: v.image || null, audio: v.audio || null, fields: v.fields || null }))
        .sort((a, b) => a.from - b.from);
      if (!versions.length) { warnings.push('Scheda senza versioni: ' + e.id); continue; }
      const first = Number(e.first_appearance || versions[0].from);
      const names = (e.names || []).map(n => (typeof n === 'string' ? { text: n, from: first } : { text: n.text, from: Number(n.from || first), main: !!n.main, match: n.match !== false }))
        .filter(n => n.text);
      if (!names.length) names.push({ text: e.id, from: first, match: false });
      if (versions[0].from !== first) warnings.push(`«${e.id}»: la prima versione parte dal cap. ${versions[0].from} ma first_appearance è ${first}`);
      data.entities.push({ id: e.id, type: (e.type || 'altro').toLowerCase(), first, names, versions, match: e.match !== false, merge: this.mergeList(e.merge) });
    }
    const byId = new Map(data.entities.map(e => [e.id, e]));
    for (const e of data.entities) e.merge = e.merge.filter(x => {
      if (x.into === e.id || !byId.has(x.into)) { warnings.push(`«${e.id}»: "merge" verso una scheda che non esiste (${x.into})`); return false; }
      return true;
    });
    data.byId = byId;
    return { data, warnings };
  },

  async url(comp, p) {
    if (!p) return null;
    if (/^(https?:|data:|blob:)/.test(p)) return p;
    p = p.replace(/^\.?\//, '');
    if (comp.urls.has(p)) return comp.urls.get(p);
    const f = comp.media.get(p) || comp.media.get(decodeURIComponent(p));
    if (!f) { console.warn('File non trovato nel pacchetto:', p); return null; }
    const ext = p.split('.').pop().toLowerCase();
    const blob = new Blob([await f.async('arraybuffer')], { type: MIME[ext] || 'application/octet-stream' });
    const u = URL.createObjectURL(blob); comp.urls.set(p, u); return u;
  },
  dispose(comp) { if (comp) for (const u of comp.urls.values()) URL.revokeObjectURL(u); },

  /* ---- regole anti-spoiler: tutto dipende da readUpTo ---- */
  /** "merge": { into, from, until } o un elenco di questi. Dal capitolo "from" (e fino a "until" escluso, se c'è)
      la scheda confluisce in "into": il lettore crede (o ha scoperto) che siano la stessa entità. */
  mergeList(m) {
    return (Array.isArray(m) ? m : m ? [m] : []).filter(x => x && x.into && x.from)
      .map(x => ({ into: String(x.into), from: Number(x.from), until: x.until != null ? Number(x.until) : null }))
      .sort((a, b) => a.from - b.from);
  },
  /** scheda in cui "e" è confluita al capitolo R (diretta), oppure null */
  mergedInto(e, R) { const x = (e.merge || []).find(x => x.from <= R && (x.until == null || R < x.until)); return x ? x.into : null; },
  /** scheda in cui si arriva seguendo le fusioni attive al capitolo R (catene comprese; un ciclo si ferma) */
  resolve(data, id, R) {
    const seen = new Set([id]); let cur = id;
    for (;;) {
      const e = data.byId && data.byId.get(cur); const nx = e && this.mergedInto(e, R);
      if (!nx || seen.has(nx)) return cur;
      seen.add(nx); cur = nx;
    }
  },
  /** la scheda esiste e non è confluita in un'altra */
  shown(e, R) { return e.first <= R && e.versions.some(v => v.from <= R); },
  visible(e, R) { return this.shown(e, R) && !this.mergedInto(e, R); },
  /** nomi di "e" più quelli delle schede confluite in "e" al capitolo R */
  allNames(data, e, R) {
    const out = [...this.names(e, R)];
    for (const o of data.entities) if (o !== e && o.first <= R && this.mergedInto(o, R) && this.resolve(data, o.id, R) === e.id) out.push(...this.names(o, R));
    return out;
  },
  /** capitolo letto prima dell'ultimo gruppo segnato: «nuovo» = emerso dopo questo e fino a readUpTo */
  since(m) { const R = m.readUpTo || 0, P = m.prevReadUpTo; return P == null || P > R ? Math.max(0, R - 1) : P; },
  /** 'new' se la scheda è comparsa nell'ultimo gruppo di capitoli letti, 'upd' se è stata aggiornata, altrimenti null */
  change(e, R, P) {
    if (R <= P) return null;
    if (e.first > P && e.first <= R) return 'new';
    return e.versions.some(v => v.from > P && v.from <= R) || e.names.some(n => n.from > P && n.from <= R) ? 'upd' : null;
  },
  version(e, R) { let cur = null; for (const v of e.versions) if (v.from <= R) cur = v; return cur; },
  names(e, R) { return e.names.filter(n => n.from <= R); },
  displayName(e, R) {
    const vis = this.names(e, R);
    const mains = vis.filter(n => n.main);
    return (mains.length ? mains[mains.length - 1] : vis[0] || { text: '…' }).text;
  },
  typeLabel(comp, t) {
    const c = comp && comp.data.types && comp.data.types[t];
    if (c) return typeof c === 'string' ? c : (c.label || t);
    return TYPE_LABELS[t] || (t.charAt(0).toUpperCase() + t.slice(1));
  },
  typeSingular(t) { return { personaggio: 'Personaggio', luogo: 'Luogo', evento: 'Evento', termine: 'Termine', oggetto: 'Oggetto', gruppo: 'Gruppo', concetto: 'Concetto' }[t] || t; },
};

/* ============================================================ DIALOG */
const Dialog = {
  open({ title, body, buttons }) {
    return new Promise(resolve => {
      const bd = $('#dialogBackdrop');
      $('#dialogTitle').textContent = title || '';
      const b = $('#dialogBody'); b.innerHTML = '';
      if (typeof body === 'string') b.textContent = body; else if (body) b.append(body);
      const row = $('#dialogButtons'); row.innerHTML = '';
      const close = v => { bd.hidden = true; resolve(v); };
      for (const btn of buttons) row.append(h('button', { class: 'btn ' + (btn.cls || 'ghost'), onclick: () => close(btn.value) }, btn.label));
      bd.hidden = false;
    });
  },
  isOpen() { return !$('#dialogBackdrop').hidden; },
  confirm(title, text, ok = 'Conferma', cls = 'primary') {
    return this.open({ title, body: text, buttons: [{ label: 'Annulla', value: false }, { label: ok, value: true, cls }] });
  },
  async prompt(title, value = '', { multiline = false, placeholder = '' } = {}) {
    const input = multiline ? h('textarea', { placeholder }) : h('input', { type: 'text', placeholder });
    input.value = value;
    const wrap = h('label', { class: 'field' }, input);
    setTimeout(() => input.focus(), 60);
    const ok = await this.open({ title, body: wrap, buttons: [{ label: 'Annulla', value: false }, { label: 'Salva', value: true, cls: 'primary' }] });
    return ok ? input.value : null;
  },
};

/* ============================================================= SHEET */
const Sheet = {
  stack: [],
  open(title, render) { this.stack = [{ title, render }]; this.show(); },
  push(title, render) { this.stack.push({ title, render }); this.show(); },
  back() { if (this.stack.length > 1) { this.stack.pop(); this.show(); } },
  refresh() { if (this.stack.length) this.show(true); },
  show(keepScroll) {
    const top = this.stack[this.stack.length - 1];
    const body = $('#sheetBody'); const st = body.scrollTop;
    $('#sheetTitle').textContent = top.title;
    $('#sheetBack').hidden = this.stack.length < 2;
    body.innerHTML = ''; top.render(body);
    body.scrollTop = keepScroll ? st : 0;
    $('#sheet').hidden = false; $('#sheetBackdrop').hidden = false;
  },
  close() { this.stack = []; $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true; if ('speechSynthesis' in window) speechSynthesis.cancel(); },
  isOpen() { return !$('#sheet').hidden; },
};

/* ============================================================ ICONE
   Icone Tabler (licenza MIT, tabler.io), tutte a linea con lo stesso spessore. */
const ICONS = {
"settings": "<path d=\"M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065\"/><path d=\"M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0\"/>",
"chevron-left": "<path d=\"M15 6l-6 6l6 6\"/>",
"x": "<path d=\"M18 6l-12 12\"/><path d=\"M6 6l12 12\"/>",
"rewind-backward-15": "<path d=\"M8 20h2a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2v-3h3\"/><path d=\"M15 18a6 6 0 1 0 0 -12h-11\"/><path d=\"M5 14v6\"/><path d=\"M7 9l-3 -3l3 -3\"/>",
"rewind-forward-15": "<path d=\"M17 9l3 -3l-3 -3\"/><path d=\"M9 18a6 6 0 1 1 0 -12h11\"/><path d=\"M16 20h2a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2v-3h3\"/><path d=\"M13 14v6\"/>",
"player-play": "<path d=\"M7 4v16l13 -8l-13 -8\"/>",
"player-pause": "<path d=\"M6 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12\"/><path d=\"M14 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12\"/>",
"player-stop": "<path d=\"M5 7a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2l0 -10\"/>",
"current-location": "<path d=\"M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0\"/><path d=\"M4 12a8 8 0 1 0 16 0a8 8 0 1 0 -16 0\"/><path d=\"M12 2l0 2\"/><path d=\"M12 20l0 2\"/><path d=\"M20 12l2 0\"/><path d=\"M2 12l2 0\"/>",
"headphones": "<path d=\"M4 15a2 2 0 0 1 2 -2h1a2 2 0 0 1 2 2v3a2 2 0 0 1 -2 2h-1a2 2 0 0 1 -2 -2l0 -3\"/><path d=\"M15 15a2 2 0 0 1 2 -2h1a2 2 0 0 1 2 2v3a2 2 0 0 1 -2 2h-1a2 2 0 0 1 -2 -2l0 -3\"/><path d=\"M4 15v-3a8 8 0 0 1 16 0v3\"/>",
"cloud-check": "<path d=\"M11 18.004h-4.343c-2.572 -.004 -4.657 -2.011 -4.657 -4.487c0 -2.475 2.085 -4.482 4.657 -4.482c.393 -1.762 1.794 -3.2 3.675 -3.773c1.88 -.572 3.956 -.193 5.444 1c1.488 1.19 2.162 3.007 1.77 4.769h.99c1.388 0 2.585 .82 3.138 2.007\"/><path d=\"M15 19l2 2l4 -4\"/>",
"cloud-off": "<path d=\"M9.58 5.548c.24 -.11 .492 -.207 .752 -.286c1.88 -.572 3.956 -.193 5.444 1c1.488 1.19 2.162 3.007 1.77 4.769h.99c1.913 0 3.464 1.56 3.464 3.486c0 .957 -.383 1.824 -1.003 2.454m-2.997 1.033h-11.343c-2.572 -.004 -4.657 -2.011 -4.657 -4.487c0 -2.475 2.085 -4.482 4.657 -4.482c.13 -.582 .37 -1.128 .7 -1.62\"/><path d=\"M3 3l18 18\"/>",
"cloud-x": "<path d=\"M13 18.004h-6.343c-2.572 -.004 -4.657 -2.011 -4.657 -4.487c0 -2.475 2.085 -4.482 4.657 -4.482c.393 -1.762 1.794 -3.2 3.675 -3.773c1.88 -.572 3.956 -.193 5.444 1c1.488 1.19 2.162 3.007 1.77 4.769h.99c1.37 0 2.556 .8 3.117 1.964\"/><path d=\"M22 22l-5 -5\"/><path d=\"M17 22l5 -5\"/>",
"refresh": "<path d=\"M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4\"/><path d=\"M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4\"/>",
"cloud-download": "<path d=\"M19 18a3.5 3.5 0 0 0 0 -7h-1a5 4.5 0 0 0 -11 -2a4.6 4.4 0 0 0 -2.1 8.4\"/><path d=\"M12 13l0 9\"/><path d=\"M9 19l3 3l3 -3\"/>",
"volume": "<path d=\"M15 8a5 5 0 0 1 0 8\"/><path d=\"M17.7 5a9 9 0 0 1 0 14\"/><path d=\"M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5\"/>",
"dots": "<path d=\"M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0\"/><path d=\"M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0\"/><path d=\"M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0\"/>",
"book": "<path d=\"M3 19a9 9 0 0 1 9 0a9 9 0 0 1 9 0\"/><path d=\"M3 6a9 9 0 0 1 9 0a9 9 0 0 1 9 0\"/><path d=\"M3 6l0 13\"/><path d=\"M12 6l0 13\"/><path d=\"M21 6l0 13\"/>",
"id": "<path d=\"M3 7a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v10a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3l0 -10\"/><path d=\"M7 10a2 2 0 1 0 4 0a2 2 0 1 0 -4 0\"/><path d=\"M15 8l2 0\"/><path d=\"M15 12l2 0\"/><path d=\"M7 16l10 0\"/>",
"package": "<path d=\"M12 3l8 4.5l0 9l-8 4.5l-8 -4.5l0 -9l8 -4.5\"/><path d=\"M12 12l8 -4.5\"/><path d=\"M12 12l0 9\"/><path d=\"M12 12l-8 -4.5\"/><path d=\"M16 5.25l-8 4.5\"/>",
"package-off": "<path d=\"M8.812 4.793l3.188 -1.793l8 4.5v8.5m-2.282 1.784l-5.718 3.216l-8 -4.5v-9l2.223 -1.25\"/><path d=\"M14.543 10.57l5.457 -3.07\"/><path d=\"M12 12v9\"/><path d=\"M12 12l-8 -4.5\"/><path d=\"M16 5.25l-4.35 2.447m-2.564 1.442l-1.086 .611\"/><path d=\"M3 3l18 18\"/>",
"sparkles": "<path d=\"M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6\"/>",
"trash": "<path d=\"M4 7l16 0\"/><path d=\"M10 11l0 6\"/><path d=\"M14 11l0 6\"/><path d=\"M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12\"/><path d=\"M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3\"/>",
"check": "<path d=\"M5 12l5 5l10 -10\"/>",
"lock": "<path d=\"M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6\"/><path d=\"M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0\"/><path d=\"M8 11v-4a4 4 0 1 1 8 0v4\"/>",
"pencil": "<path d=\"M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4\"/><path d=\"M13.5 6.5l4 4\"/>",
"menu-2": "<path d=\"M4 6l16 0\"/><path d=\"M4 12l16 0\"/><path d=\"M4 18l16 0\"/>",
"notes": "<path d=\"M5 5a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2l0 -14\"/><path d=\"M9 7l6 0\"/><path d=\"M9 11l6 0\"/><path d=\"M9 15l4 0\"/>",
"bookmarks": "<path d=\"M15 10v11l-5 -3l-5 3v-11a3 3 0 0 1 3 -3h4a3 3 0 0 1 3 3\"/><path d=\"M11 3h5a3 3 0 0 1 3 3v11\"/>",
"search": "<path d=\"M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0\"/><path d=\"M21 21l-6 -6\"/>",
"letter-case": "<path d=\"M14 15.5a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0 -7 0\"/><path d=\"M3 19v-10.5a3.5 3.5 0 0 1 7 0v10.5\"/><path d=\"M3 13h7\"/><path d=\"M21 12v7\"/>",
"filter-spark": "<path d=\"M15 12.5v-.5l4.414 -4.414a2 2 0 0 0 .586 -1.414v-2.172h-16v2.227c0 .497 .185 .977 .52 1.345l4.48 4.928v8.5l2 -.667\"/><path d=\"M18.5 22a4.75 4.75 0 0 1 3.5 -3.5a4.75 4.75 0 0 1 -3.5 -3.5a4.75 4.75 0 0 1 -3.5 3.5a4.75 4.75 0 0 1 3.5 3.5\"/>"
};
const iconSvg = n => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true">' + (ICONS[n] || '') + '</svg>';
/** Icona come elemento (si usa dentro h(...)). */
const icon = (n, cls) => h('span', { class: 'ic' + (cls ? ' ' + cls : ''), html: iconSvg(n) });
/** Riempie gli elementi statici con data-ic="nome". */
const hydrateIcons = (root = document) => root.querySelectorAll('[data-ic]').forEach(e => { if (!e.dataset.icDone) { e.insertAdjacentHTML('afterbegin', iconSvg(e.dataset.ic)); e.dataset.icDone = 1; } });


/* ============================================================ RIGA IN BASSO
   Tre voci che cambiano formato a ogni tocco (scelta salvata nelle impostazioni):
   sinistra  Cap. 2  ↔  Cap. 2/12
   centro    pagina del capitolo (4 di 38)  ↔  pagina del libro, stimata (25 di 473)
   destra    12%  ↔  cerchietto di avanzamento */
const Foot = {
  modes: { footLeft: ['ch', 'chTot'], footMid: ['chPage', 'bookPage'], footRight: ['pct', 'ring'] },
  key: { footLeft: 'footCh', footMid: 'footPg', footRight: 'footPct' },
  cycle(id) {
    const k = this.key[id], list = this.modes[id];
    const cur = list.indexOf(prefs[k]); prefs[k] = list[(cur + 1) % list.length];
    savePrefs(true); Reader.updateBars();
  },
  /** pagine per "location" (blocchi di ~1400 caratteri) misurate sul capitolo corrente */
  ratio: null, secLocs: null,
  locsBySection(L) {
    if (this.secLocs && this.secLocs.L === L && this.secLocs.n === L.length()) return this.secLocs.map;
    const map = {}; for (const c of (L._locations || [])) { try { const i = new ePub.CFI(c).spinePos; map[i] = (map[i] || 0) + 1; } catch (e) {} }
    this.secLocs = { L, n: L.length(), map }; return map;
  },
  bookPages(R, disp) {
    const L = R.book && R.book.locations; if (!L || !L.length() || !disp.total) return null;
    const n = this.locsBySection(L)[R.loc.start.index] || 0;
    if (n >= 3) this.ratio = disp.total / n; else if (this.ratio == null) this.ratio = disp.total / Math.max(1, n);
    const total = Math.max(1, Math.round(L.length() * this.ratio));
    const cur = Math.min(total, Math.max(1, Math.round(L.locationFromCfi(R.loc.start.cfi) * this.ratio) + 1));
    return { cur, total };
  },
  render(R, pct, disp) {
    const paged = prefs.flow === 'paginated', c = R.curChapter;
    $('#footLeft').textContent = c ? (prefs.footCh === 'chTot' ? `Cap. ${c}/${R.maxChapter}` : `Cap. ${c}`) : '';
    let mid = '';
    if (paged && disp.total) {
      if (prefs.footPg === 'bookPage') { const b = this.bookPages(R, disp); mid = b ? `${b.cur} di ${b.total}` : `${disp.page} di ${disp.total}`; }
      else mid = `${disp.page} di ${disp.total}`;
    }
    $('#footMid').textContent = mid;
    const r = $('#footRight');
    if (pct == null) { r.textContent = ''; return; }
    const v = Math.round(pct * 100);
    if (prefs.footPct === 'ring') {
      const C = 2 * Math.PI * 6;
      r.innerHTML = `<svg class="ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" class="ring-bg"/><circle cx="8" cy="8" r="6" class="ring-fg" stroke-dasharray="${(C * pct).toFixed(2)} ${C.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
      r.setAttribute('aria-label', v + '% del libro');
    } else { r.textContent = v + '%'; r.removeAttribute('aria-label'); }
  },
};

/* ============================================================ MENU DELL'INGRANAGGIO */
const ReaderMenu = {
  toggle() { const m = $('#readerMenu'); m.hidden ? this.open() : this.close(); },
  open() { $('#readerMenu').hidden = false; $('#btnReaderMenu').setAttribute('aria-expanded', 'true'); },
  closedAt: 0,
  isOpen() { const m = $('#readerMenu'); return !!m && !m.hidden; },
  close() { const m = $('#readerMenu'); if (!m || m.hidden) return; m.hidden = true; this.closedAt = Date.now(); $('#btnReaderMenu').setAttribute('aria-expanded', 'false'); },
};


/** Riga «Voce» nelle impostazioni: sceglie la voce di sintesi per i riassunti e le schede (vale solo su questo dispositivo). */
function voiceRow() {
  const lang = (Reader.comp && Reader.comp.data.language) || 'it-IT';
  const sel = h('select', { class: 'voice-select', 'aria-label': 'Voce' }, h('option', { value: '' }, 'Automatica (la migliore disponibile)'));
  const test = h('button', { class: 'btn small ghost' }, icon('volume'), ' Prova');
  const info = h('p', { class: 'note' }, 'Le voci disponibili sono quelle installate sul dispositivo. Su iPhone le voci di Siri non sono utilizzabili dalle app web: per una voce migliore scarica una voce «Avanzata» o «Premium» in Impostazioni › Accessibilità › Contenuti letti ad alta voce › Voci › Italiano, poi riapri l\'app.');
  TTS.voicesReady().then(all => {
    const list = TTS.forLang(all, lang).map(v => [TTS.score(v), v]).sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name));
    let saved = null; try { saved = localStorage.getItem('br_tts_voice'); } catch (e) { }
    for (const [, v] of list) {
      const q = TTS.quality(v);
      const o = h('option', { value: v.voiceURI }, v.name + (q ? ` · ${q}` : ''));
      if (v.voiceURI === saved) o.selected = true;
      sel.append(o);
    }
    if (!list.length) sel.append(h('option', { value: '', disabled: true }, 'Nessuna voce per questa lingua'));
    const auto = TTS.pick(all, lang);
    sel.options[0].textContent = 'Automatica' + (auto ? ` (${auto.name})` : '');
  });
  sel.onchange = () => { try { sel.value ? localStorage.setItem('br_tts_voice', sel.value) : localStorage.removeItem('br_tts_voice'); } catch (e) { } TTS.stop(); };
  test.onclick = () => TTS.speak(lang.startsWith('it') ? 'Questa è la voce che leggerà i riassunti e le schede.' : 'This is the voice that will read summaries and cards.', null, lang);
  return h('div', null, h('div', { class: 'set-row' }, h('label', null, 'Voce'), h('div', { class: 'voice-pick' }, sel, test)), info);
}

/* ============================================================ TOOLTIP DELLE BARRE
   Durante il trascinamento mostra il valore che si sta per scegliere, sopra il dito. */
const RangeTip = {
  el: null, cur: null, hideT: 0,
  attach(input, fmt) {
    if (!input || input._tip) return; input._tip = fmt;
    const show = () => { clearTimeout(this.hideT); this.cur = input; this.update(); };
    const hide = () => { if (this.cur !== input) return; this.hideT = setTimeout(() => { if (this.el) this.el.classList.remove('on'); this.cur = null; }, 350); };
    input.addEventListener('pointerdown', show);
    input.addEventListener('touchstart', show, { passive: true });
    input.addEventListener('input', () => { if (this.cur !== input) show(); else this.update(); });
    ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'change', 'blur'].forEach(ev => input.addEventListener(ev, hide));
  },
  update() {
    const input = this.cur; if (!input) return;
    let txt = ''; try { txt = input._tip(Number(input.value), input); } catch (e) { txt = ''; }
    if (!txt) { if (this.el) this.el.classList.remove('on'); return; }
    if (!this.el) { this.el = h('div', { class: 'range-tip', 'aria-hidden': 'true' }); document.body.append(this.el); }
    this.el.textContent = txt; this.el.classList.add('on');
    const r = input.getBoundingClientRect(), min = Number(input.min || 0), max = Number(input.max || 100);
    const f = max > min ? (Number(input.value) - min) / (max - min) : 0, thumb = 24;
    const x = r.left + thumb / 2 + f * (r.width - thumb);
    const w = this.el.offsetWidth, vw = document.documentElement.clientWidth;
    this.el.style.left = Math.max(8, Math.min(vw - w - 8, x - w / 2)) + 'px';
    this.el.style.top = Math.max(8, r.top - this.el.offsetHeight - 40) + 'px'; // 40 px sopra la barra: il dito non lo copre
  },
};
/** Pagina e capitolo in un punto del libro (per la barra di avanzamento). */
function positionLabel(pct) {
  const R = Reader, L = R.book && R.book.locations;
  if (!L || !L.length()) return Math.round(pct * 100) + '%';
  const cfi = L.cfiFromPercentage(pct);
  let ch = null; try { ch = R.chapterAt(new ePub.CFI(cfi).spinePos); } catch (e) {}
  if (Foot.ratio == null && R.loc && R.loc.start.displayed) Foot.bookPages(R, R.loc.start.displayed);
  let pg = Math.round(pct * 100) + '%';
  if (Foot.ratio) {
    const total = Math.max(1, Math.round(L.length() * Foot.ratio));
    pg = 'pag. ' + Math.min(total, Math.max(1, Math.round(L.locationFromCfi(cfi) * Foot.ratio) + 1)) + ' di ' + total;
  }
  return (ch ? `Cap. ${ch} · ` : '') + pg;
}
/* =============================================================== TTS */
const TTS = {
  btn: null,
  // voci "divertenti" o di bassa qualità che iOS/macOS espongono anche per l'italiano: mai scelte in automatico
  BAD: /eloquence|speech\.synthesis\.voice\.|\b(Eddy|Flo|Grandma|Grandpa|Nonna|Nonno|Reed|Rocko|Sandy|Shelley|Albert|Bahh|Bells|Boing|Bubbles|Cellos|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Kathy|Ralph)\b/i,
  /** punteggio di qualità di una voce (più alto = migliore) */
  score(v) {
    const k = (v.voiceURI || '') + ' ' + v.name;
    if (this.BAD.test(k)) return -100;
    let s = 0;
    if (/premium/i.test(k)) s += 30;
    if (/siri/i.test(k)) s += 25;
    if (/enhanced|avanzat|natural|neural|online/i.test(k)) s += 20;
    if (v.default) s += 3;
    if (v.localService) s += 1;
    return s;
  },
  quality(v) { const k = (v.voiceURI || '') + ' ' + v.name; return /premium/i.test(k) ? 'Premium' : /siri/i.test(k) ? 'Siri' : /enhanced|avanzat|natural|neural/i.test(k) ? 'Avanzata' : this.BAD.test(k) ? 'effetto' : ''; },
  /** le voci si caricano in ritardo (soprattutto su iPhone): aspetta al massimo 1,5 s */
  voicesReady() {
    if (!('speechSynthesis' in window)) return Promise.resolve([]);
    const v = speechSynthesis.getVoices(); if (v.length) return Promise.resolve(v);
    return new Promise(res => {
      const done = () => res(speechSynthesis.getVoices());
      speechSynthesis.addEventListener('voiceschanged', done, { once: true });
      setTimeout(done, 1500);
    });
  },
  forLang(voices, lang) { const lg = (lang || 'it-IT').slice(0, 2).toLowerCase(); return voices.filter(v => v.lang && v.lang.replace('_', '-').toLowerCase().startsWith(lg)); },
  /** voce scelta dall'utente su questo dispositivo, altrimenti la migliore disponibile per la lingua */
  pick(voices, lang) {
    const list = this.forLang(voices, lang);
    let saved = null; try { saved = localStorage.getItem('br_tts_voice'); } catch (e) { }
    const chosen = saved && list.find(v => v.voiceURI === saved);
    if (chosen) return chosen;
    const best = list.map(v => [this.score(v), v]).sort((a, b) => b[0] - a[0])[0];
    return best && best[0] > -50 ? best[1] : null; // nessuna voce decente: decide il sistema
  },
  stop() { if ('speechSynthesis' in window) speechSynthesis.cancel(); if (this.btn) this.btn.replaceChildren(icon('volume'), ' Ascolta'); this.btn = null; },
  async speak(text, btn, lang) {
    if (!('speechSynthesis' in window)) return toast('Sintesi vocale non disponibile su questo dispositivo');
    if (btn && this.btn === btn) return this.stop();
    this.stop();
    const chunks = String(text).replace(/\s+/g, ' ').match(/[^.!?;:]+[.!?;:]*\s*/g) || [text];
    const parts = []; let cur = '';
    for (const c of chunks) { if ((cur + c).length > 220 && cur) { parts.push(cur); cur = ''; } cur += c; }
    if (cur.trim()) parts.push(cur);
    if (btn) { this.btn = btn; btn.replaceChildren(icon('player-stop'), ' Ferma'); }
    const voice = this.pick(await this.voicesReady(), lang);
    if (btn && this.btn !== btn) return; // fermato mentre si caricavano le voci
    parts.forEach((p, i) => {
      const u = new SpeechSynthesisUtterance(p);
      u.lang = voice ? voice.lang : (lang || 'it-IT'); u.rate = prefs.ttsRate || 1; if (voice) u.voice = voice;
      if (i === parts.length - 1) u.onend = () => { if (btn && this.btn === btn) this.stop(); };
      speechSynthesis.speak(u);
    });
  },
};

/* ======================================================= TEXT RENDER */
/** Testo semplice → HTML (paragrafi, **grassetto**, *corsivo*). */
function richText(text) {
  return String(text || '').split(/\n\s*\n/).map(p =>
    '<p>' + esc(p.trim()).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\*(.+?)\*/g, '<i>$1</i>').replace(/\n/g, '<br>') + '</p>'
  ).join('');
}
/** Rende cliccabili, dentro un elemento della UI, i nomi delle schede visibili. */
function linkifyEntities(root, excludeId) {
  const T = Reader.termIndex(); if (!T) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const txt = node.nodeValue; T.re.lastIndex = 0;
    let m, last = 0; const frag = document.createDocumentFragment(); let changed = false;
    while ((m = T.re.exec(txt))) {
      const id = T.map.get(unshy(m[1])); if (!id || id === excludeId) continue;
      frag.append(txt.slice(last, m.index));
      frag.append(h('a', { class: 'ent', href: '#', onclick: e => { e.preventDefault(); Panels.card(id, true); } }, m[1]));
      last = m.index + m[1].length; changed = true;
    }
    if (changed) { frag.append(txt.slice(last)); node.replaceWith(frag); }
  }
}

/* ============================================================ LIBRARY */
const Library = {
  async render() {
    const grid = $('#bookGrid'); grid.innerHTML = '';
    const books = (await DB.all('meta')).sort((a, b) => (b.lastOpenedAt || b.addedAt || '').localeCompare(a.lastOpenedAt || a.addedAt || ''));
    $('#emptyLib').hidden = books.length > 0;
    const localFiles = new Set();
    for (const b of books) if (await DB.get('files', b.id + ':epub')) localFiles.add(b.id);
    for (const b of books) {
      const total = b.chapterCount || 0;
      const cover = b.cover ? h('img', { src: b.cover, alt: '' })
        : h('div', { class: 'ph' }, h('span', null, b.title || 'Senza titolo'), h('small', null, b.author || ''));
      const el = h('div', { class: 'book' },
        h('button', { class: 'cover', onclick: () => Reader.open(b.id), 'aria-label': 'Apri ' + b.title },
          cover,
          !localFiles.has(b.id) ? h('span', { class: 'flag' }, icon('cloud-download'), ' da scaricare') : (b.hasCompanion ? h('span', { class: 'flag' }, icon('id'), ' schede') : null)),
        h('button', { class: 'more', onclick: e => { e.stopPropagation(); this.menu(b); }, 'aria-label': 'Opzioni' }, icon('dots')),
        h('div', { class: 't' }, b.title || 'Senza titolo'),
        h('div', { class: 'a' }, b.author || ''),
        h('div', { class: 'prog' }, h('i', { style: { width: Math.round((b.percent || 0) * 100) + '%' } })),
        h('div', { class: 'meta' }, h('span', null, Math.round((b.percent || 0) * 100) + '%'),
          h('span', null, b.readUpTo ? `letti: ${b.readUpTo}${total ? '/' + total : ''} cap.` : '')));
      grid.append(el);
    }
  },

  pickEpub() { const i = $('#fileEpub'); i.value = ''; i.onchange = () => i.files[0] && this.importEpub(i.files[0]); i.click(); },

  async importEpub(file) {
    if (!/\.epub$/i.test(file.name) && file.type !== 'application/epub+zip') { toast('Seleziona un file .epub'); return; }
    toast('Importo «' + file.name + '»…', 8000);
    try {
      const buf = await file.arrayBuffer();
      const zip = await JSZip.loadAsync(buf);
      if (zip.file('META-INF/encryption.xml')) {
        const enc = await zip.file('META-INF/encryption.xml').async('string');
        if (/EncryptedData/i.test(enc) && !/fonts?\//i.test(enc)) { toast('Questo EPUB sembra protetto da DRM e non può essere aperto.', 5000); return; }
      }
      const book = ePub(buf); await book.ready;
      const md = book.packaging.metadata || {};
      let cover = null;
      try { const u = await book.coverUrl(); if (u) cover = await thumbnail(u); } catch (e) { /* nessuna copertina */ }
      const toc = detectChapters(book).length;
      destroyLater(book);
      const id = uuid(); const t = nowISO();
      const meta = { id, title: (md.title || file.name.replace(/\.epub$/i, '')).trim(), author: (md.creator || '').trim(), cover,
        addedAt: t, updatedAt: t, lastOpenedAt: null, cfi: null, percent: 0, readUpTo: 0, bookmarks: [], highlights: [],
        hasCompanion: false, companionName: null, chapterCount: toc, audio: {}, dirty: true };
      await DB.put('files', new Blob([buf], { type: 'application/epub+zip' }), id + ':epub');
      await DB.put('meta', meta);
      toast('Libro aggiunto');
      this.render();
      Cloud.pushMeta(meta).then(ok => ok && this.render());
    } catch (e) { console.error(e); toast('Impossibile importare: ' + e.message, 5000); }
  },

  pickCompanion(meta, after) {
    const i = $('#fileCompanion'); i.value = ''; i.multiple = true;
    i.onchange = () => i.files.length && this.importCompanion(meta, [...i.files]).then(after);
    i.click();
  },
  /** Carica uno o più file del pacchetto (anche blocchi generati separatamente) e li unisce. */
  async importCompanion(meta, files) {
    files = (Array.isArray(files) ? files : [files]).slice().sort((x, y) => x.name.localeCompare(y.name, 'it', { numeric: true }));
    meta = (await DB.get('meta', meta.id)) || meta;
    try {
      const oldBlob = await DB.get('files', meta.id + ':companion');
      let mode = 'replace';
      if (oldBlob) {
        mode = await Dialog.open({ title: 'Pacchetto già presente',
          body: `Vuoi aggiungere ${files.length > 1 ? 'questi ' + files.length + ' file' : 'questo file'} a riassunti e schede già caricati (le parti con lo stesso capitolo o la stessa scheda vengono aggiornate), oppure sostituire tutto?`,
          buttons: [{ label: 'Annulla', value: null }, { label: 'Sostituisci tutto', value: 'replace' }, { label: 'Aggiungi e aggiorna', value: 'merge', cls: 'primary' }] });
        if (!mode) return;
      }
      let base = null, zip = null, entry = null;
      if (mode === 'merge') { const r = await Companion.loadRaw(oldBlob, meta.companionName); base = r.json; zip = r.zip; entry = r.entry; }
      const report = [];
      for (const f of files) {
        const r = await Companion.loadRaw(f, f.name).catch(e => { throw new Error(`«${f.name}»: ${e.message}`); });
        if (r.zip && !zip) { zip = r.zip; entry = r.entry; } // uno .zip porta con sé immagini/audio
        const j = r.json, nv = (j.entities || []).reduce((a, e) => a + ((e && e.versions) || []).length, 0);
        report.push(`${f.name}: ${(j.summaries || []).length} riassunti, ${(j.entities || []).length} schede, ${nv} versioni`);
        base = base ? Companion.mergeRaw(base, j) : Companion.mergeRaw({}, j);
      }
      const { data, warnings } = Companion.normalize(base); // verifica del risultato
      let blob, name;
      if (zip) { zip.file(entry || 'companion.json', JSON.stringify(base, null, 1)); blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' }); name = 'companion.zip'; }
      else { blob = new Blob([JSON.stringify(base, null, 1)], { type: 'application/json' }); name = 'companion.json'; }
      await DB.put('files', blob, meta.id + ':companion');
      if (meta.companionPath) Cloud.removeFiles([meta.companionPath]); // il nuovo avrà un percorso nuovo
      meta.hasCompanion = true; meta.companionName = name; meta.companionPath = null; meta.updatedAt = nowISO();
      if (data.chapters.length) meta.chapterCount = data.chapters.length;
      await DB.put('meta', meta);
      Cloud.pushMeta(meta);
      if (Reader.meta && Reader.meta.id === meta.id) await Reader.reloadCompanion(meta);
      this.render();
      this.companionReport(meta, data, warnings, report, mode);
      return meta;
    } catch (e) { console.error(e); Dialog.open({ title: 'Pacchetto non caricato', body: e.message, buttons: [{ label: 'Ok', value: true, cls: 'primary' }] }); }
  },
  /** Riepilogo: cosa c'è e cosa manca (utile quando si caricano i blocchi un po' alla volta). */
  companionReport(meta, data, warnings, report, mode) {
    const nCh = data.chapters.length || meta.chapterCount || 0;
    const ranges = nums => { const out = []; let a = null, p = null; for (const n of nums) { if (a == null) { a = p = n; continue; } if (n === p + 1) { p = n; continue; } out.push(a === p ? '' + a : a + '–' + p); a = p = n; } if (a != null) out.push(a === p ? '' + a : a + '–' + p); return out.join(', '); };
    const have = [...data.summaries.keys()].sort((a, b) => a - b);
    const missing = []; for (let i = 1; i <= nCh; i++) if (!data.summaries.has(i)) missing.push(i);
    const lastV = Math.max(0, ...data.entities.flatMap(e => e.versions.map(v => v.from)));
    const nv = data.entities.reduce((a, e) => a + e.versions.length, 0);
    const li = t => h('li', null, t);
    const body = h('div', null,
      h('p', null, h('b', null, mode === 'merge' ? 'Pacchetto aggiornato.' : 'Pacchetto caricato.'), ` Ora contiene ${data.summaries.size} riassunti e ${data.entities.length} schede (${nv} versioni).`),
      h('ul', { style: { paddingLeft: '18px', fontSize: '14px' } },
        li('Riassunti presenti: ' + (have.length ? 'capitoli ' + ranges(have) : 'nessuno')),
        missing.length && nCh ? li('Riassunti mancanti: capitoli ' + ranges(missing)) : null,
        li('Schede: informazioni fino al capitolo ' + (lastV || '—') + (nCh ? ' di ' + nCh : ''))),
      report.length > 1 ? h('details', null, h('summary', null, 'File caricati'), h('ul', { style: { paddingLeft: '18px', fontSize: '13px' } }, ...report.map(li))) : null,
      warnings.length ? h('details', null, h('summary', null, `Avvisi (${warnings.length})`), h('ul', { style: { paddingLeft: '18px', fontSize: '13px' } }, ...warnings.slice(0, 30).map(li))) : null);
    if (warnings.length) console.warn('Avvisi pacchetto:', warnings);
    Dialog.open({ title: 'Riassunti e schede', body, buttons: [{ label: 'Ok', value: true, cls: 'primary' }] });
  },
  async removeCompanion(meta) {
    if (!(await Dialog.confirm('Rimuovere il pacchetto?', 'Riassunti e schede di questo libro verranno rimossi. Il libro e i progressi restano.', 'Rimuovi', 'danger'))) return;
    await DB.del('files', meta.id + ':companion');
    if (meta.companionPath) Cloud.removeFiles([meta.companionPath]);
    meta.hasCompanion = false; meta.companionName = null; meta.companionPath = null; meta.updatedAt = nowISO();
    await DB.put('meta', meta); Cloud.pushMeta(meta);
    if (Reader.meta && Reader.meta.id === meta.id) await Reader.reloadCompanion(meta);
    this.render(); Sheet.close();
  },

  menu(b) {
    Sheet.open(b.title || 'Libro', body => {
      body.append(h('ul', { class: 'list' },
        h('li', null, h('button', { onclick: () => { Sheet.close(); Reader.open(b.id); } }, icon('book', 'lead'), h('span', { class: 'grow ttl' }, 'Apri'))),
        h('li', null, h('button', { onclick: () => this.pickCompanion(b, () => Sheet.close()) },
          icon('package', 'lead'), h('span', { class: 'grow' }, h('div', { class: 'ttl' }, (b.hasCompanion ? 'Aggiungi o sostituisci riassunti/schede' : 'Carica pacchetto riassunti/schede')),
            h('div', { class: 'sub' }, 'Uno o più file .json generati con l\'AI (anche a blocchi): l\'app li unisce')))),
        b.hasCompanion ? h('li', null, h('button', { onclick: () => this.removeCompanion(b) }, icon('package-off', 'lead'), h('span', { class: 'grow ttl' }, 'Rimuovi pacchetto'))) : null,
        h('li', null, h('button', { onclick: () => AudioLib.panel(b) },
          icon('headphones', 'lead'), h('span', { class: 'grow' }, h('div', { class: 'ttl' }, 'Audio dei capitoli e dei riassunti'), h('div', { class: 'sub' }, Object.keys(b.audio || {}).length ? Object.keys(b.audio).length + ' audio caricati' : 'Carica (anche WAV), elimina, testi per la sintesi vocale')))),
        h('li', null, h('button', { onclick: () => AITools.show(b) },
          icon('sparkles', 'lead'), h('span', { class: 'grow' }, h('div', { class: 'ttl' }, 'Strumenti per generare il pacchetto con l\'AI'), h('div', { class: 'sub' }, 'Elenco capitoli, prompt pronto e testo diviso per capitoli')))),
        h('li', null, h('button', { onclick: () => this.del(b) }, icon('trash', 'lead danger'), h('span', { class: 'grow ttl', style: { color: '#c0392b' } }, 'Elimina libro')))));
    });
  },
  async del(b) {
    if (!(await Dialog.confirm('Eliminare il libro?', `«${b.title}» verrà eliminato da tutti i tuoi dispositivi, insieme a progressi, segni e pacchetto. Non si può annullare.`, 'Elimina', 'danger'))) return;
    await this.purgeLocal(b.id);
    Cloud.deleteBook(b); Sheet.close(); this.render(); toast('Libro eliminato');
  },
  /** toglie dal dispositivo tutto ciò che riguarda un libro: dati, EPUB, pacchetto, audio, posizioni calcolate */
  /** all'avvio: toglie dal dispositivo i file di libri che non ci sono più (eliminati con versioni precedenti dell'app) */
  async purgeOrphans() {
    try {
      const ids = new Set((await DB.all('meta')).map(m => m.id));
      let n = 0;
      for (const store of ['files', 'kv']) for (const k of await DB.keys(store)) {
        const id = String(k).split(':')[0];
        if (id && !ids.has(id)) { await DB.del(store, k); n++; }
      }
      if (n) console.info(`pulizia: eliminati ${n} file di libri non più presenti`);
    } catch (e) { console.warn('pulizia', e); }
  },
  async purgeLocal(id) {
    await DB.del('meta', id);
    await DB.delPrefix('files', id + ':');
    await DB.delPrefix('kv', id + ':');
    try { AudioLib.forgetBook && AudioLib.forgetBook(id); } catch (e) { }
  },
};

/** chiude un libro aperto "al volo" quando epub.js ha finito i lavori in background */
function destroyLater(book) { setTimeout(() => { try { book.destroy(); } catch (e) { } }, 5000); }

async function thumbnail(url) {
  const img = new Image(); img.src = url; await img.decode();
  const w = 300, hgt = Math.round(w * img.naturalHeight / img.naturalWidth);
  const c = document.createElement('canvas'); c.width = w; c.height = hgt;
  c.getContext('2d').drawImage(img, 0, 0, w, hgt);
  return c.toDataURL('image/jpeg', 0.72);
}

/* ============================================================ GESTI */
/* Tocco breve = tap; trascinamento orizzontale = la pagina segue il dito e, al rilascio,
   scivola via mentre entra la successiva. Funziona allo stesso modo nel testo e nei margini. */
const Debug = {
  on: localStorage.getItem('br_debug') === '1', lines: [],
  log(...a) {
    if (!this.on) return;
    let el = $('#dbg');
    if (!el) { el = h('pre', { id: 'dbg', style: { position: 'fixed', left: '4px', right: '4px', top: 'calc(env(safe-area-inset-top) + 4px)', zIndex: 99, margin: 0, padding: '6px 8px', background: 'rgba(0,0,0,.78)', color: '#7f7', font: '11px/1.35 ui-monospace,Menlo,monospace', borderRadius: '8px', pointerEvents: 'none', whiteSpace: 'pre-wrap' } }); document.body.append(el); }
    const t = new Date(); this.lines.push(`${String(t.getSeconds()).padStart(2, '0')}.${String(t.getMilliseconds()).padStart(3, '0')} ` + a.join(' '));
    this.lines = this.lines.slice(-9); el.textContent = this.lines.join('\n');
  },
  set(v) { this.on = v; localStorage.setItem('br_debug', v ? '1' : '0'); if (!v) { const el = $('#dbg'); if (el) el.remove(); this.lines = []; } else this.log('diagnostica attiva', navigator.userAgent.replace(/.*(iPhone OS [\d_]+|Android [\d.]+|Mac OS X [\d_]+|Windows NT [\d.]+).*/, '$1')); },
};

const Gesture = {
  s: null, lastTouch: 0, anim: false,
  recentTouch() { return Date.now() - this.lastTouch < 800; },
  viewer() { return $('#viewer'); },
  attach(el, { toScreenX, onTap, selection, skip, name }) {
    el.addEventListener('touchstart', e => {
      this.lastTouch = Date.now();
      Debug.log(`${name || '?'} touchstart x=${Math.round(e.changedTouches[0].clientX)} y=${Math.round(e.changedTouches[0].clientY)} dita=${e.touches.length}`);
      if (e.touches.length > 1 || (skip && skip(e.target))) { this.s = null; return; }
      const t = e.changedTouches[0];
      this.s = { x: t.clientX, y: t.clientY, t: Date.now(), mode: null, dx: 0, target: e.target, toScreenX, onTap, selection, name };
    }, { passive: true });
    el.addEventListener('touchmove', e => this.move(e), { passive: false });
    el.addEventListener('touchend', e => this.end(e), { passive: false });
    el.addEventListener('touchcancel', () => { Debug.log(`${name || '?'} touchcancel`); this.cancel(); }, { passive: true });
  },
  move(e) {
    const s = this.s; if (!s) return;
    const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (!s.mode) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      const sel = s.selection && s.selection();
      s.mode = (prefs.flow === 'paginated' && !this.anim && Math.abs(dx) > Math.abs(dy) * 1.2 && (!sel || sel.isCollapsed) && Date.now() - s.t < 700) ? 'swipe' : 'other';
      Debug.log(`${s.name} gesto: ${s.mode} dx=${Math.round(dx)} dy=${Math.round(dy)}`);
    }
    if (s.mode === 'swipe') {
      e.preventDefault(); // niente scorrimento nativo: la pagina segue il dito
      s.dx = dx;
      if (prefs.pageAnim !== false) { const v = this.viewer(); v.style.transition = 'none'; v.style.transform = `translateX(${dx}px)`; }
    }
  },
  end(e) {
    const s = this.s; this.s = null; if (!s) { Debug.log('touchend senza touchstart'); return; }
    this.lastTouch = Date.now();
    Debug.log(`${s.name} touchend modo=${s.mode || 'tap'} durata=${Date.now() - s.t}ms dx=${Math.round(s.dx)}`);
    if (s.mode === 'swipe') {
      e.preventDefault();
      const speed = Math.abs(s.dx) / Math.max(1, Date.now() - s.t);
      if (Math.abs(s.dx) > $('#reader').clientWidth * 0.15 || (speed > 0.4 && Math.abs(s.dx) > 30)) { Player.userNav(); this.turn(s.dx < 0 ? 1 : -1); }
      else this.snapBack();
      return;
    }
    if (!s.mode && Date.now() - s.t < 450) {
      const t = e.changedTouches[0];
      const handled = s.onTap(t.clientX, t.clientY, s.target);
      Debug.log(`${s.name} tap gestito=${handled}`);
      if (handled) e.preventDefault(); // evita il clic "fantasma" successivo
    }
  },
  cancel() { if (this.s && this.s.mode === 'swipe') this.snapBack(); this.s = null; },
  snapBack() { const v = this.viewer(); v.style.transition = 'transform .18s ease-out'; v.style.transform = 'translateX(0)'; },
  async turn(dir) {
    const r = Reader.rendition; if (!r) return;
    const loc = Reader.loc;
    if (loc && ((dir > 0 && loc.atEnd) || (dir < 0 && loc.atStart))) { this.snapBack(); return; }
    if (this.anim) return;
    if (prefs.flow !== 'paginated' || prefs.pageAnim === false) { this.viewer().style.transform = ''; return dir > 0 ? r.next() : r.prev(); }
    this.anim = true;
    const v = this.viewer(), W = $('#reader').clientWidth;
    try {
      v.style.transition = 'transform .15s ease-in'; v.style.transform = `translateX(${-dir * W}px)`;
      await sleep(155);
      v.style.transition = 'none';
      await (dir > 0 ? r.next() : r.prev());
      v.style.transform = `translateX(${dir * W * 0.5}px)`; void v.offsetWidth;
      v.style.transition = 'transform .2s ease-out'; v.style.transform = 'translateX(0)';
      await sleep(205);
    } catch (e) { console.warn(e); }
    v.style.transition = ''; v.style.transform = ''; this.anim = false;
  },
};

/* ============================================================ READER */
const Reader = {
  meta: null, book: null, rendition: null, comp: null, chapters: [], loc: null,
  curChapter: 0, endDismissed: null, ready: false, _terms: null, selection: null,

  async open(id) {
    let meta = await DB.get('meta', id);
    if (!meta) return;
    let blob = await DB.get('files', id + ':epub');
    if (!blob) {
      if (!Cloud.user || !meta.epubPath) { toast('Il file del libro non è su questo dispositivo. Accedi per scaricarlo.', 4000); return; }
      toast('Scarico il libro…', 20000);
      try { blob = await Cloud.download(meta.epubPath); await DB.put('files', blob, id + ':epub'); }
      catch (e) { toast('Download non riuscito: ' + e.message, 4000); return; }
    }
    meta = await Cloud.pullOne(meta);
    meta.lastOpenedAt = nowISO();
    this.meta = meta; await DB.put('meta', meta);

    $('#library').hidden = true; $('#reader').hidden = false; $('#reader').classList.remove('chrome');
    $('#barTitle').textContent = meta.title; $('#runHead').textContent = ''; $('#footLeft').textContent = ''; $('#footMid').textContent = ''; $('#footRight').textContent = '';
    this.ready = false; this.closing = false; this.curChapter = 0; this.endDismissed = null; this._terms = null;

    this.book = ePub(await blob.arrayBuffer());
    this.book.spine.hooks.content.register(doc => { stripScripts(doc); Hyph.apply(doc); });
    await this.book.ready;
    await Hyph.prepare((this.book.packaging.metadata || {}).language);
    await this.reloadCompanion(meta, true);
    this.buildChapters();
    if (meta.chapterCount !== this.chapters.length) { meta.chapterCount = this.chapters.length; DB.put('meta', meta); }
    this.holdPos = Date.now() + 3000;
    await this.render(meta.cfi);
    this.ready = true;
    this.loadLocations();
    history.pushState({ reader: id }, '');
    try { localStorage.setItem('br_last_open', id); } catch (e) {} // alla prossima apertura si riparte da qui
  },

  async reloadCompanion(meta, silent) {
    Companion.dispose(this.comp); this.comp = null; this._terms = null;
    // se su un altro dispositivo il pacchetto è stato sostituito, qui si scarica quello nuovo
    const { blob, replaced } = await Cloud.cached(meta, 'companion', meta.companionPath);
    if (replaced) toast('Riassunti e schede aggiornati dall\'altro dispositivo', 3000);
    if (blob) {
      try { this.comp = await Companion.load(blob, meta.companionName); }
      catch (e) { toast('Pacchetto non leggibile: ' + e.message, 5000); }
    }
    if (!silent && this.book) { this.buildChapters(); this.refreshTerms(); this.updateBars(); }
  },

  /** Capitoli: dal pacchetto se li definisce, altrimenti dall'indice dell'EPUB. */
  buildChapters() {
    const spine = this.book.spine;
    const all = flattenToc(this.book.navigation ? this.book.navigation.toc : []);
    let list;
    this.chapterSource = 'auto';
    if (this.comp && this.comp.data.chapters.length) {
      const auto = detectChapters(this.book);
      list = this.comp.data.chapters.map((c, i) => ({ n: c.n, title: c.title || (auto[i] && auto[i].title) || ('Capitolo ' + c.n), href: c.href || (auto[i] && auto[i].href) || '' }));
      this.chapterSource = 'companion';
    } else if (this.meta && Array.isArray(this.meta.chapterSel) && this.meta.chapterSel.length) {
      list = this.meta.chapterSel.map((href, i) => { const t = all.find(x => x.href === href); return { n: i + 1, title: t ? t.label : href, href }; });
      this.chapterSource = 'manual';
    } else list = detectChapters(this.book);
    for (const c of list) c.spine = spineIndexOf(this.book, c.href);
    // un capitolo finisce dove inizia il capitolo successivo o un'altra voce dell'indice (es. note, appendici)
    const starts = [...new Set([...list.map(c => c.spine), ...all.map(t => spineIndexOf(this.book, t.href))].filter(i => i >= 0))].sort((a, b) => a - b);
    const lastLinear = spine.spineItems.reduce((m, it) => (it.linear !== false && it.linear !== 'no' ? it.index : m), spine.spineItems.length - 1);
    for (const c of list) {
      if (c.spine < 0) { c.last = -1; continue; }
      const next = starts.find(i => i > c.spine);
      c.last = next != null ? next - 1 : lastLinear;
    }
    if (list.some(c => c.spine < 0)) console.warn('Capitoli non trovati nell\'EPUB:', list.filter(c => c.spine < 0));
    this.chapters = list;
  },
  chapterAt(spineIndex) {
    let cur = 0;
    for (const c of this.chapters) if (c.spine >= 0 && c.spine <= spineIndex) cur = c.n;
    return cur;
  },
  chapter(n) { return this.chapters.find(c => c.n === n); },
  get maxChapter() { return this.chapters.length ? this.chapters[this.chapters.length - 1].n : 0; },

  async render(cfi) {
    if (this.rendition) { try { this.rendition.destroy(); } catch (e) { } }
    $('#viewer').innerHTML = '';
    const r = this.book.renderTo('viewer', {
      width: '100%', height: '100%',
      // due pagine affiancate quando c'è spazio (da 800 px: computer, tablet, telefono in orizzontale)
      spread: prefs.spread === false ? 'none' : 'auto', minSpreadWidth: 800,
      // Safari esegue i gestori di tocco/selezione dell'app solo se il riquadro consente gli script;
      // gli script del libro vengono comunque rimossi da stripScripts.
      allowScriptedContent: true,
      flow: prefs.flow === 'scrolled' ? 'scrolled-doc' : 'paginated',
    });
    this.rendition = r;
    r.hooks.content.register(contents => this.onContent(contents));
    r.on('relocated', loc => this.onRelocated(loc));
    r.on('selected', (cfiRange, contents) => this.onSelected(cfiRange, contents));
    r.on('keyup', e => this.onKey(e));
    try { await r.display(cfi || undefined); } catch (e) { console.warn('cfi non valido', e); await r.display(); }
    this.drawHighlights();
  },
  reRender() { if (this.rendition && this.loc) { this.holdPos = Date.now() + 2000; this.render(this.loc.start.cfi); } },

  /** Ogni volta che un capitolo viene caricato nell'iframe. */
  onContent(contents) {
    const doc = contents.document;
    const style = doc.createElement('style'); style.id = 'br-user'; doc.head.append(style);
    this.styleContent(contents);
    this.applyTerms(contents);

    // Su iPhone il "clic" sul testo spesso non arriva: i tocchi si gestiscono direttamente.
    const frameX = x => contents.window.frameElement.getBoundingClientRect().left + x;
    const onTap = (x, y, target) => {
      if (target && target.closest && target.closest('a[href]')) return false; // i link del libro funzionano come sempre
      const sel = doc.getSelection(); if (sel && !sel.isCollapsed) return true;
      if (!$('#selBar').hidden) { this.hideSelBar(); return true; }
      const id = this.termAt(contents, x, y);
      Debug.log(`testo: termine=${id || '—'} xSchermo=${Math.round(frameX(x))}`);
      if (id) { Panels.card(id); return true; }
      this.tapAt(frameX(x)); return true;
    };
    Gesture.attach(doc, { toScreenX: frameX, onTap, selection: () => doc.getSelection(), name: 'testo' });
    doc.addEventListener('click', e => { // mouse (computer)
      Debug.log(`testo click x=${Math.round(e.clientX)} (dopo tocco: ${Gesture.recentTouch()})`);
      if (Gesture.recentTouch()) return;
      onTap(e.clientX, e.clientY, e.target);
    });
  },
  /** Tocco: zona sinistra = indietro, destra = avanti, centro = mostra/nasconde i comandi. */
  tapAt(x) {
    // zone calcolate sulla colonna dell'app (su desktop è larga al massimo 1280 px ed è centrata)
    // fascia per girare pagina: 28% sul telefono, ma mai più di 120 px (sugli schermi larghi resta sul bordo)
    const r = $('#reader').getBoundingClientRect(), W = r.width, Z = Math.min(W * 0.28, 120); x -= r.left;
    Debug.log(`zona: ${x < Z ? 'sinistra' : x > W - Z ? 'destra' : 'centro'} (x=${Math.round(x)} di ${Math.round(W)})`);
    // menu dell'ingranaggio aperto: il tocco lo chiude e basta
    if (ReaderMenu.isOpen() || Date.now() - ReaderMenu.closedAt < 450) { ReaderMenu.close(); return; }
    if (!$('#selBar').hidden) { this.hideSelBar(); return; }
    if ($('#reader').classList.contains('chrome')) { this.toggleChrome(false); return; }
    if (prefs.flow === 'paginated') { if (x < Z) return this.prev(); if (x > W - Z) return this.next(); }
    this.toggleChrome(true);
  },
  /** Allineamento: giustificato ↔ a sinistra solo per il testo normale; centrato e a destra restano dell'editore. */
  alignContent(contents) {
    const doc = contents.document, win = contents.window;
    if (!doc || !doc.body) return;
    // la sillabazione richiede la lingua del testo: se il capitolo non la dichiara, si usa quella del libro
    const html = doc.documentElement;
    if (!html.getAttribute('lang') && !html.getAttribute('xml:lang')) {
      const md = (this.book && this.book.packaging && this.book.packaging.metadata) || {};
      html.setAttribute('lang', (md.language || 'it').split(/[ ,;]/)[0]);
    }
    doc.querySelectorAll('[data-br-align]').forEach(el => { el.style.removeProperty('text-align'); el.removeAttribute('data-br-align'); });
    const want = prefs.justify ? 'justify' : 'left';
    const els = [doc.body, ...doc.body.querySelectorAll('p, div, li, blockquote, dd, dt, section, article')];
    for (const el of els) {
      const a = win.getComputedStyle(el).textAlign;
      const change = prefs.justify ? (a === 'left' || a === 'start') : a === 'justify';
      if (change) { el.style.setProperty('text-align', want, 'important'); el.setAttribute('data-br-align', ''); }
    }
  },
  styleContent(contents) {
    const st = contents.document.getElementById('br-user'); if (!st) return;
    const auto = prefs.theme === 'auto';
    const th = auto ? THEMES.light : THEMES[themeKey()], dk = THEMES.dark, font = FONTS[prefs.font].css;
    st.textContent = `
      /* stesso color-scheme della pagina dell'app: se diverso, con il sistema in modalità scura il browser dipinge la pagina del libro di bianco */
      :root { color-scheme: light dark !important; }
      html, body { background: transparent !important; color: ${th.fg} !important; }
      body { font-size: ${prefs.fontSize}% !important; -webkit-text-size-adjust: 100%; }
      body *:not(a) { color: inherit !important; background-color: transparent !important; }
      a, a * { color: ${th.link} !important; }
      p, li, blockquote, dd, dt, div { line-height: ${prefs.lineHeight} !important; }
      p, li, blockquote, dd { font-size: 1em !important; }
      p, li, blockquote, dd { -webkit-hyphens: ${Hyph.fn ? 'manual' : 'auto'}; hyphens: ${Hyph.fn ? 'manual' : 'auto'}; }
      ${font ? `body, p, div, span, li, blockquote, h1, h2, h3, h4, h5, h6, em, strong, i, b { font-family: ${font} !important; }` : ''}
      img, svg { max-width: 100% !important; height: auto; }
      html, body { touch-action: pan-y; -webkit-tap-highlight-color: transparent; }
      @media (hover: none) { body { cursor: pointer; } }
      ::highlight(brterm) { background-color: ${prefs.highlightTerms ? th.hl : 'transparent'}; }
      ${auto ? `@media (prefers-color-scheme: dark) {
        html, body { color: ${dk.fg} !important; }
        a, a * { color: ${dk.link} !important; }
        ::highlight(brterm) { background-color: ${prefs.highlightTerms ? dk.hl : 'transparent'}; }
      }` : ''}
    `;
    this.scheduleAlign(contents);
  },
  /** Su Safari il foglio di stile del libro può arrivare dopo: il controllo dell'allineamento si ripete. */
  scheduleAlign(contents) {
    const run = () => { try { if (contents.document && contents.document.body) this.alignContent(contents); } catch (e) { } };
    run();
    const doc = contents.document; if (!doc) return;
    doc.querySelectorAll('link[rel~="stylesheet"], style').forEach(l => l.addEventListener('load', run, { once: true }));
    if (contents.window) contents.window.addEventListener('load', run, { once: true });
    if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(run).catch(() => {});
    [120, 500, 1200, 2500].forEach(ms => setTimeout(run, ms));
  },

  /* ----- termini cliccabili: evidenziati senza modificare il testo del libro ----- */
  termIndex() {
    if (this._terms !== null) return this._terms;
    if (!this.comp || !this.meta) return (this._terms = false);
    const R = this.meta.readUpTo, items = [];
    const data = this.comp.data;
    for (const e of data.entities) {
      if (!e.match || !Companion.shown(e, R)) continue;
      // una scheda confluita in un'altra: i suoi nomi portano alla scheda in cui è confluita
      const id = Companion.mergedInto(e, R) ? Companion.resolve(data, e.id, R) : e.id;
      if (id !== e.id && !Companion.visible(data.byId.get(id), R)) continue;
      for (const n of Companion.names(e, R)) {
        if (n.match === false || n.text.length < 2) continue;
        items.push({ text: n.text, id });
        // "orchi" vale anche come "Orchi" a inizio frase (non il contrario: "Conca" ≠ "conca")
        if (/^\p{Ll}/u.test(n.text)) items.push({ text: n.text.charAt(0).toUpperCase() + n.text.slice(1), id, variant: true });
      }
    }
    if (!items.length) return (this._terms = false);
    items.sort((a, b) => b.text.length - a.text.length);
    const map = new Map();
    for (const it of items) if (!it.variant && !map.has(it.text)) map.set(it.text, it.id);
    for (const it of items) if (it.variant && !map.has(it.text)) map.set(it.text, it.id); // le varianti non scavalcano i nomi veri
    const pat = k => [...k].map(reEsc).join('\\u00AD?'); // il nome si riconosce anche se contiene trattini invisibili
    const re = new RegExp('(?<![\\p{L}\\p{N}])(' + [...map.keys()].map(pat).join('|') + ')(?![\\p{L}\\p{N}])', 'gu');
    return (this._terms = { re, map });
  },
  applyTerms(contents) {
    contents._brRanges = [];
    const win = contents.window, doc = contents.document;
    const T = this.termIndex();
    if (T && doc.body) {
      const walker = doc.createTreeWalker(doc.body, win.NodeFilter.SHOW_TEXT, {
        acceptNode: n => (n.parentNode && /^(SCRIPT|STYLE)$/.test(n.parentNode.nodeName) ? 2 : 1),
      });
      let node;
      while ((node = walker.nextNode())) {
        const txt = node.nodeValue; if (!txt || txt.length < 2) continue;
        T.re.lastIndex = 0; let m;
        while ((m = T.re.exec(txt))) {
          const rg = doc.createRange(); rg.setStart(node, m.index); rg.setEnd(node, m.index + m[1].length);
          contents._brRanges.push({ range: rg, id: T.map.get(unshy(m[1])) });
        }
      }
    }
    if (win.CSS && win.CSS.highlights && win.Highlight) {
      if (contents._brRanges.length) win.CSS.highlights.set('brterm', new win.Highlight(...contents._brRanges.map(r => r.range)));
      else win.CSS.highlights.delete('brterm');
    }
  },
  termAt(contents, x, y) {
    const list = contents._brRanges; if (!list || !list.length) return null;
    const doc = contents.document; let node, off;
    if (doc.caretPositionFromPoint) { const p = doc.caretPositionFromPoint(x, y); if (!p) return null; node = p.offsetNode; off = p.offset; }
    else if (doc.caretRangeFromPoint) { const r = doc.caretRangeFromPoint(x, y); if (!r) return null; node = r.startContainer; off = r.startOffset; }
    else return null;
    for (const t of list) {
      if (t.range.startContainer !== node) continue;
      if (off >= t.range.startOffset && off < t.range.endOffset) return t.id;
      // tocco sull'ultima lettera: il cursore cade dopo
      if (off === t.range.endOffset) {
        const rects = t.range.getClientRects();
        for (const rc of rects) if (x >= rc.left - 2 && x <= rc.right + 2 && y >= rc.top - 2 && y <= rc.bottom + 2) return t.id;
      }
    }
    return null;
  },
  refreshTerms() {
    this._terms = null;
    if (!this.rendition) return;
    for (const c of this.rendition.getContents()) { this.styleContent(c); this.applyTerms(c); }
  },

  /* ----- navigazione ----- */
  next() { Player.userNav(); return Gesture.turn(1); },
  prev() { Player.userNav(); return Gesture.turn(-1); },
  onKey(e) {
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') this.next();
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') this.prev();
  },
  toggleChrome(on) { $('#reader').classList.toggle('chrome', on); if (!on) { this.hideSelBar(); ReaderMenu.close(); } Player.refresh(); },
  goTo(target) { Player.userNav(); Sheet.close(); this.toggleChrome(false); return this.rendition.display(target); },

  onRelocated(loc) {
    this.loc = loc;
    const c = this.chapterAt(loc.start.index);
    if (c !== this.curChapter) { this.curChapter = c; this.endDismissed = null; }
    this.updateBars();
    this.saveLocal(); this.saveCloud();
    Player.onRelocated(loc);
    if (!this.ready) return;
    this.checkGate();
    this.checkChapterEnd(loc);
  },
  updateBars() {
    if (!this.loc) return;
    const ch = this.chapter(this.curChapter);
    $('#runHead').textContent = ch ? ch.title : this.meta.title;
    const pct = this.percent();
    const disp = this.loc.start.displayed || {};
    Foot.render(this, pct, disp);
    if (pct != null) $('#progressSlider').value = Math.round(pct * 1000);
    const bm = !!this.bookmarkHere(), rb = $('#bmRibbon');
    rb.classList.toggle('on', bm); rb.setAttribute('aria-label', bm ? 'Rimuovi segnalibro' : 'Aggiungi segnalibro');
  },
  percent() {
    const L = this.book && this.book.locations;
    if (L && L.length() && this.loc) return L.percentageFromCfi(this.loc.start.cfi);
    return null;
  },
  async loadLocations() {
    const key = this.meta.id + ':loc2', book = this.book;
    const cached = await DB.get('kv', key);
    if (cached) book.locations.load(cached);
    else { await sleep(800); if (book !== this.book) return; await book.locations.generate(1400); if (book !== this.book) return; DB.put('kv', book.locations.save(), key); }
    this.updateBars(); this.saveLocal();
  },
  saveLocal: debounce(function () {
    const R = Reader; if (!R.meta || !R.loc) return;
    const cfi = R.loc.start.cfi, p = R.percent();
    if (cfi === R.meta.cfi) { if (p != null && R.meta.percent !== p) { R.meta.percent = p; DB.put('meta', R.meta); } return; }
    R.meta.cfi = cfi; if (p != null) R.meta.percent = p;
    // gli spostamenti fatti dall'app (apertura, posizione arrivata da un altro dispositivo) non contano come lettura su questo dispositivo
    if (Date.now() > (R.holdPos || 0)) { R.meta.posAt = nowISO(); R.meta.updatedAt = R.meta.posAt; R.meta.dirty = true; }
    DB.put('meta', R.meta);
  }, 600),
  holdPos: 0,
  /** posizione più recente letta su un altro dispositivo */
  jumpRemote(cfi) {
    if (this.closing || !this.rendition || !cfi || (this.loc && this.loc.start.cfi === cfi)) return;
    this.holdPos = Date.now() + 3000;
    this.rendition.display(cfi).then(() => toast('Posizione aggiornata dall\'altro dispositivo', 2500)).catch(() => {});
  },
  /** ridisegna evidenziazioni e linguetta dopo un'unione con il cloud */
  refreshMarks() {
    if (this.closing || !this.rendition || !this.meta) return;
    try { for (const k of Object.keys(this.rendition.annotations._annotations || {})) { const a = this.rendition.annotations._annotations[k]; if (a.type === 'highlight') this.rendition.annotations.remove(a.cfiRange, 'highlight'); } } catch (e) { }
    this.drawHighlights(); this.updateBars();
    if (Sheet.isOpen() && /Segnalibri|Evidenziazione/.test($('#sheetTitle') ? $('#sheetTitle').textContent : '')) Sheet.refresh();
  },
  /** libro aperto: riprende dal cloud posizione, segni e note più recenti */
  async syncRemote() {
    const m = this.meta; if (!m || !Cloud.user || !navigator.onLine) return;
    try {
      const { data } = await Cloud.sb.from('books').select('*').eq('id', m.id).maybeSingle();
      if (!data || this.meta !== m) return;
      const bm = Marks.merge(m.bookmarks, data.bookmarks), hl = Marks.merge(m.highlights, data.highlights);
      const marksChanged = !Marks.same(bm, m.bookmarks) || !Marks.same(hl, m.highlights);
      m.bookmarks = bm; m.highlights = hl;
      const remoteAt = new Date(data.updated_at);
      if (remoteAt > new Date(m.updatedAt) && !m.dirty) { // altri campi (capitoli letti, audio…) più recenti altrove
        const keep = { cfi: m.cfi, percent: m.percent, posAt: m.posAt }, oldComp = m.companionPath;
        Object.assign(m, Cloud.fromRow(data, m), keep);
        if (m.companionPath && m.companionPath !== oldComp) { await this.reloadCompanion(m); if (Sheet.isOpen()) Sheet.refresh(); }
      }
      if (data.cfi && data.cfi !== m.cfi && remoteAt > new Date(m.posAt || 0)) {
        m.cfi = data.cfi; m.percent = data.percent || 0; m.posAt = data.updated_at; this.jumpRemote(data.cfi);
      }
      await DB.put('meta', m);
      if (marksChanged) this.refreshMarks();
      if (!Marks.same(bm, data.bookmarks || []) || !Marks.same(hl, data.highlights || [])) Cloud.pushMeta(m); // qui ci sono segni che l'altro non ha
      this.updateBars();
    } catch (e) { console.warn('syncRemote', e); }
  },
  saveCloud: debounce(function () { if (Reader.meta) Cloud.pushMeta(Reader.meta); }, 8000),
  async persist() { this.saveLocal.flush(); await sleep(30); if (this.meta) await Cloud.pushMeta(this.meta); },

  async close() {
    this.closing = true;
    TTS.stop(); Sheet.close(); this.hideSelBar(); $('#chapterEnd').hidden = true;
    await Player.stop();
    await this.persist();
    if (this.rendition) try { this.rendition.destroy(); } catch (e) { }
    if (this.book) try { this.book.destroy(); } catch (e) { }
    Companion.dispose(this.comp);
    for (const u of AudioLib.urls.values()) URL.revokeObjectURL(u); AudioLib.urls.clear(); TextMap.reset();
    this.rendition = this.book = this.comp = this.meta = this.loc = null; this._terms = null;
    $('#reader').hidden = true; $('#library').hidden = false;
    try { localStorage.removeItem('br_last_open'); } catch (e) {} // tornati in libreria: la prossima volta si apre la libreria
    Library.render();
  },

  /* ----- capitoli letti (regola: sempre consecutivi da 1 a readUpTo) ----- */
  rangeLabel(a, b) { return a === b ? `il capitolo ${a}` : `i capitoli da ${a} a ${b}`; },
  async checkGate() {
    const c = this.curChapter, R = this.meta.readUpTo;
    if (c < 2 || c - 1 <= R || Dialog.isOpen()) return;
    if (this.meta.gateDismissed === c) return;
    const from = R + 1, to = c - 1;
    const prev = this.chapter(to);
    const text = from === to
      ? `Hai finito il capitolo ${to}${prev ? ' «' + prev.title + '»' : ''}? Confermando si sbloccano il suo riassunto e gli aggiornamenti delle schede.`
      : `Sei passato al capitolo ${c}. Vuoi segnare come letti ${this.rangeLabel(from, to)}?`;
    const ok = await Dialog.confirm(from === to ? 'Capitolo finito?' : 'Segnare come letti?', text);
    if (ok) await this.setReadUpTo(to);
    else { this.meta.gateDismissed = c; DB.put('meta', this.meta); }
  },
  checkChapterEnd(loc) {
    const box = $('#chapterEnd');
    const c = this.curChapter, ch = this.chapter(c), R = this.meta.readUpTo;
    let atEnd = false;
    if (ch && c > R && ch.last >= 0 && loc.end.index === ch.last) {
      const d = loc.end.displayed || {};
      atEnd = loc.atEnd || (prefs.flow === 'paginated' ? d.page >= d.total : (d.total ? d.page >= d.total : false));
    }
    if (!atEnd || this.endDismissed === c) { box.hidden = true; return; }
    $('#chapterEndText').innerHTML = (R + 1 === c)
      ? `<b>Fine del capitolo ${c}.</b> L'hai finito? Confermando si sbloccano riassunto e aggiornamenti delle schede.`
      : `<b>Fine del capitolo ${c}.</b> Segnare come letti ${this.rangeLabel(R + 1, c)}?`;
    box.hidden = false;
    $('#chapterEndYes').onclick = async () => { box.hidden = true; await this.setReadUpTo(c); };
    $('#chapterEndNo').onclick = () => { box.hidden = true; this.endDismissed = c; };
  },
  async setReadUpTo(n) {
    const old = this.meta.readUpTo;
    n = Math.max(0, Math.min(n, this.maxChapter || n));
    if (n === old) return;
    // inizio dell'ultimo gruppo di capitoli segnati come letti (serve al filtro «nuove» delle schede)
    this.meta.prevReadUpTo = n > old ? old : Math.min(Companion.since(this.meta), n);
    this.meta.readUpTo = n; this.meta.gateDismissed = null; this.meta.updatedAt = nowISO();
    await DB.put('meta', this.meta); Cloud.pushMeta(this.meta);
    this.refreshTerms();
    if (n > old && this.comp) {
      const sums = [...this.comp.data.summaries.keys()].filter(k => k > old && k <= n).length;
      const ents = this.comp.data.entities.filter(e => e.versions.some(v => v.from > old && v.from <= n) || (e.first > old && e.first <= n)).length;
      const parts = []; if (sums) parts.push(sums === 1 ? '1 riassunto' : sums + ' riassunti'); if (ents) parts.push(ents === 1 ? '1 scheda nuova o aggiornata' : ents + ' schede nuove o aggiornate');
      toast(parts.length ? 'Sbloccati: ' + parts.join(', ') : `Letto fino al capitolo ${n}`, 3500);
    } else toast(n > old ? `Letto fino al capitolo ${n}` : (n ? `Ora risulti letto fino al capitolo ${n}` : 'Nessun capitolo segnato come letto'));
    if (this.loc) this.checkChapterEnd(this.loc);
    if (Sheet.isOpen()) Sheet.refresh();
  },

  /* ----- segnalibri ed evidenziazioni ----- */
  bookmarkHere() {
    if (!this.loc || !this.meta) return null;
    const cfi = new ePub.CFI(); const s = this.loc.start.cfi, e = this.loc.end.cfi;
    return Marks.live(this.meta.bookmarks).find(b => { try { return cfi.compare(b.cfi, s) >= 0 && cfi.compare(b.cfi, e) <= 0; } catch (x) { return false; } });
  },
  async toggleBookmark() {
    if (!this.loc) return;
    const ex = this.bookmarkHere();
    if (ex) this.meta.bookmarks = Marks.remove(this.meta.bookmarks, ex.id);
    else {
      let excerpt = '';
      try { const rg = await this.book.getRange(this.loc.start.cfi); excerpt = rg ? unshy((rg.startContainer.textContent || '').slice(rg.startOffset, rg.startOffset + 100)).trim() : ''; } catch (e) { }
      const ch = this.chapter(this.curChapter);
      this.meta.bookmarks.push({ id: uuid(), cfi: this.loc.start.cfi, chapter: this.curChapter, label: ch ? ch.title : '', excerpt, percent: this.percent(), createdAt: nowISO() });
    }
    this.meta.updatedAt = nowISO(); DB.put('meta', this.meta); this.saveCloud();
    this.updateBars(); toast(ex ? 'Segnalibro rimosso' : 'Segnalibro aggiunto', 1500);
  },
  drawHighlights() {
    for (const hl of Marks.live(this.meta.highlights)) this.addHlAnnotation(hl);
  },
  addHlAnnotation(hl) {
    try {
      this.rendition.annotations.highlight(hl.cfi, { id: hl.id }, () => Panels.highlight(hl.id), 'br-hl',
        { fill: hl.color || '#f5c542', 'fill-opacity': '0.35', 'mix-blend-mode': 'multiply' });
    } catch (e) { console.warn(e); }
  },
  onSelected(cfiRange, contents) {
    this.selection = { cfi: cfiRange, contents };
    const bar = $('#selBar'); bar.hidden = false;
    bar.querySelectorAll('.sel-audio').forEach(b => (b.hidden = !Player.key));
  },
  hideSelBar() { $('#selBar').hidden = true; this.selection = null; },
  async selAction(act) {
    const sel = this.selection; if (!sel) return;
    let text = '';
    try { text = (await this.book.getRange(sel.cfi)).toString().trim(); } catch (e) { text = sel.contents.window.getSelection().toString().trim(); }
    text = unshy(text);
    if (act === 'close') { sel.contents.window.getSelection().removeAllRanges(); this.hideSelBar(); return; }
    if (act === 'card') { this.hideSelBar(); Panels.lookup(text); return; }
    if (act === 'aplay' || act === 'aanchor') { sel.contents.window.getSelection().removeAllRanges(); this.hideSelBar(); return act === 'aplay' ? Player.playFromCfi(sel.cfi) : Player.anchorAt(sel.cfi); }
    let note = '';
    if (act === 'note') { note = await Dialog.prompt('Nota', '', { multiline: true, placeholder: 'Scrivi una nota…' }); if (note === null) return; }
    const hl = { id: uuid(), cfi: sel.cfi, text: text.slice(0, 1000), note, color: '#f5c542', chapter: this.curChapter, createdAt: nowISO() };
    this.meta.highlights.push(hl); this.addHlAnnotation(hl);
    sel.contents.window.getSelection().removeAllRanges(); this.hideSelBar();
    this.meta.updatedAt = nowISO(); DB.put('meta', this.meta); this.saveCloud();
    toast(note ? 'Nota salvata' : 'Evidenziato', 1400);
  },
};

/* ===================================================== SILLABAZIONE */
/* Safari sillaba da solo solo il testo giustificato: per avere la sillabazione anche a bandiera
   si inseriscono nel testo dei trattini invisibili (U+00AD), secondo le regole della lingua del libro. */
const SHY = '\u00AD';
const unshy = t => String(t || '').replace(/\u00AD/g, '');
const Hyph = {
  fn: null, key: null,
  langs: { it: ['it', 'It'], en: ['en-us', 'EnUs'], 'en-gb': ['en-gb', 'EnGb'], fr: ['fr', 'Fr'], de: ['de-1996', 'De1996'], es: ['es', 'Es'], pt: ['pt', 'Pt'] },
  load(src) { return new Promise((ok, ko) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => ko(new Error('non caricato: ' + src)); document.head.append(s); }); },
  /** Prepara le regole per la lingua del libro; senza regole resta la sillabazione del browser. */
  async prepare(lang) {
    lang = String(lang || 'it').toLowerCase().replace('_', '-');
    const key = this.langs[lang] ? lang : (this.langs[lang.slice(0, 2)] ? lang.slice(0, 2) : null);
    if (!key) { this.fn = null; this.key = null; return null; }
    if (this.key === key && this.fn) return this.fn;
    try {
      const [file, glob] = this.langs[key];
      if (!window.createHyphenator) await this.load('vendor/hyphen/hyphen.js');
      if (!window['hyphenationPatterns' + glob]) await this.load(`vendor/hyphen/patterns/${file}.js`);
      this.fn = window.createHyphenator(window['hyphenationPatterns' + glob], { hyphenChar: SHY, async: false });
      this.key = key;
    } catch (e) { console.warn('sillabazione', e); this.fn = null; this.key = null; }
    return this.fn;
  },
  apply(doc) {
    if (!this.fn || !doc || !doc.body) return;
    const w = doc.createTreeWalker(doc.body, 4, { acceptNode: n => (n.parentNode && /^(SCRIPT|STYLE|PRE|CODE|KBD|SAMP|TT)$/i.test(n.parentNode.nodeName) ? 2 : 1) });
    const nodes = []; let n; while ((n = w.nextNode())) if (/[\p{L}]{5,}/u.test(n.nodeValue) && !n.nodeValue.includes(SHY)) nodes.push(n);
    for (const node of nodes) { try { node.nodeValue = this.fn(node.nodeValue); } catch (e) { } }
  },
};

/** Toglie dai capitoli qualsiasi script o gestore inline del libro (sicurezza). */
function stripScripts(doc) {
  if (!doc || !doc.querySelectorAll) return;
  doc.querySelectorAll('script').forEach(n => n.remove());
  doc.querySelectorAll('*').forEach(el => {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src|xlink:href)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
    }
  });
}

/** Cerca nel capitolo ignorando maiuscole e trattini invisibili; restituisce [{cfi, excerpt}]. */
function searchSection(item, q) {
  const doc = item.document; if (!doc || !doc.body) return [];
  const map = []; let text = '';
  const w = doc.createTreeWalker(doc.body, 4);
  let node;
  while ((node = w.nextNode())) {
    const v = node.nodeValue;
    for (let i = 0; i < v.length; i++) { if (v[i] === SHY) continue; text += v[i]; map.push([node, i]); }
  }
  const hay = text.toLowerCase(), needle = unshy(q).toLowerCase().trim();
  const out = []; if (!needle) return out;
  let pos = hay.indexOf(needle);
  while (pos >= 0 && out.length < 200) {
    const a = map[pos], b = map[pos + needle.length - 1];
    try {
      const r = doc.createRange(); r.setStart(a[0], a[1]); r.setEnd(b[0], b[1] + 1);
      out.push({ cfi: new ePub.CFI(r, item.cfiBase).toString(), excerpt: text.slice(Math.max(0, pos - 45), pos + needle.length + 45).replace(/\s+/g, ' ') });
    } catch (e) { }
    pos = hay.indexOf(needle, pos + needle.length);
  }
  return out;
}

function flattenToc(items, depth = 0, out = []) {
  for (const t of items || []) { out.push({ label: (t.label || '').trim(), href: t.href, depth }); if (t.subitems && t.subitems.length) flattenToc(t.subitems, depth + 1, out); }
  return out;
}
/* Riconoscimento automatico dei capitoli dall'indice dell'EPUB.
   1) se ci sono almeno 3 voci "numerate" (1 - …, Capitolo 3, IV., Chapter 2…) usa quelle, a qualsiasi livello;
   2) altrimenti prende il livello dell'indice con più voci, scartando copertina, frontespizio, copyright, ecc.;
   3) in mancanza di indice, usa i file del libro. */
const CH_NUM_RE = /^\s*(?:(?:cap(?:itolo)?|chapter|chap)\.?\s*(?:\d+|[ivxlcdm]+\b|[a-zà-ù]+)|\d{1,3}\s*(?:[-–—.:)°]|\s|$)|[ivxlcdm]{1,7}\s*(?:[-–—.:)]|$))/i;
const CH_SKIP_RE = /^\s*(copertina|cover|frontespizio|title\s*page|titlepage|copyright|colophon|crediti|credits|indice|sommario|contents?|table of contents|trama|quarta di copertina|biografia|l'autore|l’autore|about the author|dedica|dedication|ringraziamenti|acknowledg|nota|note\b|notes\b|epigrafe|epigraph|dello stesso autore|altri libri|also by|glossario|appendice|bibliografia|postfazione|indice analitico|mappa|mappe)/i;
function detectChapters(book) {
  const all = flattenToc(book.navigation ? book.navigation.toc : [])
    .map(t => ({ ...t, spine: spineIndexOf(book, t.href) })).filter(t => t.spine >= 0 && t.label);
  let pick = all.filter(t => CH_NUM_RE.test(t.label));
  if (pick.length < 3) {
    const kept = all.filter(t => !CH_SKIP_RE.test(t.label));
    const byDepth = {}; for (const t of kept) (byDepth[t.depth] = byDepth[t.depth] || []).push(t);
    pick = Object.values(byDepth).sort((a, b) => b.length - a.length)[0] || [];
  }
  // una sola voce per file, nell'ordine del libro
  const seen = new Set(); const out = [];
  for (const t of pick.slice().sort((a, b) => a.spine - b.spine)) { if (seen.has(t.spine)) continue; seen.add(t.spine); out.push(t); }
  if (out.length) return out.map((t, i) => ({ n: i + 1, title: t.label, href: t.href }));
  return book.spine.spineItems.filter(s => s.linear !== false).map((s, i) => ({ n: i + 1, title: 'Sezione ' + (i + 1), href: s.href }));
}
function spineIndexOf(book, href) {
  if (!href) return -1;
  const clean = decodeURIComponent(href.split('#')[0]);
  let s = book.spine.get(clean) || book.spine.get(href.split('#')[0]);
  if (s) return s.index;
  const base = clean.split('/').pop();
  s = book.spine.spineItems.find(i => decodeURIComponent(i.href) === clean || decodeURIComponent(i.href).endsWith('/' + clean) || clean.endsWith('/' + decodeURIComponent(i.href)) || decodeURIComponent(i.href).split('/').pop() === base);
  return s ? s.index : -1;
}

/* ============================================================ PANELS */
const Panels = {
  noCompanion(body) {
    body.append(h('p', { class: 'note' }, 'Per questo libro non è ancora stato caricato un pacchetto con riassunti e schede.'),
      h('div', { class: 'row', style: { justifyContent: 'flex-start' } },
        h('button', { class: 'btn primary', onclick: () => Library.pickCompanion(Reader.meta, () => Sheet.refresh()) }, 'Carica pacchetto'),
        h('button', { class: 'btn ghost', onclick: () => AITools.show(Reader.meta) }, 'Come crearlo')));
  },

  /** Indice con i capitoli letti: il cerchio segna letto/non letto (sempre consecutivi), il titolo porta al capitolo. */
  toc() {
    Sheet.open('Indice', body => {
      const R = Reader.meta.readUpTo, book = Reader.book;
      const items = flattenToc(book.navigation.toc).map(t => ({ ...t, idx: spineIndexOf(book, t.href) }));
      const key = x => { try { return decodeURIComponent(x || '').split('/').pop(); } catch (e) { return (x || '').split('/').pop(); } };
      const used = new Set(), chOf = new Map();
      items.forEach((t, i) => { const c = Reader.chapters.find(c => !used.has(c.n) && key(c.href) === key(t.href)); if (c) { chOf.set(i, c); used.add(c.n); } });
      items.forEach((t, i) => {
        if (chOf.has(i) || t.idx < 0) return;
        if (items.some((o, j) => j < i && o.idx === t.idx && chOf.has(j))) return;
        const c = Reader.chapters.find(c => !used.has(c.n) && c.spine === t.idx);
        if (c) { chOf.set(i, c); used.add(c.n); }
      });
      const rows = items.map((t, i) => ({ t, c: chOf.get(i) || null, idx: t.idx }));
      for (const c of Reader.chapters) if (!used.has(c.n)) { // capitoli del pacchetto senza voce nell'indice
        const pos = rows.findIndex(r => r.idx > c.spine);
        rows.splice(pos < 0 ? rows.length : pos, 0, { t: null, c, idx: c.spine });
      }
      const curIdx = Reader.loc ? Reader.loc.start.index : -1;
      const ul = h('ul', { class: 'list' });
      let currentEl = null;
      for (const r of rows) {
        const target = r.t ? r.t.href : (r.c.spine >= 0 ? book.spine.get(r.c.spine).href : null);
        const lvl = 'lvl' + Math.min(r.t ? r.t.depth : 0, 2);
        let li;
        if (r.c) {
          const on = r.c.n <= R;
          li = h('li', { class: r.c.n === Reader.curChapter ? 'current' : '' }, h('div', { class: 'li ' + lvl },
            h('button', { class: 'check' + (on ? ' on' : ''), 'aria-label': on ? 'Segna come non letto' : 'Segna come letto', onclick: () => this.flagTap(r.c.n) }, on ? icon('check') : ''),
            h('button', { class: 'grow', style: { textAlign: 'left' }, onclick: () => target && Reader.goTo(target) },
              h('div', { class: 'ttl' }, r.t ? r.t.label : r.c.title),
              h('div', { class: 'sub' }, `Capitolo ${r.c.n}` + (on ? ' · letto' : ''), Reader.meta.audio && Reader.meta.audio['ch:' + r.c.n] ? [' · ', icon('headphones')] : null))));
          if (r.c.n === Reader.curChapter) currentEl = li;
        } else {
          const isCur = r.idx === curIdx && !rows.some(o => o.c && o.c.n === Reader.curChapter);
          li = h('li', { class: isCur ? 'current' : '' }, h('button', { class: lvl, onclick: () => target && Reader.goTo(target) }, h('span', { class: 'grow ttl muted' }, r.t.label || '—')));
          if (isCur) currentEl = li;
        }
        ul.append(li);
      }
      if (!rows.length) ul.append(h('li', null, h('div', { class: 'li muted' }, 'Questo EPUB non ha un indice.')));
      body.append(ul,
        h('p', { class: 'note' }, 'Cerchio pieno = capitolo letto. Tocca il cerchio per segnare un capitolo come letto (insieme a tutti i precedenti) o come non letto (insieme a tutti i successivi). Riassunti e schede mostrano solo ciò che è emerso nei capitoli letti.'),
        h('div', { class: 'row', style: { justifyContent: 'flex-start' } },
          h('button', { class: 'btn ghost small', onclick: () => this.editChapters() }, 'Modifica elenco capitoli'),
          R > 0 ? h('button', { class: 'btn ghost small', onclick: async () => { if (await Dialog.confirm('Azzerare?', 'Tutti i capitoli verranno segnati come non letti.', 'Azzera', 'danger')) Reader.setReadUpTo(0); } }, 'Segna tutti come non letti') : null));
      if (currentEl) setTimeout(() => currentEl.scrollIntoView({ block: 'center' }), 30);
    });
  },

  readFlags() {
    Sheet.open('Capitoli letti', body => {
      const R = Reader.meta.readUpTo;
      body.append(h('p', { class: 'note' }, 'I capitoli letti sono sempre consecutivi. Tocca un capitolo per segnarlo come letto (insieme a tutti i precedenti) oppure come non letto (insieme a tutti i successivi). Riassunti e schede mostrano solo ciò che è emerso nei capitoli letti.'));
      const ul = h('ul', { class: 'list' });
      for (const c of Reader.chapters) {
        const on = c.n <= R;
        ul.append(h('li', { class: c.n === Reader.curChapter ? 'current' : '' }, h('div', { class: 'li' },
          h('button', { class: 'check' + (on ? ' on' : ''), 'aria-label': on ? 'Segna come non letto' : 'Segna come letto', onclick: () => this.flagTap(c.n) }, on ? icon('check') : ''),
          h('button', { class: 'grow', style: { textAlign: 'left' }, onclick: () => this.flagTap(c.n) },
            h('div', { class: 'ttl' }, c.title), h('div', { class: 'sub' }, `Capitolo ${c.n}` + (c.spine < 0 ? ' · non trovato nell\'EPUB' : ''))),
          c.spine >= 0 ? h('button', { class: 'btn small ghost', onclick: () => Reader.goTo(Reader.book.spine.get(c.spine).href) }, 'Vai') : null)));
      }
      body.append(ul);
      body.append(h('div', { class: 'row', style: { marginTop: '16px', justifyContent: 'flex-start' } },
        h('button', { class: 'btn ghost', onclick: () => this.editChapters() }, 'Modifica elenco capitoli')));
      if (R > 0) body.append(h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'btn ghost', onclick: async () => { if (await Dialog.confirm('Azzerare?', 'Tutti i capitoli verranno segnati come non letti.', 'Azzera', 'danger')) Reader.setReadUpTo(0); } }, 'Segna tutti come non letti')));
    });
  },
  editChapters() {
    Sheet.push('Elenco capitoli', body => {
      if (Reader.chapterSource === 'companion') {
        body.append(h('p', { class: 'note' }, 'L\'elenco dei capitoli è definito dal pacchetto caricato per questo libro (campo "chapters"). Per cambiarlo modifica il pacchetto, oppure rimuovi "chapters" dal pacchetto e scegli qui.'));
        return;
      }
      const all = flattenToc(Reader.book.navigation.toc);
      const cur = new Set(Reader.chapters.map(c => c.href));
      body.append(h('p', { class: 'note' }, 'Spunta le voci dell\'indice che sono capitoli veri e propri. Saranno numerate in ordine da 1. ' + (Reader.chapterSource === 'manual' ? 'Ora stai usando una scelta manuale.' : 'Ora stai usando il riconoscimento automatico.')));
      const boxes = [];
      const ul = h('ul', { class: 'list' });
      all.forEach(t => {
        const cb = h('input', { type: 'checkbox', class: 'switch' }); cb.checked = cur.has(t.href); boxes.push([cb, t]);
        ul.append(h('li', null, h('label', { class: 'li lvl' + Math.min(t.depth, 2) }, h('span', { class: 'grow ttl' }, t.label || '—'), cb)));
      });
      body.append(ul, h('div', { class: 'row', style: { marginTop: '16px' } },
        h('button', { class: 'btn ghost', onclick: () => this.saveChapters(null) }, 'Rileva automaticamente'),
        h('button', { class: 'btn primary', onclick: () => { const sel = boxes.filter(([cb]) => cb.checked).map(([, t]) => t.href); if (!sel.length) return toast('Seleziona almeno un capitolo'); this.saveChapters(sel); } }, 'Salva')));
    });
  },
  async saveChapters(sel) {
    const m = Reader.meta;
    if (m.readUpTo > 0 && !(await Dialog.confirm('Cambiare l\'elenco dei capitoli?', 'I capitoli segnati come letti verranno azzerati, perché la numerazione cambia.', 'Conferma'))) return;
    m.chapterSel = sel; m.readUpTo = 0; m.gateDismissed = null; m.updatedAt = nowISO();
    Reader.buildChapters(); m.chapterCount = Reader.chapters.length;
    await DB.put('meta', m); Cloud.pushMeta(m);
    Reader.curChapter = Reader.loc ? Reader.chapterAt(Reader.loc.start.index) : 0; Reader.endDismissed = null;
    Reader.refreshTerms(); Reader.updateBars();
    toast(`${Reader.chapters.length} capitoli`);
    Sheet.back(); Sheet.refresh();
  },
  async flagTap(n) {
    const R = Reader.meta.readUpTo;
    if (n <= R) {
      if (await Dialog.confirm('Segnare come non letti?', `Verranno segnati come non letti ${Reader.rangeLabel(n, R)}.`, 'Conferma')) Reader.setReadUpTo(n - 1);
    } else if (await Dialog.confirm('Segnare come letti?', `Verranno segnati come letti ${Reader.rangeLabel(R + 1, n)}.`, 'Conferma')) Reader.setReadUpTo(n);
  },

  summaries() {
    Sheet.open('Riassunti', body => {
      const comp = Reader.comp; if (!comp) return this.noCompanion(body);
      const R = Reader.meta.readUpTo;
      const avail = Reader.chapters.filter(c => c.n <= R && comp.data.summaries.has(c.n));
      if (!avail.length) body.append(h('p', { class: 'note' }, R ? 'Nessun riassunto disponibile per i capitoli letti.' : 'I riassunti si sbloccano quando segni un capitolo come letto.'));
      for (const c of avail.slice().reverse()) {
        const s = comp.data.summaries.get(c.n);
        const inner = h('div', { class: 'body', hidden: true });
        const wrap = h('div', { class: 'summary' },
          h('button', { onclick: async () => { inner.hidden = !inner.hidden; if (!inner.hidden && !inner.childNodes.length) await this.fillSummary(inner, s); } },
            h('span', { class: 'n' }, 'C. ' + c.n), h('span', { class: 'grow ttl' }, s.title || c.title)), inner);
        body.append(wrap);
      }
      if (avail.length) { const first = body.querySelector('.summary > button'); if (first) first.click(); }
      if (R < Reader.maxChapter) body.append(h('p', { class: 'lock' }, icon('lock'), ' I riassunti dei capitoli successivi si sbloccano man mano che li segni come letti.'));
    });
  },
  async fillSummary(el, s) {
    const comp = Reader.comp;
    const img = await Companion.url(comp, s.image); if (img) el.append(h('img', { src: img, alt: '', onclick: () => lightbox(img) }));
    el.append(await this.audioRow(['sum:' + s.chapter], s.audio, s.text));
    const p = h('div', { class: 'prose', html: richText(s.text) }); linkifyEntities(p); el.append(p);
  },
  async audioRow(keys, audio, text) {
    const row = h('div', { class: 'media-row' });
    const m = Reader.meta, key = keys.find(k => m.audio && m.audio[k]);
    if (key) {
      const blob = await DB.get('files', m.id + ':audio:' + key);
      if (blob) row.append(h('audio', { controls: true, preload: 'none', src: AudioLib.objUrl(m.id, key, blob) }));
      else {
        const b = h('button', { class: 'btn small ghost' }, icon('player-play'), ' Scarica e ascolta');
        b.onclick = async () => {
          b.disabled = true; b.textContent = 'Scarico…';
          try { const u = await AudioLib.url(m, key); const au = h('audio', { controls: true, src: u }); b.replaceWith(au); au.play().catch(() => {}); }
          catch (e) { toast('Download non riuscito: ' + e.message); b.disabled = false; b.replaceChildren(icon('player-play'), ' Scarica e ascolta'); }
        };
        row.append(b);
      }
      return row;
    }
    const url = await Companion.url(Reader.comp, audio);
    if (url) row.append(h('audio', { controls: true, preload: 'none', src: url }));
    else if (text) { const b = h('button', { class: 'btn small ghost' }, icon('volume'), ' Ascolta'); b.onclick = () => TTS.speak(text, b, Reader.comp.data.language); row.append(b); }
    return row;
  },

  cardsTab: null,
  cards() {
    Sheet.open('Schede', body => {
      const comp = Reader.comp; if (!comp) return this.noCompanion(body);
      const R = Reader.meta.readUpTo, P = Companion.since(Reader.meta);
      const vis = comp.data.entities.filter(e => Companion.visible(e, R));
      if (!vis.length) { body.append(h('p', { class: 'note' }, R ? 'Nessuna scheda disponibile per ora.' : 'Le schede si sbloccano quando segni un capitolo come letto.')); return; }
      const types = [...new Set(vis.map(e => e.type))];
      if (!this.cardsTab || (this.cardsTab !== '*' && !types.includes(this.cardsTab))) this.cardsTab = '*';
      const chg = new Map(vis.map(e => [e.id, Companion.change(e, R, P)]));
      const nNew = [...chg.values()].filter(Boolean).length;
      if (!nNew) this.cardsNew = false;
      const tabs = h('div', { class: 'tabs' });
      const search = h('input', { class: 'search-input', type: 'search', placeholder: 'Cerca tra le schede…' });
      const range = P + 1 === R ? `nel capitolo ${R}` : `nei capitoli ${P + 1}–${R}`;
      const newBtn = h('button', { class: 'new-filter', 'aria-pressed': 'false', 'aria-label': `Solo schede nuove o aggiornate ${range}`, title: `Solo nuove o aggiornate ${range}` }, icon('filter-spark'), nNew ? h('span', { class: 'count' }, String(nNew)) : null);
      newBtn.disabled = !nNew;
      newBtn.onclick = () => { this.cardsNew = !this.cardsNew; draw(); };
      const hint = h('p', { class: 'note new-hint' });
      const ul = h('ul', { class: 'list' });
      const draw = () => {
        newBtn.classList.toggle('on', !!this.cardsNew); newBtn.setAttribute('aria-pressed', this.cardsNew ? 'true' : 'false');
        hint.textContent = this.cardsNew ? `Solo le schede nuove o aggiornate ${range}.` : ''; hint.hidden = !this.cardsNew;
        const pool = this.cardsNew ? vis.filter(e => chg.get(e.id)) : vis;
        tabs.innerHTML = '';
        const tTypes = types.filter(t => !this.cardsNew || pool.some(e => e.type === t));
        if (this.cardsTab !== '*' && !tTypes.includes(this.cardsTab)) this.cardsTab = '*';
        [['*', 'Tutte'], ...tTypes.map(t => [t, Companion.typeLabel(comp, t)])].forEach(([t, l]) =>
          tabs.append(h('button', { class: this.cardsTab === t ? 'on' : '', onclick: () => { this.cardsTab = t; draw(); } }, l)));
        const q = search.value.trim().toLowerCase();
        ul.innerHTML = '';
        pool.filter(e => (this.cardsTab === '*' || e.type === this.cardsTab) && (!q || Companion.allNames(comp.data, e, R).some(n => n.text.toLowerCase().includes(q))))
          .map(e => ({ e, name: Companion.displayName(e, R), v: Companion.version(e, R), c: chg.get(e.id) }))
          .sort((a, b) => a.name.localeCompare(b.name, 'it'))
          .forEach(({ e, name, v, c }) => {
            const av = h('span', { class: 'avatar' }, name.charAt(0).toUpperCase());
            if (v.image) Companion.url(comp, v.image).then(u => { if (u) { av.innerHTML = ''; av.append(h('img', { src: u, alt: '' })); } });
            ul.append(h('li', null, h('button', { onclick: () => this.card(e.id, true) }, av,
              h('span', { class: 'grow' }, h('div', { class: 'ttl' }, name),
                h('div', { class: 'sub' }, Companion.typeSingular(e.type), c ? h('span', { class: 'chg ' + c }, c === 'new' ? 'nuova' : 'aggiornata') : null)))));
          });
        if (!ul.childNodes.length) ul.append(h('li', null, h('div', { class: 'li muted' }, 'Nessun risultato')));
      };
      search.oninput = draw;
      body.append(tabs, h('div', { class: 'search-row' }, search, newBtn), hint, ul); draw();
    });
  },

  async card(id, push) {
    const comp = Reader.comp; if (!comp) return;
    const R = Reader.meta.readUpTo;
    id = Companion.resolve(comp.data, id, R); // una scheda confluita porta a quella in cui è confluita
    const e = comp.data.entities.find(x => x.id === id);
    if (!e || !Companion.visible(e, R)) { toast('Scheda non disponibile'); return; }
    const v = Companion.version(e, R), name = Companion.displayName(e, R);
    const render = async body => {
      const box = h('div', { class: 'card-view' }); body.append(box);
      const img = await Companion.url(comp, v.image);
      if (img) box.append(h('img', { class: 'hero', src: img, alt: name, onclick: () => lightbox(img) }));
      box.append(h('h3', null, name));
      box.append(h('div', { class: 'kind' }, `${Companion.typeSingular(e.type)} · compare dal cap. ${e.first}` + (v.from > e.first ? ` · aggiornata al cap. ${v.from}` : '')));
      const others = [...new Set(Companion.allNames(comp.data, e, R).map(n => n.text))].filter(t => t !== name);
      if (others.length) box.append(h('div', { class: 'aliases' }, 'Anche: ' + others.join(', ')));
      if (v.fields && typeof v.fields === 'object') {
        const dl = h('ul', { class: 'list', style: { marginBottom: '12px' } });
        for (const [k, val] of Object.entries(v.fields)) dl.append(h('li', null, h('div', { class: 'li' }, h('span', { class: 'muted', style: { minWidth: '110px' } }, k), h('span', { class: 'grow' }, String(val)))));
        box.append(dl);
      }
      box.append(await this.audioRow([], v.audio, name + '. ' + v.text));
      const p = h('div', { class: 'prose', html: richText(v.text) }); linkifyEntities(p, e.id); box.append(p);
    };
    if (push && Sheet.isOpen()) Sheet.push(name, render); else Sheet.open(name, render);
  },

  lookup(text) {
    const comp = Reader.comp; if (!comp) { toast('Nessun pacchetto caricato per questo libro'); return; }
    const R = Reader.meta.readUpTo, q = text.toLowerCase().trim();
    if (!q) return;
    const hits = comp.data.entities.filter(e => Companion.visible(e, R) && Companion.allNames(comp.data, e, R).some(n => { const t = n.text.toLowerCase(); return t === q || t.includes(q) || q.includes(t); }));
    if (!hits.length) { toast(`Nessuna scheda disponibile per «${text.slice(0, 40)}»`); return; }
    if (hits.length === 1) { this.card(hits[0].id); return; }
    Sheet.open('Schede trovate', body => {
      const ul = h('ul', { class: 'list' });
      hits.forEach(e => ul.append(h('li', null, h('button', { onclick: () => this.card(e.id, true) }, h('span', { class: 'grow ttl' }, Companion.displayName(e, R))))));
      body.append(ul);
    });
  },

  marks() {
    Sheet.open('Segnalibri e note', body => {
      const m = Reader.meta;
      body.append(h('div', { class: 'section-title' }, 'Segnalibri'));
      const ul1 = h('ul', { class: 'list' });
      const bms = Marks.live(m.bookmarks).sort((a, b) => new ePub.CFI().compare(a.cfi, b.cfi));
      if (!bms.length) ul1.append(h('li', null, h('div', { class: 'li muted' }, 'Nessun segnalibro. Tocca la linguetta in alto a destra della pagina.')));
      bms.forEach(b => ul1.append(h('li', null, h('div', { class: 'li' },
        h('button', { class: 'grow', style: { textAlign: 'left' }, onclick: () => Reader.goTo(b.cfi) },
          h('div', { class: 'ttl' }, b.label || 'Segnalibro'), h('div', { class: 'sub' }, (b.excerpt ? '«' + b.excerpt + '…» ' : '') + (b.percent != null ? Math.round(b.percent * 100) + '%' : ''))),
        h('button', { class: 'icon-btn', 'aria-label': 'Elimina', onclick: () => { m.bookmarks = Marks.remove(m.bookmarks, b.id); m.updatedAt = nowISO(); DB.put('meta', m); Reader.saveCloud(); Reader.updateBars(); Sheet.refresh(); } }, icon('trash'))))));
      body.append(ul1);
      body.append(h('div', { class: 'section-title' }, 'Evidenziazioni e note'));
      const ul2 = h('ul', { class: 'list' });
      const hls = Marks.live(m.highlights).sort((a, b) => new ePub.CFI().compare(a.cfi, b.cfi));
      if (!hls.length) ul2.append(h('li', null, h('div', { class: 'li muted' }, 'Tieni premuto sul testo per evidenziare o aggiungere una nota.')));
      hls.forEach(x => ul2.append(h('li', null, h('button', { onclick: () => this.highlight(x.id, true) },
        h('span', { class: 'grow' }, h('div', { class: 'ttl result-ex' }, '«' + x.text.slice(0, 160) + (x.text.length > 160 ? '…' : '') + '»'),
          x.note ? h('div', { class: 'sub' }, icon('pencil'), ' ' + x.note) : null, x.chapter ? h('div', { class: 'sub' }, 'Capitolo ' + x.chapter) : null)))));
      body.append(ul2);
    });
  },
  highlight(id, push) {
    const m = Reader.meta; const x = Marks.live(m.highlights).find(y => y.id === id); if (!x) return;
    const render = body => {
      body.append(h('div', { class: 'prose', style: { borderLeft: '3px solid #f5c542', paddingLeft: '12px', marginBottom: '14px' } }, x.text));
      if (x.note) body.append(h('p', null, icon('pencil'), ' ' + x.note));
      body.append(h('div', { class: 'row', style: { justifyContent: 'flex-start' } },
        h('button', { class: 'btn primary', onclick: () => Reader.goTo(x.cfi) }, 'Vai al testo'),
        h('button', { class: 'btn ghost', onclick: async () => { const n = await Dialog.prompt('Nota', x.note || '', { multiline: true }); if (n === null) return; x.note = n; x.at = nowISO(); m.updatedAt = nowISO(); DB.put('meta', m); Reader.saveCloud(); Sheet.refresh(); } }, x.note ? 'Modifica nota' : 'Aggiungi nota'),
        h('button', { class: 'btn ghost', onclick: () => { try { Reader.rendition.annotations.remove(x.cfi, 'highlight'); } catch (e) { } m.highlights = Marks.remove(m.highlights, id); m.updatedAt = nowISO(); DB.put('meta', m); Reader.saveCloud(); Sheet.stack.length > 1 ? (Sheet.back(), Sheet.refresh()) : Sheet.close(); } }, 'Elimina')));
    };
    if (push && Sheet.isOpen()) Sheet.push('Evidenziazione', render); else Sheet.open('Evidenziazione', render);
  },

  search() {
    Sheet.open('Cerca nel libro', body => {
      const input = h('input', { class: 'search-input', type: 'search', placeholder: 'Parola o frase…', enterkeyhint: 'search' });
      const out = h('div');
      let token = 0;
      const run = async () => {
        const q = input.value.trim(); if (q.length < 2) return;
        const my = ++token; out.innerHTML = ''; out.append(h('p', { class: 'note' }, 'Cerco…'));
        const results = [];
        for (const item of Reader.book.spine.spineItems) {
          if (my !== token) return;
          try { await item.load(Reader.book.load.bind(Reader.book)); searchSection(item, q).forEach(r => results.push({ ...r, index: item.index })); item.unload(); } catch (e) { console.warn(e); }
          if (results.length >= 200) break;
        }
        if (my !== token) return;
        out.innerHTML = '';
        out.append(h('p', { class: 'note' }, results.length ? `${results.length}${results.length >= 200 ? '+' : ''} risultati` : 'Nessun risultato'));
        const ul = h('ul', { class: 'list' });
        const re = new RegExp('(' + reEsc(q) + ')', 'gi');
        results.forEach(r => {
          const c = Reader.chapterAt(r.index);
          ul.append(h('li', null, h('button', { onclick: () => Reader.goTo(r.cfi) }, h('span', { class: 'grow' },
            h('div', { class: 'result-ex', html: '…' + esc(r.excerpt).replace(re, '<mark>$1</mark>') + '…' }),
            c ? h('div', { class: 'sub' }, 'Capitolo ' + c) : null))));
        });
        out.append(ul);
      };
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { input.blur(); run(); } });
      body.append(input, out);
      setTimeout(() => input.focus(), 80);
    });
  },

  style() {
    Sheet.open('Aspetto', body => {
      const set = (k, v, rerender = true) => { prefs[k] = v; savePrefs(); if (Reader.rendition) { if (rerender) Reader.reRender(); else Reader.refreshTerms(); } Sheet.refresh(); };
      const seg = (k, opts, rerender = true) => h('div', { class: 'seg' }, ...opts.map(([v, l]) => h('button', { class: prefs[k] === v ? 'on' : '', onclick: () => set(k, v, rerender) }, l)));
      body.append(
        h('div', { class: 'set-row' }, h('label', null, 'Tema'), h('div', { class: 'theme-dots' },
          h('button', { class: 'auto' + (prefs.theme === 'auto' ? ' on' : ''), style: { background: `linear-gradient(135deg, ${THEMES.light.bg} 50%, ${THEMES.dark.bg} 50%)` }, 'aria-label': 'Sistema (chiaro o scuro come il telefono)', title: 'Sistema', onclick: () => set('theme', 'auto', false) }),
          ...Object.entries(THEMES).map(([k, t]) =>
          h('button', { class: prefs.theme === k ? 'on' : '', style: { background: t.bg }, 'aria-label': t.label, title: t.label, onclick: () => set('theme', k, false) })))),
        h('p', { class: 'note', style: { margin: '-4px 0 4px', textAlign: 'right' } }, prefs.theme === 'auto' ? 'Sistema: chiaro o scuro come il telefono' : THEMES[prefs.theme] ? 'Tema: ' + THEMES[prefs.theme].label : ''),
        h('div', { class: 'set-row' }, h('label', null, 'Dimensione'), (() => {
          const r = h('input', { type: 'range', min: 70, max: 220, step: 5, value: prefs.fontSize });
          r.onchange = () => set('fontSize', Number(r.value)); RangeTip.attach(r, v => 'Dimensione ' + v + '%'); return r;
        })()),
        h('div', { class: 'set-row' }, h('label', null, 'Interlinea'), (() => {
          const r = h('input', { type: 'range', min: 1.1, max: 2.2, step: 0.05, value: prefs.lineHeight });
          r.onchange = () => set('lineHeight', Number(r.value)); RangeTip.attach(r, v => 'Interlinea ' + v.toFixed(2).replace('.', ',')); return r;
        })()),
        h('div', { class: 'set-row' }, h('label', null, 'Carattere'), seg('font', Object.entries(FONTS).map(([k, f]) => [k, f.label]))),
        h('div', { class: 'set-row' }, h('label', null, 'Margini'), seg('margin', [['s', 'Stretti'], ['m', 'Medi'], ['l', 'Ampi']])),
        h('div', { class: 'set-row' }, h('label', null, 'Lettura'), seg('flow', [['paginated', 'Pagine'], ['scrolled', 'Scorrimento']])),
        h('div', { class: 'set-row' }, h('label', null, 'Due pagine sugli schermi larghi'), (() => { const s = h('input', { type: 'checkbox', class: 'switch' }); s.checked = prefs.spread !== false; s.onchange = () => set('spread', s.checked, true); return s; })()),
        h('div', { class: 'set-row' }, h('label', null, 'Animazione di pagina'), (() => { const s = h('input', { type: 'checkbox', class: 'switch' }); s.checked = prefs.pageAnim !== false; s.onchange = () => set('pageAnim', s.checked, false); return s; })()),
        h('div', { class: 'set-row' }, h('label', null, 'Testo giustificato'), (() => { const s = h('input', { type: 'checkbox', class: 'switch' }); s.checked = prefs.justify; s.onchange = () => set('justify', s.checked, true); return s; })()),
        h('div', { class: 'set-row' }, h('label', null, 'Evidenzia i termini con scheda'), (() => { const s = h('input', { type: 'checkbox', class: 'switch' }); s.checked = prefs.highlightTerms; s.onchange = () => set('highlightTerms', s.checked, false); return s; })()),
        h('div', { class: 'set-row' }, h('label', null, 'Velocità voce'), seg('ttsRate', [[0.8, 'Lenta'], [1, 'Normale'], [1.2, 'Veloce']], false)),
        voiceRow(),
      );
    });
  },

  account() {
    Sheet.open('Account e sincronizzazione', body => {
      if (!Cloud.configured()) {
        body.append(h('p', { class: 'note' }, 'Supabase non è configurato: libri e progressi restano solo su questo dispositivo. Inserisci URL e chiave pubblica del tuo progetto (Supabase › Project Settings › API) oppure scrivili in config.js.'));
        const url = h('input', { type: 'url', placeholder: 'https://xxxx.supabase.co' });
        const key = h('input', { type: 'text', placeholder: 'chiave anon / publishable' });
        body.append(h('label', { class: 'field' }, h('span', null, 'URL progetto'), url), h('label', { class: 'field' }, h('span', null, 'Chiave pubblica'), key),
          h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => {
            if (!url.value.trim() || !key.value.trim()) return toast('Compila entrambi i campi');
            localStorage.setItem('br_sb_url', url.value.trim()); localStorage.setItem('br_sb_key', key.value.trim()); location.reload();
          } }, 'Salva e ricarica')));
      } else if (!Cloud.user) {
        body.append(h('p', { class: 'note' }, 'Accedi per sincronizzare libri, pacchetti, progressi e capitoli letti tra i tuoi dispositivi.'));
        const email = h('input', { type: 'email', autocomplete: 'username', placeholder: 'email' });
        const pw = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'password' });
        const go = async signup => {
          if (!email.value || !pw.value) return toast('Inserisci email e password');
          const fn = signup ? Cloud.sb.auth.signUp({ email: email.value.trim(), password: pw.value }) : Cloud.sb.auth.signInWithPassword({ email: email.value.trim(), password: pw.value });
          const { data, error } = await fn;
          if (error) return toast(error.message, 5000);
          if (signup && !data.session) toast('Account creato: conferma dal link ricevuto via email, poi accedi.', 6000);
          else { toast('Accesso effettuato'); Sheet.close(); }
        };
        body.append(h('label', { class: 'field' }, h('span', null, 'Email'), email), h('label', { class: 'field' }, h('span', null, 'Password'), pw),
          h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => go(true) }, 'Crea account'), h('button', { class: 'btn primary', onclick: () => go(false) }, 'Accedi')));
      } else {
        body.append(h('p', null, 'Connesso come ', h('b', null, Cloud.user.email)),
          h('div', { class: 'row', style: { justifyContent: 'flex-start' } },
            h('button', { class: 'btn primary', onclick: () => Cloud.syncAll().then(() => toast('Sincronizzato')) }, 'Sincronizza ora'),
            h('button', { class: 'btn ghost', onclick: async () => { await Cloud.sb.auth.signOut(); Cloud.user = null; Cloud.badge(); Sheet.refresh(); } }, 'Esci')));
      }
      body.append(h('div', { class: 'section-title' }, 'Lettura'),
        h('ul', { class: 'list' }, h('li', null, h('button', { onclick: () => Panels.style() }, h('span', { class: 'grow ttl' }, 'Aa  Aspetto del testo')))));
      if (Cloud.configured() && localStorage.getItem('br_sb_url')) body.append(h('div', { class: 'row', style: { marginTop: '20px' } },
        h('button', { class: 'btn small ghost', onclick: () => { localStorage.removeItem('br_sb_url'); localStorage.removeItem('br_sb_key'); location.reload(); } }, 'Rimuovi configurazione Supabase')));
      body.append(h('div', { class: 'section-title' }, 'Assistenza'),
        h('div', { class: 'set-row' }, h('label', null, 'Diagnostica tocchi (mostra a schermo cosa riceve l\'app)'), (() => { const s = h('input', { type: 'checkbox', class: 'switch' }); s.checked = Debug.on; s.onchange = () => Debug.set(s.checked); return s; })()));
      body.append(h('p', { class: 'note', style: { marginTop: '24px' } }, 'Book Reader · i file EPUB devono essere senza DRM.'));
    });
  },
};

function lightbox(src) { const lb = $('#lightbox'); lb.querySelector('img').src = src; lb.hidden = false; }

/* ========================================================== AI TOOLS */
const AITools = {
  async chaptersOf(meta) {
    // apre il libro "al volo" per leggere indice e testo
    let blob = await DB.get('files', meta.id + ':epub');
    if (!blob && Cloud.user && meta.epubPath) blob = await Cloud.download(meta.epubPath);
    if (!blob) throw new Error('File del libro non disponibile');
    const book = ePub(await blob.arrayBuffer()); await book.ready;
    const all = flattenToc(book.navigation.toc);
    const base = Array.isArray(meta.chapterSel) && meta.chapterSel.length
      ? meta.chapterSel.map((href, i) => { const t = all.find(x => x.href === href); return { n: i + 1, title: t ? t.label : href, href }; })
      : detectChapters(book);
    const chapters = base.map(c => ({ n: c.n, title: c.title, href: c.href, spine: spineIndexOf(book, c.href) }));
    return { book, chapters };
  },
  /** Piano dei blocchi: riassunti a gruppi di 10 capitoli, schede a gruppi di 5. */
  blocks(n) {
    const out = [], rng = (a, b) => (a === b ? `del capitolo ${a}` : `dei capitoli ${a}–${b}`);
    for (let a = 1; a <= n; a += 10) { const b = Math.min(n, a + 9); out.push({ kind: 'summaries', a, b, label: (a === 1 ? '"book" + "chapters" + ' : '') + 'riassunti ' + rng(a, b) }); }
    for (let a = 1; a <= n; a += 5) { const b = Math.min(n, a + 4); out.push({ kind: 'entities', a, b, label: 'schede ' + rng(a, b) }); }
    return out;
  },
  prompt(meta, chapters) {
    const n = chapters.length, blocks = this.blocks(n);
    return `Sei un assistente che prepara materiale di supporto alla lettura SENZA SPOILER.
Libro: «${meta.title}»${meta.author ? ' di ' + meta.author : ''}.
Ti allego il testo completo del libro, diviso per capitoli. Lavora SOLO su quel testo.

COME LAVORARE
Il materiale è lungo, quindi lo produrrai a BLOCCHI, uno per risposta. Ogni risposta deve contenere SOLO un JSON valido (nessun testo prima o dopo, nessun commento). Salverò ogni risposta come file separato (parte-1.json, parte-2.json, …) e li caricherò tutti nell'app, che li unisce automaticamente.

Piano dei blocchi:
${blocks.map((x, i) => `  ${i + 1}. ${x.label}`).join('\n')}

Rispondi ora con il blocco 1. Quando scrivo «continua», rispondi con il blocco successivo. Se scrivo «rifai», rigenera da capo l'ultimo blocco.
Se un blocco è troppo lungo per una sola risposta, fermati dopo un riassunto o una scheda completi, chiudi correttamente il JSON e, quando scrivo «continua», prosegui con il resto dello stesso blocco in un nuovo JSON (senza ripetere ciò che hai già scritto).

${this.structure(false)}${this.rules(chapters)}`;
  },
  structure(claude) {
    return claude ? `STRUTTURA DEL FILE
{
  "format": "bookreader-companion",
  "version": 1,
  "language": "it-IT",
  "book": { "title": "...", "author": "..." },
  "chapters": [ { "n": 1, "title": "...", "href": "..." } ],
  "summaries": [ { "chapter": 1, "title": "...", "text": "..." } ],
  "entities": [
    {
      "id": "nome-breve-senza-spazi",
      "type": "personaggio | luogo | evento | termine | oggetto | gruppo",
      "first_appearance": 1,
      "names": [ { "text": "Nome come appare nel testo", "from": 1 }, { "text": "anello", "from": 5, "match": false } ],
      "versions": [
        { "from": 1, "text": "Scheda completa con ciò che il lettore sa alla FINE del capitolo 1.", "fields": { "Ruolo": "...", "Stato": "..." } },
        { "from": 5, "text": "Scheda completa riscritta con ciò che il lettore sa alla FINE del capitolo 5." }
      ]
    }
  ]
}

` : `STRUTTURA DI UN BLOCCO (usa solo le chiavi che servono a quel blocco)
{
  "format": "bookreader-companion",
  "version": 1,
  "language": "it-IT",
  "book": { "title": "...", "author": "..." },
  "chapters": [ { "n": 1, "title": "...", "href": "..." } ],
  "summaries": [ { "chapter": 1, "title": "...", "text": "..." } ],
  "entities": [
    {
      "id": "nome-breve-senza-spazi",
      "type": "personaggio | luogo | evento | termine | oggetto | gruppo",
      "first_appearance": 1,
      "names": [ { "text": "Nome come appare nel testo", "from": 1 }, { "text": "anello", "from": 5, "match": false } ],
      "versions": [
        { "from": 1, "text": "Scheda completa con ciò che il lettore sa alla FINE del capitolo 1.", "fields": { "Ruolo": "...", "Stato": "..." } },
        { "from": 5, "text": "Scheda completa riscritta con ciò che il lettore sa alla FINE del capitolo 5." }
      ]
    }
  ]
}

- Blocchi di riassunti: solo "summaries" (il blocco 1 contiene anche "format", "version", "language", "book" e "chapters").
- Blocchi di schede per i capitoli A–B: in "entities" metti ogni entità che compare per la prima volta OPPURE cambia in modo rilevante nei capitoli A–B, e per ciascuna SOLO le versioni con "from" compreso tra A e B. Le entità già presentate in blocchi precedenti vanno riportate con lo STESSO "id", lo stesso "type" e lo stesso "first_appearance"; in "names" basta indicare i nomi nuovi emersi nei capitoli A–B (quelli già dati restano validi).

`;
  },
  rules(chapters) {
    return `REGOLE
1. "chapters": usa ESATTAMENTE questo elenco (stessi n, title e href):
${chapters.map(c => `   ${c.n}. ${c.title}  [href: ${c.href}]`).join('\n')}
2. USA SOLO IL TESTO ALLEGATO. Non usare nulla che sai del libro da altre fonti: film, serie, seguiti, prequel, altre traduzioni, enciclopedie, recensioni. Se un'informazione non è nel testo, non scriverla. Nomi, soprannomi e termini vanno scritti come in QUESTA traduzione.
3. "summaries": un riassunto per capitolo (chapter = n), di 120-250 parole. Ogni riassunto racconta SOLO quel capitolo, senza anticipare nulla dei successivi.
4. Ogni scheda ha una o più "versions". "from" = capitolo alla cui FINE quelle informazioni sono note al lettore. Ogni versione è COMPLETA: riscrivila per intero, non scrivere solo la differenza. Crea una nuova versione solo quando emerge qualcosa di nuovo e rilevante.
5. Una versione non deve MAI contenere, nemmeno come allusione, fatti rivelati dopo il suo capitolo "from". Esempio: se al cap. 2 muore A e solo al cap. 12 si scopre che l'assassino è B, la scheda di B fino alla versione del cap. 12 esclusa non deve suggerire nulla. Vale anche per "fields" e per i nomi.
6. "first_appearance" = capitolo in cui l'entità compare o viene davvero citata per la prima volta; la prima versione ha "from" uguale a "first_appearance". Non conta una parola uguale usata con un altro significato (un «anello di fumo» non è la prima apparizione dell'«anello» magico). Se il narratore anticipa brevemente qualcosa che accadrà, la versione dice solo ciò che il narratore ha detto.
7. "names": scrivi i nomi ESATTAMENTE come compaiono nel testo (servono per renderli cliccabili). Se un vero nome, un soprannome o un'identità viene rivelato più avanti, aggiungilo con il suo "from". Per i nomi che sono anche parole comuni (per esempio anello, mappa, chiave, porta, montagna, re) aggiungi "match": false: la scheda resterà consultabile dall'elenco, ma la parola non verrà evidenziata nel testo.
8. "fields" (facoltativo): poche informazioni brevi valide in quella versione, come "Razza", "Ruolo", "Famiglia", "Stato". Seguono le stesse regole anti-spoiler.
9. Includi i personaggi principali e i secondari ricorrenti, i luoghi importanti, gli eventi chiave, gli oggetti e i termini specifici del libro.
10. "id": minuscolo, senza spazi né accenti (es. "bilbo", "gran-burrone"), sempre lo stesso anche tra file o blocchi diversi.
11. Testo semplice; puoi usare **grassetto** e *corsivo*; separa i paragrafi con una riga vuota.
12. Non inserire riferimenti a immagini o file audio.
13. Ogni versione è CUMULATIVA: contiene tutta la storia dell'entità fino al suo capitolo "from" (le tappe vecchie si possono condensare, non cancellare), più le novità. Si toglie solo ciò che il testo smentisce.
14. Due entità che il lettore crede distinte (es. «il killer» e Guido Ferri): due schede. Quando il libro presenta come CERTO che sono la stessa (lo afferma il narratore, una confessione, una prova definitiva), aggiungi alla scheda che scompare "merge": { "into": "id-dell-altra", "from": N } e scrivi nell'altra una versione dal capitolo N che unisce le due storie. Ipotesi, sospetti e indizi NON bastano: scrivili solo come tali nel testo. Se più avanti la certezza viene smentita al capitolo M, usa "merge": [{ "into": "...", "from": N, "until": M }] e scrivi in entrambe le schede una versione dal capitolo M. La scheda fusa non ha versioni tra N e M, e i suoi nomi non vanno copiati nell'altra.
`;
  },
  /** Prompt per Claude: lavora direttamente sull'EPUB allegato e consegna un unico file verificato. */
  promptClaude(meta, chapters) {
    return `Prepara il pacchetto per l'app Book Reader (riassunti per capitolo e schede senza spoiler) del libro che ti allego in formato EPUB: «${meta.title}»${meta.author ? ' di ' + meta.author : ''}.

Se hai la skill «pacchetto-book-reader», seguila. Altrimenti procedi così:
- estrai il testo dall'EPUB con i tuoi strumenti e usa SOLO quel testo;
- usa esattamente i capitoli elencati qui sotto;
- leggi un capitolo alla volta, in ordine, e scrivi subito in un file il suo riassunto e le schede nuove o aggiornate, prima di passare al capitolo successivo;
- alla fine unisci tutto in un unico JSON e verificalo: JSON valido, ogni nome presente nel testo, nessun nome o fatto mostrato prima del capitolo in cui il lettore lo incontra, nessun riassunto o scheda che citi personaggi, luoghi o oggetti non ancora incontrati;
- consegnami un unico file companion.json da scaricare.

${this.structure(true)}${this.rules(chapters)}`;
  },
  async show(meta) {
    let data;
    try { toast('Preparo…', 1500); data = await this.chaptersOf(meta); }
    catch (e) { toast(e.message, 4000); return; }
    const { book, chapters } = data;
    const render = body => {
      const nb = this.blocks(chapters.length).length;
      body.append(h('div', { class: 'section-title' }, 'Con Claude (consigliato)'),
        h('ol', { class: 'note', style: { paddingLeft: '20px', marginTop: '4px' } },
          h('li', null, 'Apri una chat con Claude e allega il file EPUB del libro.'),
          h('li', null, 'Incolla il prompt: Claude legge il libro capitolo per capitolo, verifica il risultato e ti consegna un unico file companion.json. Se hai aggiunto la skill «pacchetto-book-reader», basta anche scrivere «prepara il pacchetto per questo libro».'),
          h('li', null, 'Scarica il file e caricalo da «Carica pacchetto».')),
        h('div', { class: 'row', style: { justifyContent: 'flex-start', margin: '6px 0 14px' } },
          h('button', { class: 'btn primary', onclick: () => copyOrSave(this.promptClaude(meta, chapters), 'prompt-' + slug(meta.title) + '-claude.txt') }, 'Copia prompt per Claude')),
        h('div', { class: 'section-title' }, 'Con altre AI (a blocchi)'));
      body.append(h('ol', { class: 'note', style: { paddingLeft: '20px', marginTop: '4px' } },
          h('li', null, 'Copia il prompt e incollalo in una chat con un\'AI (Claude, ChatGPT, Gemini…).'),
          h('li', null, 'Allega il testo del libro diviso per capitoli (pulsante qui sotto).'),
          h('li', null, `L'AI risponde a blocchi: ${nb} in tutto. Salva ogni risposta come file .json (parte-1.json, parte-2.json…) e scrivi «continua» per il blocco successivo.`),
          h('li', null, 'Carica i file da «Carica pacchetto»: tutti insieme o man mano. L\'app li unisce e ti dice cosa manca.')),
        h('p', { class: 'note' }, 'Gli audio si aggiungono dopo, da «Audio».'),
        h('div', { class: 'section-title' }, `Capitoli rilevati dall'indice (${chapters.length})`));
      const ul = h('ul', { class: 'list' });
      chapters.forEach(c => ul.append(h('li', null, h('div', { class: 'li' }, h('span', { class: 'grow' }, h('div', { class: 'ttl' }, `${c.n}. ${c.title}`), h('div', { class: 'sub' }, c.href + (c.spine < 0 ? ' · non trovato' : '')))))));
      body.append(h('div', { class: 'row', style: { justifyContent: 'flex-start', margin: '10px 0' } },
        h('button', { class: 'btn ghost', onclick: () => copyOrSave(this.prompt(meta, chapters), 'prompt-' + slug(meta.title) + '-altre-ai.txt') }, 'Copia prompt'),
        h('button', { class: 'btn ghost', onclick: async () => { toast('Estraggo il testo…', 6000); const t = await this.fullText(book, chapters); saveText(slug(meta.title) + '-capitoli.txt', t); } }, 'Scarica testo per capitoli')),
        h('p', { class: 'note' }, 'Se l\'indice contiene voci che non sono capitoli (copertina, ringraziamenti…), puoi togliere quelle righe dal prompt prima di inviarlo: l\'app userà i capitoli scritti nel pacchetto.'), ul);
    };
    if (Sheet.isOpen()) Sheet.push('Strumenti AI', render); else Sheet.open('Strumenti AI', render);
  },
  async fullText(book, chapters) {
    const mapped = chapters.filter(c => c.spine >= 0);
    let out = '';
    for (let i = 0; i < mapped.length; i++) {
      const c = mapped[i], end = i + 1 < mapped.length ? mapped[i + 1].spine - 1 : book.spine.spineItems.length - 1;
      out += `\n\n===== CAPITOLO ${c.n}: ${c.title} [href: ${c.href}] =====\n\n`;
      for (let s = c.spine; s <= end; s++) {
        const item = book.spine.get(s);
        try { await item.load(book.load.bind(book)); out += sectionText(item.document) + '\n'; item.unload(); } catch (e) { console.warn(e); }
      }
    }
    return out.trim();
  },
};
/** Testo leggibile di un capitolo (paragrafi separati da righe vuote). */
function sectionText(doc) {
  if (!doc || !doc.body) return '';
  const blocks = doc.body.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, dt, dd');
  let t = blocks.length ? [...blocks].filter(b => !b.querySelector('p, li')).map(b => b.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n') : doc.body.textContent;
  return unshy(t).replace(/\n{3,}/g, '\n\n').trim();
}
const slug = s => String(s || 'libro').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
async function copyOrSave(text, name) {
  try { await navigator.clipboard.writeText(text); toast('Prompt copiato'); }
  catch (e) { saveText(name, text); }
}
async function saveText(name, text) { return saveBlob(name, new Blob([text], { type: 'text/plain' })); }
async function saveBlob(name, blob) {
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = h('a', { href: URL.createObjectURL(file), download: name }); document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

/* Audio (capitoli e riassunti) e lettore: vedi audio.js */

/* ============================================================== INIT */
function bind() {
  $('#btnAddBook').onclick = () => Library.pickEpub();
  $('#btnAccount').onclick = () => Panels.account();
  $('#btnBack').onclick = () => history.back();
  $('#btnToc').onclick = () => Panels.toc();
  $('#btnSummaries').onclick = () => Panels.summaries();
  $('#btnCards').onclick = () => Panels.cards();
  $('#btnMarks').onclick = () => Panels.marks();
  $('#btnSearch').onclick = () => { ReaderMenu.close(); Panels.search(); };
  $('#btnStyle').onclick = () => { ReaderMenu.close(); Panels.style(); };
  $('#btnReaderMenu').onclick = e => { e.stopPropagation(); ReaderMenu.toggle(); };
  document.addEventListener('pointerdown', e => { if (!e.target.closest('#readerMenu, #btnReaderMenu')) ReaderMenu.close(); }, true);
  ['footLeft', 'footMid', 'footRight'].forEach(id => $('#' + id).addEventListener('click', e => { e.stopPropagation(); Foot.cycle(id); }));
  $('#bmRibbon').onclick = e => { e.stopPropagation(); Reader.toggleBookmark(); };
  $('#sheetClose').onclick = () => Sheet.close();
  $('#sheetBack').onclick = () => Sheet.back();
  $('#sheetBackdrop').onclick = () => Sheet.close();
  $('#lightbox').onclick = () => ($('#lightbox').hidden = true);
  // tocchi e swipe sui margini (fuori dall'area del testo)
  const rd = $('#reader');
  rd.addEventListener('scroll', () => { if (rd.scrollTop || rd.scrollLeft) { rd.scrollTop = 0; rd.scrollLeft = 0; } }); // la pagina di lettura non deve mai scorrere
  const outside = t => t.closest('.bar, #chapterEnd, #selBar, #player, #plFab, #bmRibbon, #readerMenu, .run-foot > span');
  Gesture.attach(rd, { name: 'margine', toScreenX: x => x, onTap: (x, y, target) => { if (outside(target)) return false; Reader.tapAt(x); return true; }, skip: target => !!outside(target) });
  rd.addEventListener('click', e => { if (outside(e.target) || Gesture.recentTouch()) return; Reader.tapAt(e.clientX); });
  $('#selBar').addEventListener('click', e => { const b = e.target.closest('button'); if (b) Reader.selAction(b.dataset.act); });
  const slider = $('#progressSlider');
  RangeTip.attach(slider, v => positionLabel(v / 1000));
  slider.addEventListener('change', () => {
    const L = Reader.book && Reader.book.locations;
    if (!L || !L.length()) { toast('Calcolo delle posizioni in corso…'); return; }
    Reader.rendition.display(L.cfiFromPercentage(slider.value / 1000));
  });
  document.addEventListener('keyup', e => { if (!$('#reader').hidden && !Sheet.isOpen() && !Dialog.isOpen()) Reader.onKey(e); });
  window.addEventListener('popstate', () => {
    if (Dialog.isOpen()) return;
    if (!$('#lightbox').hidden) { $('#lightbox').hidden = true; history.pushState({ reader: 1 }, ''); return; }
    if (Sheet.isOpen()) { Sheet.close(); history.pushState({ reader: 1 }, ''); return; }
    if (!$('#reader').hidden) Reader.close();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (Reader.meta) Reader.persist(); }
    else if ($('#reader').hidden) Cloud.syncAll(); else Reader.syncRemote();
  });
  window.addEventListener('online', () => { Cloud.badge(); Cloud.syncAll(); });
  // computer: tornando sulla finestra (anche se non era nascosta) si riprende posizione e segni dall'altro dispositivo
  let lastFocusSync = 0;
  window.addEventListener('focus', () => { if (Date.now() - lastFocusSync < 10000) return; lastFocusSync = Date.now(); if (!$('#reader').hidden) Reader.syncRemote(); });
  window.addEventListener('offline', () => Cloud.badge());
}

function installHint() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone || localStorage.getItem('br_hint_done')) return;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const el = $('#installHint');
  el.innerHTML = (ios ? 'Per usarla come un\'app: tocca <b>Condividi</b> e poi <b>Aggiungi alla schermata Home</b>.' : 'Per usarla come un\'app: dal menu del browser scegli <b>Aggiungi a schermata Home</b> / <b>Installa app</b>.') + ' <a href="#" id="hintClose">Ok</a>';
  el.hidden = false;
  $('#hintClose').onclick = e => { e.preventDefault(); localStorage.setItem('br_hint_done', '1'); el.hidden = true; };
}

(async function init() {
  applyChromeTheme();
  bind();
  installHint();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  Cloud.init();
  hydrateIcons();
  await Library.purgeOrphans();
  await Library.render();
  // se l'app è stata chiusa mentre si leggeva, riapre lo stesso libro all'ultima pagina vista
  let last = null; try { last = localStorage.getItem('br_last_open'); } catch (e) {}
  if (last && await DB.get('meta', last) && await DB.get('files', last + ':epub')) {
    try { await Reader.open(last); } catch (e) { console.warn('riapertura', e); try { localStorage.removeItem('br_last_open'); } catch (_) {} if (!$('#reader').hidden) Reader.close(); }
  }
  window.BR = { Reader, Library, Cloud, Companion, DB, Panels }; // utile per debug
})();
