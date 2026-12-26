'use strict';
/* Kategorien, Würfelmodus, geführte Session und Taktgeber. Nutzt die Helfer aus app.js. */
const CATS = { balance: 'Balance', ausdauer: 'Ausdauer', edging: 'Edging', technik: 'Technik', spass: 'Spaß', eigene: 'Eigene' };
const allowed = cat => !state.off.includes(cat);
const pick1 = list => list[Math.floor(Math.random() * list.length)];
const between = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

/* Ergänzt fehlende Felder, damit Daten aus der ersten Version weiter funktionieren. */
function upgrade(s) {
  s.off ??= [];
  s.mode ??= 'list';
  s.session ??= null;
  s.beat ??= { out: 'vib', bpm: 60, vary: false };
  for (const t of s.tasks) t.cat ??= DEFAULTS.find(d => d[2] === t.text)?.[3] || 'eigene';
  // Eine unterbrochene Session startet immer pausiert.
  if (s.session?.endsAt) {
    s.session.left = Math.max(1000, s.session.endsAt - Date.now());
    s.session.endsAt = null;
  }
  return s;
}

/* ---------- Würfelmodus ---------- */
const DICE = {
  action: ['Nur mit den Fingerspitzen', 'Nur mit deiner schwächeren Hand', 'Mit der ganzen Hand, aber ganz locker', 'Mit beiden Händen', 'Nur mit Daumen und Zeigefinger'],
  tempo: [
    { text: 'in Zeitlupe', bpm: 35 }, { text: 'gemütlich', bpm: 60 },
    { text: 'zügig', bpm: 90 }, { text: 'mit wechselndem Tempo', bpm: 60, vary: true }
  ],
  rule: [
    ['ausdauer', 'Nicht kommen.'],
    ['ausdauer', 'Bleib die ganze Zeit erregt, aber komm nicht.'],
    ['edging', 'Bring dich einmal kurz vor den Höhepunkt und hör rechtzeitig auf.'],
    ['edging', 'Werde zum Ende hin immer erregter und stopp kurz vorher.'],
    ['technik', 'Mach nach jeder Minute 10 Sekunden Pause.'],
    ['technik', 'Atme dabei die ganze Zeit langsam und tief.'],
    ['spass', 'Lass die Augen geschlossen.'],
    ['spass', 'Summ dabei ein Lied.']
  ],
  minutes: { 1: [3, 5], 2: [6, 10], 3: [12, 20] }
};
function rollDice(level, minutes) {
  const rules = DICE.rule.filter(r => allowed(r[0]));
  if (!rules.length) return null;
  const lv = level || between(1, 3), tempo = pick1(DICE.tempo), [cat, rule] = pick1(rules);
  return {
    id: 'dice', cat, level: lv, minutes: minutes || between(...DICE.minutes[lv]),
    text: `${pick1(DICE.action)}, ${tempo.text}. ${rule}`, bpm: tempo.bpm, vary: !!tempo.vary
  };
}
function applyTempo(s, t) {
  if (t.bpm) s.beat = { ...s.beat, bpm: t.bpm, vary: t.vary };
}

