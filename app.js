'use strict';
const $ = id => document.getElementById(id);
const LOCK_AFTER = 60_000;
const DEFAULTS = [
  [1, 0, 'Balance: Lege ein zusammengerolltes Paar Socken auf deinen steifen Penis und halte es 30 Sekunden oben.', 'balance'],
  [1, 0, 'Handtuchhalter: Hänge einen Waschlappen darüber und halte ihn 20 Sekunden ohne Hände.', 'balance'],
  [1, 5, 'Langsam anfangen: 5 Minuten nur mit den Fingerspitzen, ohne fest zuzugreifen.', 'technik'],
  [1, 0, 'Verkleidung: Bastle ihm aus Papier einen kleinen Hut und setz ihn auf.', 'spass'],
  [1, 0, 'Muskelspiel: Lass ihn 20-mal hintereinander ohne Hände wippen.', 'spass'],
  [2, 10, 'Ausdauer: Berühre dich 10 Minuten lang, ohne zu kommen.', 'ausdauer'],
  [2, 8, 'Falsche Hand: 8 Minuten nur mit deiner schwächeren Hand.', 'technik'],
  [2, 6, 'Zeitlupe: 6 Minuten so langsam wie möglich. Schneller werden zählt nicht.', 'technik'],
  [2, 0, 'Edging: Bring dich 2-mal kurz vor den Höhepunkt und hör jeweils rechtzeitig auf.', 'edging'],
  [2, 0, 'Schweres Handtuch: Halte ein kleines, trockenes Handtuch 30 Sekunden ohne Hände.', 'balance'],
  [3, 20, 'Langstrecke: Bleib 20 Minuten erregt, ohne zu kommen. Kurze Pausen sind erlaubt.', 'ausdauer'],
  [3, 0, 'Edging-Serie: Bring dich 5-mal kurz vor den Höhepunkt, mit je einer Minute Pause.', 'edging'],
  [3, 10, 'Freihändig: Bleib 10 Minuten nur mit Fantasie erregt, ohne dich zu berühren.', 'ausdauer'],
  [3, 15, 'Stopp und Start: 15 Minuten im Wechsel, eine Minute berühren und eine Minute Pause.', 'technik']
];

let db, key, state, stream, shot, editId, viewed, picking = false, hiddenAt = 0, facing = 'environment', wakeLock;
const urls = new Set();

/* ---------- Speicher ---------- */
const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('tagwerk', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('meta'); r.result.createObjectStore('photos'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const tx = (stores, mode, fn) => new Promise((ok, no) => {
  const t = db.transaction(stores, mode);
  const r = fn(t);
  t.oncomplete = () => ok(r && r.result);
  t.onerror = t.onabort = () => no(t.error);
});
const get = (store, id) => tx([store], 'readonly', t => t.objectStore(store).get(id));

/* ---------- Verschlüsselung ---------- */
async function deriveKey(pin, salt) {
  const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 }, raw,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ct: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes) };
}
const unseal = (box, k = key) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.iv }, k, box.ct);
const sealState = s => seal(new TextEncoder().encode(JSON.stringify(s)));

// Änderungen laufen nacheinander und gelten erst, wenn sie gespeichert sind.
let queue = Promise.resolve();
function commit(change, photo) {
  const run = queue.then(async () => {
    const next = structuredClone(state);
    change(next);
    const box = await sealState(next);
    const sealedPhoto = photo && photo.bytes && await seal(photo.bytes);
    await tx(['meta', 'photos'], 'readwrite', t => {
      t.objectStore('meta').put(box, 'state');
      if (sealedPhoto) t.objectStore('photos').put(sealedPhoto, photo.id);
      if (photo && photo.remove) t.objectStore('photos').delete(photo.remove);
    });
    if (state) state = next;
  });
  queue = run.catch(() => {});
  return run;
}

