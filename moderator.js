// Computer Moderator: loads a question set from the online Inquisitor Question Bank and reads
// it aloud and/or shows it on the scoreboard (Menu > Computer Assist > Computer Moderator).
// Questions are only held in memory; nothing is written to disk. The subscriber password is
// kept in memory only too -- never saved to the setup file or local storage.
//
// Service (see ../InqQuestionBank/README.md): form POSTs, format=json.
//   sample-status.php / sample-set.php   free samples, no password
//   status.php / set.php                 subscribers (password in the POST body)
// Shared globals from app.js: state, $, speechSynthesis use.

const BANK_PRODUCTION_URL = 'https://questions.inquisitorsystems.com/api/v1/';
const BANK_LOCAL_URL = 'http://127.0.0.1:8090/api/v1/';   // php -S 127.0.0.1:8090 -t public (in InqQuestionBank)
const BANK_URL_KEY = 'inqBankUrl12';                       // optional override, for testing

// While the PHP change (CORS headers) is not on the live server, a page served from localhost
// talks to the local copy of the bank; the installed app on GitHub Pages talks to production.
function modBankUrl() {
  let url = '';
  try { url = localStorage.getItem(BANK_URL_KEY) || ''; } catch (e) { /* storage blocked */ }
  if (!url) {
    const h = location.hostname;
    url = (h === 'localhost' || h === '127.0.0.1') ? BANK_LOCAL_URL : BANK_PRODUCTION_URL;
  }
  return url.endsWith('/') ? url : url + '/';
}

const mod = {
  open: false,           // the big question window is showing (closed by a buzz, a cleared name label, an expired timer)
  screenId: 'scoreboard',// which scoreboard the strip is on
  loaded: false,         // a set is loaded and the button reads "Done"
  password: '',          // memory only
  paidStatus: null,      // last status.php reply (subscribers)
  set: [],               // [{ question, answer }]
  label: '',             // "Elementary - Mixed" etc., for the count line
  idx: -1,               // current question; -1 = none yet
  answerShown: false
};

// ── service calls ───────────────────────────────────────────────────────────