/* ---------- Geführte Session ---------- */
const PAUSE = 1, MIN_STEP = 3;
function planSession(total) {
  const steps = [], used = new Set();
  let rest = total;
  while (rest >= MIN_STEP) {
    const done = (total - rest) / total, level = done < 1 / 3 ? 1 : done < 2 / 3 ? 2 : 3;
    // Nach dem Schritt muss Platz für Pause und nächsten Schritt bleiben, oder es geht genau auf.
    const fits = m => m === rest || rest - m - PAUSE >= MIN_STEP;
    const pool = state.tasks.filter(t => allowed(t.cat) && !used.has(t.id))
      .map(t => ({ ...t, minutes: t.minutes || [3, 5, 8][t.level - 1] })).filter(t => fits(t.minutes));
    const list = pool.filter(t => t.level === level);
    const max = DICE.minutes[level][1];
    const free = [];
    for (let m = MIN_STEP; m <= Math.min(max, rest); m++) if (fits(m)) free.push(m);
    const dice = rollDice(level, free.length ? pick1(free) : rest);
    const step = list.length && (!dice || Math.random() < 0.5) ? pick1(list) : dice || (pool.length ? pick1(pool) : null);
    if (!step) break;
    used.add(step.id);
    if (steps.length) steps.push({ pause: true, minutes: PAUSE, text: 'Pause: Hände weg und durchatmen.' });
    steps.push(step);
    rest -= step.minutes + PAUSE;
  }
  return steps;
}
$('sessionStart').onclick = () => guard(async () => {
  const steps = planSession(+$('sessionLen').value);
  if (!steps.length) return toast('Dafür gibt es keine passenden Aufgaben. Schalte unter „Mehr“ Kategorien ein.');
  await commit(s => {
    s.session = { steps, i: 0, endsAt: null, left: steps[0].minutes * 60_000, points: 0, done: 0, spent: 0 };
    applyTempo(s, steps[0]);
  });
  render();
});
let moving = false;
async function nextStep(finished) {
  if (moving) return;
  moving = true;
  try {
    await commit(s => {
      const x = s.session;
      if (!x) return;
      const step = x.steps[x.i];
      if (finished && !step.pause) { x.points += step.level * 10; x.done++; x.spent += step.minutes; }
      x.i++;
      // Nach einer übersprungenen Aufgabe ist keine Pause nötig.
      if (!finished && x.steps[x.i]?.pause) x.i++;
      const next = x.steps[x.i];
      if (!next) return endSession(s);
      const running = !!x.endsAt;
      x.left = next.minutes * 60_000;
      x.endsAt = running ? Date.now() + x.left : null;
      applyTempo(s, next);
    });
    if (finished) navigator.vibrate?.([200, 100, 200]);
    if (!state?.session) stopBeat();
    render(); keepAwake();
  } finally { moving = false; }
}
function endSession(s) {
  const x = s.session;
  s.session = null;
  if (x.done) s.current = {
    id: 'session', level: 0, minutes: 0, endsAt: null, points: x.points,
    text: `Geführte Session: ${x.done} ${x.done === 1 ? 'Aufgabe' : 'Aufgaben'} in ${x.spent} Minuten geschafft`
  };
}
async function pauseSession() {
  if (!state?.session?.endsAt) return;
  await commit(s => {
    if (!s.session?.endsAt) return;
    s.session.left = Math.max(1000, s.session.endsAt - Date.now());
    s.session.endsAt = null;
  });
  renderSession(); keepAwake();
}
$('sGo').onclick = () => guard(async () => {
  if (state.session.endsAt) return pauseSession();
  await commit(s => { s.session.endsAt = Date.now() + s.session.left; });
  renderSession(); keepAwake();
});
$('sSkip').onclick = () => guard(() => nextStep(false));
$('sEnd').onclick = () => guard(async () => {
  if (!confirm('Session beenden? Geschaffte Aufgaben zählen trotzdem.')) return;
  await commit(s => { if (s.session) endSession(s); });
  stopBeat(); render(); keepAwake();
});
function renderSession() {
  const x = state?.session;
  $('session').hidden = !x;
  if (!x) return;
  const step = x.steps[x.i], tasks = x.steps.filter(t => !t.pause), nr = x.steps.slice(0, x.i + 1).filter(t => !t.pause).length;
  $('sMeta').textContent = step.pause ? `Pause nach Aufgabe ${nr} von ${tasks.length}` : `Aufgabe ${nr} von ${tasks.length} · ${describe(step)}`;
  $('sText').textContent = step.text;
  $('sGo').textContent = x.endsAt ? 'Anhalten' : x.i || x.left < step.minutes * 60_000 ? 'Weiter' : 'Session starten';
  tickSession();
}
function tickSession() {
  const x = state?.session;
  if (!x) return;
  const ms = x.endsAt ? x.endsAt - Date.now() : x.left, left = Math.max(0, Math.ceil(ms / 1000));
  $('sClock').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (x.endsAt && ms <= 0) guard(() => nextStep(true));
}