/* ---------- Sperre ---------- */
async function showLock() {
  const fresh = !(await get('meta', 'salt'));
  $('lockHint').textContent = fresh
    ? 'Lege eine PIN mit mindestens 6 Zeichen fest. Vergisst du sie, sind die Daten verloren.'
    : 'Gib deine PIN ein.';
  $('pin2Wrap').hidden = !fresh;
  $('wipeLock').hidden = fresh;
  $('pinBtn').textContent = fresh ? 'PIN festlegen' : 'Öffnen';
  $('pinForm').reset();
  $('pinError').textContent = '';
  $('app').hidden = true;
  $('lock').hidden = false;
}
function lock() {
  stopBeat(); closeCamera(); closeViewer();
  key = state = undefined;
  resetTaskForm();
  for (const id of ['taskList', 'logList']) $(id).replaceChildren();
  $('taskText').textContent = $('sText').textContent = '';
  keepAwake();
  showLock();
}
$('pinForm').onsubmit = async e => {
  e.preventDefault();
  const pin = $('pin').value, err = $('pinError');
  err.textContent = '';
  $('pinBtn').disabled = true;
  try {
    let salt = await get('meta', 'salt');
    if (!salt) {
      if (pin.length < 6) { err.textContent = 'Die PIN braucht mindestens 6 Zeichen.'; return; }
      if (pin !== $('pin2').value) { err.textContent = 'Die beiden PINs stimmen nicht überein.'; return; }
      salt = crypto.getRandomValues(new Uint8Array(16));
      key = await deriveKey(pin, salt);
      const first = {
        points: 0, streak: 0, lastDay: null, level: 0, autoDelete: false, current: null, log: [],
        tasks: DEFAULTS.map(([level, minutes, text, cat]) => ({ id: crypto.randomUUID(), level, minutes, text, cat }))
      };
      upgrade(first);
      const box = await sealState(first);
      await tx(['meta'], 'readwrite', t => { t.objectStore('meta').put(salt, 'salt'); t.objectStore('meta').put(box, 'state'); });
      state = first;
      navigator.storage?.persist?.();
    } else {
      const k = await deriveKey(pin, salt);
      let plain;
      try { plain = await unseal(await get('meta', 'state'), k); }
      catch { err.textContent = 'Falsche PIN.'; $('pin').select(); return; }
      key = k;
      state = upgrade(JSON.parse(new TextDecoder().decode(plain)));
    }
    $('pinForm').reset();
    $('lock').hidden = true;
    $('app').hidden = false;
    show('today');
  } catch (x) {
    err.textContent = 'Das hat nicht geklappt: ' + x.message;
  } finally { $('pinBtn').disabled = false; }
};
async function wipe() {
  if (!confirm('Alle Fotos, Videos, Aufgaben und Punkte endgültig löschen? Das lässt sich nicht rückgängig machen.')) return;
  await queue;
  await tx(['meta', 'photos'], 'readwrite', t => { t.objectStore('meta').clear(); t.objectStore('photos').clear(); });
  lock();
}
$('wipe').onclick = $('wipeLock').onclick = () => guard(wipe);
$('lockBtn').onclick = lock;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    $('cover').hidden = false; // verdeckt den Inhalt in der App-Übersicht
    if (stream) closeCamera();
  } else {
    if (key && !picking && Date.now() - hiddenAt > LOCK_AFTER) lock();
    $('cover').hidden = true;
    keepAwake();
  }
});