async function modPost(page, fields) {
  const body = new URLSearchParams({ format: 'json', ...fields });
  let res;
  try {
    res = await fetch(modBankUrl() + page, { method: 'POST', body });   // plain form POST: no preflight
  } catch (e) {
    const local = modBankUrl() === BANK_LOCAL_URL;
    throw new Error(local
      ? 'Could not reach the local test question bank (127.0.0.1:8090). Start it with Run-Inquisitor.bat.'
      : 'Could not reach the question bank. Check the internet connection.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not JSON */ }
  if (!data) throw new Error('The question bank sent an unexpected reply.');
  if (!data.ok) throw new Error(data.message || 'The question bank refused the request.');
  return data;
}

// ── speech ──────────────────────────────────────────────────────────────────

// Prefer an English voice installed on the device ("local"): network voices (some Chromebook
// voices) add a round trip to the first word and fail without internet. The voice list loads
// late in Chrome, so it is looked up on each use until it is available.
function modPickVoice() {
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const en = voices.filter(v => /^en([-_]|$)/i.test(v.lang));
  return en.find(v => v.localService && v.default) || en.find(v => v.localService) || null;   // null = browser default
}

function modUtterance(text) {
  const u = new SpeechSynthesisUtterance(text);
  const v = modPickVoice();
  if (v) { u.voice = v; u.lang = v.lang; }
  return u;
}

function modSpeak(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(modUtterance(text));
}

// The first utterance after the page loads is noticeably slower (about half a second here, more on
// a Chromebook) while the speech engine starts. Speaking one silent word ahead of time, when the
// scoreboard comes up, moves that delay out of the first real question.
let modWarmed = false;
function modWarmUp() {
  if (modWarmed || !('speechSynthesis' in window)) return;
  modWarmed = true;
  const u = modUtterance('.');
  u.volume = 0;
  window.speechSynthesis.speak(u);
}

// Called when a buzz comes in (and when leaving the scoreboard): the reader stops talking.
function modStopSpeech() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

const modShows = () => state.moderatorMode === 'display' || state.moderatorMode === 'both';
const modReads = () => state.moderatorMode === 'read' || state.moderatorMode === 'both';

// ── the question strip on the scoreboards ───────────────────────────────────

// A question is on (some question of the set is current).
const modActive = () => mod.set.length > 0 && mod.idx >= 0 && mod.idx < mod.set.length;

// The big question window is open only while a question is being shown. On the classic board the
// buzzed player's name window joins it (name on top, question below; same element, so clicking it
// still clears the buzz). When it is closed the name window goes back to its normal full size and
// only the compact control strip remains.
function modApplyLayout() {
  const panel = $('mod-panel');
  const label = $('buzz-player-label');
  const wantsDisplay = state.computerModerator && modShows();
  const big = wantsDisplay && mod.open && modActive();
  panel.classList.toggle('large', big);
  panel.classList.toggle('collapsed', wantsDisplay && modActive() && !mod.open);
  if (mod.screenId === 'scoreboard' && big) {
    $('mod-name-slot').appendChild(label);
  } else if (label.parentElement.id !== 'scoreboard') {
    $('scoreboard').insertBefore(label, $('raw-byte-display'));
  }
}

// Called when a player buzzes in, the name label is cleared, or a timer expires:
// stop reading and close the question window.
function modCloseQuestion() {
  modStopSpeech();
  if (!mod.open) return;
  mod.open = false;
  modRender();
}

function modRender() {
  const panel = $('mod-panel');
  modApplyLayout();
  const loaded = mod.set.length > 0;
  $('mod-next').disabled = !loaded || mod.idx >= mod.set.length;
  $('mod-repeat').disabled = !loaded || mod.idx < 0 || mod.idx >= mod.set.length;
  $('mod-answer').disabled = !loaded || mod.idx < 0 || mod.idx >= mod.set.length;

  let text = '', count = '', answer = '';
  if (!loaded) {
    text = 'No question set loaded. Use Menu > Computer Assist > Choose Question Set.';
  } else if (mod.idx < 0) {
    text = 'Press NEXT for the first question.';
    count = `${mod.set.length} questions · ${mod.label}`;
  } else if (mod.idx >= mod.set.length) {
    text = 'End of this question set.';
    count = `${mod.set.length} of ${mod.set.length}`;
  } else {
    const q = mod.set[mod.idx];
    count = `Question ${mod.idx + 1} of ${mod.set.length} · ${mod.label}`;
    if (modShows()) {
      text = q.question;
      if (mod.answerShown) answer = 'ANSWER: ' + q.answer;
    } else {
      text = mod.answerShown ? 'Reading the answer…' : 'Reading the question aloud…';
    }
  }
  const box = $('mod-text');
  box.textContent = '';
  const qEl = document.createElement('div');
  qEl.textContent = text;
  box.appendChild(qEl);
  if (answer) {
    const aEl = document.createElement('div');
    aEl.className = 'mod-answer';
    aEl.textContent = answer;
    box.appendChild(aEl);
  }
  $('mod-count').textContent = count;
  panel.dataset.empty = loaded ? '' : '1';
}

function modSayQuestion() {
  if (mod.idx < 0 || mod.idx >= mod.set.length) return;
  if (modReads()) modSpeak(mod.set[mod.idx].question);
  else modStopSpeech();
}

function modNext() {
  if (!mod.set.length || mod.idx >= mod.set.length) return;
  mod.idx++;
  mod.answerShown = false;
  mod.open = true;
  if (mod.idx >= mod.set.length) modStopSpeech(); else modSayQuestion();
  modRender();
}

function modRepeat() {
  if (mod.idx < 0 || mod.idx >= mod.set.length) return;
  mod.answerShown = false;
  mod.open = true;
  modSayQuestion();
  modRender();
}

function modAnswer() {
  if (mod.idx < 0 || mod.idx >= mod.set.length) return;
  mod.answerShown = true;
  mod.open = true;
  if (modReads()) modSpeak('Answer: ' + mod.set[mod.idx].answer);
  else modStopSpeech();
  modRender();
}

// Moves the one shared strip into the scoreboard that is about to be shown (above its footer),
// or hides it when Computer Moderator is off.
// Close the question window and arm the buzzers for the next buzz-in. This is exactly what clicking
// the player name label does (clear the labels, stop the response timer, reset the buzz cycle and
// send reset/arm to the Inquisitor, which also closes the question window), so it just presses that.
function modArm() {
  $(mod.screenId === 'cutthroat' ? 'ct-buzz-player-label' : 'buzz-player-label').click();
}

function modPlacePanel(screenId, footerId) {
  const panel = $('mod-panel');
  mod.screenId = screenId;
  mod.open = false;   // each visit to a scoreboard starts with the question window closed
  if (!state.computerModerator) {
    modStopSpeech();
    panel.style.display = 'none';
    modApplyLayout();
    return;
  }
  if (modReads()) modWarmUp();
  $(screenId).insertBefore(panel, $(footerId));
  panel.style.display = 'flex';
  modRender();
}

// ── menu: mode choices and the Question Set dialog ─────────────────────────

// Shows the three mode choices once Computer Moderator is ticked, and syncs the radios.
function modUpdateMenu() {
  $('mod-options').style.display = state.computerModerator ? '' : 'none';
  const mode = state.moderatorMode || 'both';
  document.querySelectorAll('input[name="mod-mode"]').forEach(r => { r.checked = r.value === mode; });
  if (!state.computerModerator) { modStopSpeech(); modCloseDialog(); }
}

function modStatus(msg, bad) {
  const el = $('mod-status');
  el.textContent = msg;
  el.classList.toggle('bad', !!bad);   // colours come from the stylesheet (light and dark displays)
}

// "Load" fetches the set; once it is loaded the same button reads "Done" and closes the window.
function modUpdateLoadButton() {
  $('mod-load').textContent = mod.loaded ? 'Done' : 'Load';
}

// Anything that changes which set would be loaded means the loaded set no longer matches.
function modSelectionChanged() {
  if (!mod.loaded) return;
  mod.loaded = false;
  modUpdateLoadButton();
  modStatus('Press Load to get this selection.');
}

function modSource() {
  return document.querySelector('input[name="mod-source"]:checked').value;   // 'sample' | 'paid'
}

function modFillLevels(levels, withCounts) {
  const sel = $('mod-level');
  sel.innerHTML = '';
  levels.forEach(lv => {
    const o = document.createElement('option');
    o.value = lv.level;
    const n = withCounts ? ` (${lv.total} ${modSource() === 'sample' ? 'samples' : 'questions'})` : '';
    o.textContent = lv.label + n;
    sel.appendChild(o);
  });
  modFillSubjects();
}

function modFillSubjects() {
  const sel = $('mod-subject');
  sel.innerHTML = '';
  const mixed = document.createElement('option');
  mixed.value = 'Mixed';
  mixed.textContent = 'Mixed';
  sel.appendChild(mixed);
  if (modSource() !== 'paid' || !mod.paidStatus) return;
  const lv = mod.paidStatus.levels.find(l => l.level === $('mod-level').value);
  (lv ? lv.subjects : []).forEach(s => {
    const o = document.createElement('option');
    o.value = s.subject;
    o.textContent = `${s.subject} (${s.unseen} unseen)`;
    sel.appendChild(o);
  });
}

async function modLoadSources() {
  $('mod-paid-row').style.display = modSource() === 'paid' ? 'flex' : 'none';
  $('mod-subject-row').style.display = modSource() === 'paid' ? 'flex' : 'none';
  $('mod-level').innerHTML = '';
  $('mod-subject').innerHTML = '';
  if (modSource() === 'sample') {
    modStatus('Checking the free samples…');
    try {
      const st = await modPost('sample-status.php', {});
      if (modSource() !== 'sample') return;   // the coach switched to Subscription while this was loading
      modFillLevels(st.levels.filter(l => l.total > 0), true);
      modStatus(`Free sample sets left today: ${st.sets_left_today}. Choose a level and press Load Set.`);
    } catch (e) { if (modSource() === 'sample') modStatus(e.message, true); }
  } else if (mod.paidStatus) {
    modFillLevels(mod.paidStatus.levels, true);
    modStatus(`Signed in: ${mod.paidStatus.name}. Sets left today: ${mod.paidStatus.sets_left_today}.`);
  } else {
    modStatus('Enter your question bank password and press Sign in.');
  }
}

async function modSignIn() {
  const pw = $('mod-password').value;
  if (!pw) { modStatus('Enter your question bank password.', true); return; }
  modStatus('Signing in…');
  try {
    mod.paidStatus = await modPost('status.php', { password: pw });
    mod.password = pw;
    $('mod-password').value = '';
    modFillLevels(mod.paidStatus.levels, true);
    modStatus(`Signed in: ${mod.paidStatus.name}. Sets left today: ${mod.paidStatus.sets_left_today}.`);
  } catch (e) { mod.paidStatus = null; mod.password = ''; modStatus(e.message, true); }
}

async function modLoadSet() {
  const level = $('mod-level').value;
  if (!level) { modStatus('Choose a level first.', true); return; }
  $('mod-load').disabled = true;
  modStatus('Contacting the question bank…');
  try {
    let data;
    if (modSource() === 'sample') {
      data = await modPost('sample-set.php', { level });
    } else {
      if (!mod.password) { modStatus('Sign in first.', true); return; }
      data = await modPost('set.php', { password: mod.password, level, subject: $('mod-subject').value || 'Mixed' });
    }
    modStatus('Receiving the questions…');
    const qs = (data.questions || []).filter(q => q && q.question);
    if (!qs.length) throw new Error('The set came back empty.');
    mod.set = qs;
    mod.idx = -1;
    mod.answerShown = false;
    const lvLabel = $('mod-level').selectedOptions[0].textContent.replace(/\s*\(.*\)$/, '');
    mod.label = modSource() === 'sample' ? `${lvLabel} samples` : `${lvLabel} · ${data.subject || 'Mixed'}`;
    if (modSource() === 'paid') {
      // the draw used up one set and some unseen questions; refresh the counts quietly
      modPost('status.php', { password: mod.password }).then(s => { mod.paidStatus = s; }).catch(() => {});
    }
    mod.loaded = true;
    modUpdateLoadButton();
    modStatus(`Transfer complete: ${qs.length} questions loaded (${mod.label}). Press Done.`);
  } catch (e) { modStatus('Transfer failed: ' + e.message, true); }
  $('mod-load').disabled = false;
}

// The window opens immediately to the right of the Computer Moderator option (its menu stays open).
function modPositionDialog() {
  const anchor = $('opt-computer-moderator').closest('label');
  const menu = anchor.closest('.tab-dropdown');
  const c = $('app-container').getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const dlg = $('mod-dialog');
  dlg.style.left = Math.round(m.right - c.left + 4) + 'px';
  const h = dlg.offsetHeight;
  dlg.style.top = Math.max(0, Math.min(Math.round(a.top - c.top), Math.round(c.height - h - 4))) + 'px';
}

function modOpenDialog() {
  $('mod-dialog').hidden = false;
  $('mod-dialog').style.display = 'block';
  modPositionDialog();
  modUpdateLoadButton();
  modLoadSources();
}

function modCloseDialog() {
  if ($('mod-dialog').hidden) return;
  $('mod-dialog').hidden = true;
  $('mod-dialog').style.display = 'none';
  $('mod-password').value = '';
}

// Back to the as-installed state: no question set, no sign-in, windows closed (the settings
// themselves -- on/off and display mode -- are reset by restoreDefaultSetup() in app.js).
function modResetAll() {
  modStopSpeech();
  mod.set = [];
  mod.idx = -1;
  mod.open = false;
  mod.loaded = false;
  mod.label = '';
  mod.password = '';
  mod.paidStatus = null;
  mod.answerShown = false;
  modCloseDialog();
  modUpdateLoadButton();
}

function initModerator() {
  $('mod-dialog').hidden = true;
  document.querySelectorAll('input[name="mod-mode"]').forEach(r => {
    r.addEventListener('change', (e) => {
      if (!e.target.checked) return;
      state.moderatorMode = e.target.value;
      saveSetupToLocalStorage();
    });
  });
  $('mod-dialog').addEventListener('click', (e) => e.stopPropagation());   // clicks inside must not close the menu
  document.querySelectorAll('input[name="mod-source"]').forEach(r => r.addEventListener('change', () => { modSelectionChanged(); modLoadSources(); }));
  $('mod-level').addEventListener('change', () => { modSelectionChanged(); modFillSubjects(); });
  $('mod-subject').addEventListener('change', modSelectionChanged);
  $('menu-mod-set').addEventListener('click', (e) => { e.preventDefault(); modOpenDialog(); });
  $('mod-signin').addEventListener('click', modSignIn);
  $('mod-load').addEventListener('click', () => { if (mod.loaded) modCloseDialog(); else modLoadSet(); });
  $('mod-close').addEventListener('click', modCloseDialog);
  $('mod-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') modSignIn(); });
  // Clicking the question window (above the buttons) closes it and arms the buzzers.
  $('mod-panel').addEventListener('click', (e) => {
    if (e.target.closest('#mod-controls') || e.target.closest('#buzz-player-label')) return;
    modArm();
  });
  $('mod-next').addEventListener('click', modNext);
  $('mod-repeat').addEventListener('click', modRepeat);
  $('mod-answer').addEventListener('click', modAnswer);
  modUpdateMenu();
}