/* ---------- Taktgeber ---------- */
let beatOn = false, beatTimer, audio, phase = { bpm: 60, until: 0, stop: false };
function click() {
  if (!audio) return;
  const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
  o.frequency.value = 660;
  g.gain.setValueAtTime(0.25, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
  o.connect(g).connect(audio.destination);
  o.start(t); o.stop(t + 0.08);
}
function beat() {
  if (!beatOn || !state) return;
  const b = state.beat, x = state.session, now = Date.now();
  // In Pausen und bei angehaltener Session schweigt der Takt.
  if (x && (!x.endsAt || x.steps[x.i].pause)) {
    $('beatNow').textContent = 'Takt pausiert';
    beatTimer = setTimeout(beat, 300);
    return;
  }
  if (!b.vary) phase = { bpm: b.bpm, until: 0, stop: false };
  else if (now > phase.until) {
    const stop = !phase.stop && phase.until > 0 && Math.random() < 0.3;
    phase = { stop, bpm: between(35, 110), until: now + between(...(stop ? [8, 15] : [15, 40])) * 1000 };
  }
  if (phase.stop) {
    $('beatNow').textContent = 'Stopp! Hände weg';
    beatTimer = setTimeout(beat, 300);
    return;
  }
  $('beatNow').textContent = `${phase.bpm} Schläge pro Minute`;
  if (b.out !== 'tone') navigator.vibrate?.(60);
  if (b.out !== 'vib') click();
  $('pulse').classList.add('on');
  setTimeout(() => $('pulse').classList.remove('on'), 120);
  beatTimer = setTimeout(beat, 60_000 / phase.bpm);
}
function stopBeat() {
  beatOn = false;
  clearTimeout(beatTimer);
  navigator.vibrate?.(0);
  $('beatGo').textContent = 'Takt starten';
  $('beatNow').textContent = '';
}
$('beatGo').onclick = () => {
  if (beatOn) { stopBeat(); keepAwake(); return; }
  audio ??= window.AudioContext ? new AudioContext() : null;
  audio?.resume();
  beatOn = true;
  phase = { bpm: state.beat.bpm, until: 0, stop: false };
  $('beatGo').textContent = 'Takt stoppen';
  beat(); keepAwake();
};
const saveBeat = () => guard(() => commit(s => {
  s.beat = { out: $('beatOut').value, bpm: +$('beatBpm').value, vary: $('beatVary').checked };
}).then(renderBeat));
$('beatOut').onchange = $('beatBpm').onchange = $('beatVary').onchange = saveBeat;
$('beatBpm').oninput = () => { $('beatVal').textContent = $('beatBpm').value; };
function renderBeat() {
  if (!state) return;
  $('beat').hidden = !state.session && (!state.current || state.current.id === 'session');
  $('beatOut').value = state.beat.out;
  $('beatBpm').value = $('beatVal').textContent = state.beat.bpm;
  $('beatBpm').disabled = state.beat.vary;
  $('beatVary').checked = state.beat.vary;
}

/* ---------- Kategorien ---------- */
for (const [id, name] of Object.entries(CATS)) {
  const o = el('option', name);
  o.value = id;
  $('tCat').append(o);
  const label = el('label', null, 'check'), box = el('input');
  box.type = 'checkbox';
  box.dataset.cat = id;
  box.onchange = () => guard(() => commit(s => {
    s.off = s.off.filter(c => c !== id);
    if (!box.checked) s.off.push(id);
  }));
  label.append(box, ' ' + name);
  $('cats').append(label);
}
$('tCat').value = 'eigene';
function renderPlay() {
  $('mode').value = state.mode;
  for (const b of $('cats').querySelectorAll('input')) b.checked = allowed(b.dataset.cat);
  renderSession(); renderBeat();
}
$('mode').onchange = () => guard(() => commit(s => { s.mode = $('mode').value; }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state) { stopBeat(); guard(pauseSession); }
});