/* ---------- Anzeige ---------- */
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 3500);
}
async function guard(fn) {
  try { await fn(); } catch (x) { toast('Fehler: ' + (x.message || x)); }
}
function show(view) {
  for (const b of document.querySelectorAll('nav button')) {
    const on = b.dataset.view === view;
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    $('view-' + b.dataset.view).hidden = !on;
  }
  render();
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => show(b.dataset.view);
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
const dayKey = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const yesterday = () => { const d = new Date(); d.setDate(d.getDate() - 1); return dayKey(d); };
const worth = t => t.points ?? t.level * 10;
const describe = t => `${t.level ? `Stufe ${t.level} · ` : ''}${CATS[t.cat] ? CATS[t.cat] + ' · ' : ''}${worth(t)} Punkte${t.minutes ? ` · ${t.minutes} Min.` : ''}`;

function render() {
  if (!state) return;
  $('points').textContent = state.points;
  $('streak').textContent = [dayKey(), yesterday()].includes(state.lastDay) ? state.streak : 0;
  $('level').value = state.level;
  $('autoDel').checked = state.autoDelete;
  const c = state.current;
  $('idle').hidden = !!c || !!state.session;
  $('active').hidden = !c;
  renderPlay();
  if (c) { $('taskMeta').textContent = describe(c); $('taskText').textContent = c.text; }
  tick();

  $('taskList').replaceChildren(...state.tasks.map(t => {
    const li = el('li'), act = el('div', null, 'actions');
    const ed = el('button', 'Bearbeiten'), del = el('button', 'Löschen', 'danger');
    ed.onclick = () => {
      editId = t.id;
      $('tText').value = t.text; $('tLevel').value = t.level; $('tMin').value = t.minutes; $('tCat').value = t.cat;
      $('tSave').textContent = 'Speichern'; $('tCancel').hidden = false;
      $('tText').focus();
    };
    del.onclick = () => guard(async () => {
      if (!confirm('Diese Aufgabe löschen?')) return;
      await commit(s => { s.tasks = s.tasks.filter(x => x.id !== t.id); });
      if (editId === t.id) resetTaskForm();
      render();
    });
    act.append(ed, del);
    li.append(el('p', t.text), el('p', describe(t), 'muted'), act);
    return li;
  }));

  $('logEmpty').hidden = state.log.length > 0;
  $('logList').replaceChildren(...state.log.map(l => {
    const li = el('li');
    li.append(el('p', l.text), el('p', `${new Date(l.at).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })} · ${l.points} Punkte`, 'muted'));
    if (l.photo) {
      const act = el('div', null, 'actions'), b = el('button', isVideo(l.type) ? 'Video ansehen' : 'Foto ansehen');
      b.onclick = () => guard(() => openViewer(l.photo, l.type));
      act.append(b); li.append(act);
    }
    return li;
  }));
}

/* ---------- Aufgabe und Timer ---------- */
$('level').onchange = () => guard(() => commit(s => { s.level = +$('level').value; }));
$('draw').onclick = () => guard(async () => {
  const level = +$('level').value;
  let pool = state.mode === 'dice' ? [rollDice(level)].filter(Boolean)
    : state.tasks.filter(t => (!level || t.level === level) && allowed(t.cat));
  if (!pool.length) return toast('Keine passende Aufgabe. Ändere die Stufe oder schalte unter „Mehr“ Kategorien ein.');
  if (pool.length > 1) pool = pool.filter(t => t.id !== state.lastTask);
  const t = pool[Math.floor(Math.random() * pool.length)];
  await commit(s => { s.current = { ...t, endsAt: null }; s.lastTask = t.id; applyTempo(s, t); });
  render();
});
$('startTimer').onclick = () => guard(async () => {
  await commit(s => { s.current.endsAt = Date.now() + s.current.minutes * 60_000; });
  tick(); keepAwake();
});
$('skip').onclick = () => guard(async () => {
  await commit(s => { s.current = null; });
  stopBeat(); render(); keepAwake();
});
let wasRunning = false;
function tick() {
  tickSession();
  const c = state && state.current;
  if (!c) { wasRunning = false; return; }
  const left = c.endsAt ? Math.max(0, Math.ceil((c.endsAt - Date.now()) / 1000)) : c.minutes * 60;
  const waiting = c.minutes > 0 && left > 0;
  $('clock').hidden = !c.minutes;
  $('clock').textContent = left ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Geschafft!';
  $('startTimer').hidden = !c.minutes || !!c.endsAt;
  $('openCam').disabled = $('pick').disabled = waiting;
  if (wasRunning && !waiting) { navigator.vibrate?.([200, 100, 200]); keepAwake(); }
  wasRunning = waiting && !!c.endsAt;
}
setInterval(tick, 500);
async function keepAwake() {
  const needed = () => !!state && (beatOn || state.current?.endsAt > Date.now() || !!state.session?.endsAt);
  if (!needed()) { wakeLock?.release(); wakeLock = null; return; }
  if (document.hidden || (wakeLock && !wakeLock.released)) return;
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
    if (!needed()) { wakeLock?.release(); wakeLock = null; }
  } catch { /* nicht verfügbar */ }
}

/* ---------- Beweisfoto ---------- */
async function startStream() {
  stopStream();
  const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 } }, audio: false });
  if (!key || $('camera').hidden) { s.getTracks().forEach(t => t.stop()); return; }
  stream = s;
  $('video').srcObject = s;
}
function stopStream() {
  stream?.getTracks().forEach(t => t.stop());
  stream = undefined;
  $('video').srcObject = null;
}
function drop(img) {
  const u = img.getAttribute('src');
  if (u) { URL.revokeObjectURL(u); urls.delete(u); }
  img.removeAttribute('src');
  if (u && img.load) img.load();
}
function put(img, blob) {
  drop(img);
  const u = URL.createObjectURL(blob);
  urls.add(u); img.src = u;
}
function closeCamera() {
  cancelRec(); stopStream(); shot = undefined; drop($('preview')); drop($('previewVid')); $('camera').hidden = true;
}
function cameraMode(live) {
  $('camera').hidden = false;
  $('video').hidden = $('camBar').hidden = !live;
  $('okBar').hidden = live;
  const film = !live && isVideo(shot.type);
  $('preview').hidden = live || film;
  $('previewVid').hidden = !film;
}
$('openCam').onclick = async () => {
  stopBeat(); cameraMode(true);
  try { await startStream(); }
  catch { closeCamera(); toast('Kein Zugriff auf die Kamera. Erlaube ihn in Chrome oder wähle ein Foto aus.'); }
};
$('flip').onclick = () => guard(() => { facing = facing === 'user' ? 'environment' : 'user'; return startStream(); });
$('camClose').onclick = $('retake').onclick = closeCamera;

/* Video: nur aus der App-Kamera, ohne Ton und ohne Standortdaten. */
const MAX_VIDEO = 60;
const isVideo = type => !!type && type.startsWith('video/');
let rec, recTimer;
function recUi(on) {
  $('shoot').disabled = $('flip').disabled = on;
  $('record').textContent = on ? 'Stopp' : 'Video';
  $('recTime').textContent = '';
}
function cancelRec() {
  const r = rec;
  rec = undefined;
  clearInterval(recTimer);
  if (r && r.state !== 'inactive') r.stop();
  recUi(false);
}
$('record').onclick = () => guard(() => {
  if (rec) { if (rec.state !== 'inactive') rec.stop(); return; }
  if (!stream) throw new Error('Die Kamera ist noch nicht bereit.');
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find(t => window.MediaRecorder?.isTypeSupported(t));
  if (!type) throw new Error('Dieser Browser kann keine Videos aufnehmen.');
  const r = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2_500_000 }), parts = [], began = Date.now();
  r.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
  r.onstop = () => {
    if (rec !== r) return; // abgebrochen oder gesperrt: nichts behalten
    cancelRec(); stopStream();
    if (!parts.length) { closeCamera(); toast('Das Video ist leer. Bitte noch einmal aufnehmen.'); return; }
    shot = new Blob(parts, { type: type.split(';')[0] });
    put($('previewVid'), shot);
    cameraMode(false);
  };
  r.start(1000);
  rec = r;
  recUi(true);
  const show = () => {
    const s = Math.floor((Date.now() - began) / 1000);
    $('recTime').textContent = `● ${s} von ${MAX_VIDEO} Sekunden`;
    if (s >= MAX_VIDEO && r.state !== 'inactive') r.stop();
  };
  show();
  recTimer = setInterval(show, 250);
});

// Neu gezeichnet: Dadurch fallen Standort und andere Metadaten weg.
async function capture(source, w, h) {
  if (!w || !h) throw new Error('Die Kamera ist noch nicht bereit.');
  const f = Math.min(1, 1920 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * f); c.height = Math.round(h * f);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Das Foto konnte nicht verarbeitet werden.');
  if (!key) return;
  stopStream();
  shot = blob;
  put($('preview'), blob);
  cameraMode(false);
}
$('shoot').onclick = () => guard(() => capture($('video'), $('video').videoWidth, $('video').videoHeight));
$('pick').onclick = () => { stopBeat(); picking = true; $('file').click(); };
$('file').addEventListener('cancel', () => { picking = false; });
$('file').onchange = () => guard(async () => {
  picking = false;
  const f = $('file').files[0];
  $('file').value = '';
  if (!f || !key) return;
  let bmp;
  try { bmp = await createImageBitmap(f); } catch { throw new Error('Dieses Bild kann nicht gelesen werden.'); }
  await capture(bmp, bmp.width, bmp.height);
  bmp.close();
});
$('confirm').onclick = () => guard(async () => {
  if (!shot || !state.current) return;
  $('confirm').disabled = true;
  try {
    const keep = !state.autoDelete, id = crypto.randomUUID(), pts = worth(state.current);
    const bytes = keep ? await shot.arrayBuffer() : null;
    await commit(s => {
      const today = dayKey();
      if (s.lastDay !== today) s.streak = s.lastDay === yesterday() ? s.streak + 1 : 1;
      s.lastDay = today;
      s.points += pts;
      s.log.unshift({ at: Date.now(), text: s.current.text, points: pts, photo: keep ? id : null, type: keep ? shot.type : null });
      s.current = null;
    }, keep ? { id, bytes } : null);
    closeCamera(); render();
    toast(`Erledigt: +${pts} Punkte`);
  } finally { $('confirm').disabled = false; }
});

async function openViewer(id, type = 'image/jpeg') {
  const box = await get('photos', id);
  if (!box) throw new Error('Beweis nicht gefunden.');
  const plain = await unseal(box);
  if (!key) return;
  viewed = id;
  const film = isVideo(type);
  put($(film ? 'viewVid' : 'viewImg'), new Blob([plain], { type: type || 'image/jpeg' }));
  $('viewImg').hidden = film;
  $('viewVid').hidden = !film;
  $('viewer').hidden = false;
}
function closeViewer() { viewed = undefined; drop($('viewImg')); drop($('viewVid')); $('viewer').hidden = true; }
$('viewClose').onclick = closeViewer;
$('viewDel').onclick = () => guard(async () => {
  if (!confirm('Diesen Beweis endgültig löschen? Die Punkte bleiben.')) return;
  const id = viewed;
  await commit(s => { for (const l of s.log) if (l.photo === id) l.photo = null; }, { remove: id });
  closeViewer(); render();
});

/* ---------- Eigene Aufgaben und Einstellungen ---------- */
function resetTaskForm() {
  editId = undefined;
  $('taskForm').reset();
  $('tCat').value = 'eigene';
  $('tSave').textContent = 'Hinzufügen';
  $('tCancel').hidden = true;
}
$('tCancel').onclick = resetTaskForm;
$('taskForm').onsubmit = e => {
  e.preventDefault();
  guard(async () => {
    const text = $('tText').value.trim();
    if (!text) return;
    const data = { text, cat: $('tCat').value, level: +$('tLevel').value, minutes: Math.floor(+$('tMin').value) || 0 };
    const id = editId;
    await commit(s => {
      if (id) Object.assign(s.tasks.find(t => t.id === id), data);
      else s.tasks.unshift({ id: crypto.randomUUID(), ...data });
    });
    resetTaskForm(); render(); toast('Aufgabe gespeichert.');
  });
};
$('autoDel').onchange = () => guard(() => commit(s => { s.autoDelete = $('autoDel').checked; }));

/* ---------- Start ---------- */
(async () => {
  if (!window.isSecureContext) {
    $('lock').hidden = false; $('pinForm').hidden = $('wipeLock').hidden = true;
    $('lockHint').textContent = 'Die App braucht eine sichere Adresse (HTTPS).';
    return;
  }
  db = await openDb();
  await showLock();
  navigator.serviceWorker?.register('sw.js').catch(() => {});
})().catch(x => { $('lock').hidden = false; $('lockHint').textContent = 'Der Speicher ist nicht verfügbar: ' + x.message; });
