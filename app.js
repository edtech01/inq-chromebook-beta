if ('serviceWorker' in navigator) {
  // registration.update() explicitly bypasses Chrome's "at most once per 24h" throttle on
  // checking sw.js for changes -- without it, a bumped CACHE version can silently sit unnoticed
  // for up to a day even though the file on disk (and the server) already have it.
  navigator.serviceWorker.register('./sw.js')
    .then(reg => reg.update().catch(() => {}))
    .catch(() => {});
}

// Hardcoded factory defaults — used by Restore Default Setup. Kept separate from
// `state` so restoring can't be corrupted by whatever the live state has drifted to.
const DEFAULT_TEAMS = [
  { name: 'Team One', players: ['Player 1', 'Player 2', 'Player 3', 'Player 4', 'Player 5'] },
  { name: 'Team Two', players: ['Player 6', 'Player 7', 'Player 8', 'Player 9', 'Player 10'] }
];
const DEFAULT_CONFIG = { matchTimer: '15:00', tossupTimer: 5, bonusTimer: 10, scoreIncrement: 1 };

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  hidDevice: null,
  modelNumber: null,
  splashShown: false,
  teams: [
    { name: 'Team One', players: ['Player 1', 'Player 2', 'Player 3', 'Player 4', 'Player 5'] },
    { name: 'Team Two', players: ['Player 6', 'Player 7', 'Player 8', 'Player 9', 'Player 10'] }
  ],
  scores: [0, 0],
  config: {
    matchTimer: '15:00',
    tossupTimer: 5,
    bonusTimer: 10,
    scoreIncrement: 1
  },
  scoreboardMode: 'classic', // 'classic' (2-team) or 'cutthroat' (individual leaderboard)
  ctScores: [],              // Cut Throat per-player scores; index 0..count-1 = Team One, count..2count-1 = Team Two
  ctBuzzedPlayerIdx: null,    // ctScores index of the player currently shown in the Cut Throat buzz box
  matchSeconds: 0,
  menuMatchShown: '',     // remaining time shown in the menu's MATCH TIMER field mid-match
  matchInterval: null,
  matchRunning: false,
  responseInterval: null,
  responseSeconds: 0,
  responseExpired: false,
  timeoutInterval: null,
  anyTimerExpired: false,
  buzzLocked: false,  // true while a buzz is displayed; gates repeat HID reports

  keepStats: false,
  voiceSpotter: false,
  moderatorMode: 'both',    // Computer Moderator: 'display' | 'read' | 'both'
  displayTheme: 'dark',     // 'dark' | 'light' (Set-up Options > Display Settings)
  computerModerator: false, // reads questions aloud from the online question bank (not built yet)
  showPrompts: false,       // hover hints at the bottom of the scoreboards
  stats: { teams: [], players: [] },
  currentBuzz: null,          // { teamIdx, playerIdx, pointAwarded } for the buzz currently on screen
  tossupTimerStarted: false,  // true once the tossup timer has been started for the current buzz cycle
  tossupStartTime: null,      // Date.now() when the tossup timer was last started
  bonusEligibleTeam: null,    // team idx allowed to attempt a bonus next
  bonusActiveTeam: null,      // team idx currently in a bonus attempt
  bonusPointAwarded: false,   // single-count gate for the active bonus attempt
  inBonus: false,             // true while the bonus timer is set; blocks buzz-ins, shows "Bonus"
  inIntro: false,             // true from scoreboard entry until the name label is cleared; blocks buzz-ins, shows "INQUISITOR"

  buzzerCheckActive: false,        // true while operators are test-buzzing after a substitution; suspends stats + timers
  buzzerCheckMatchWasRunning: false // whether the match timer was running when Buzzer Check was pressed, so Resume Match can restart it
};

// ── Helpers ────────────────────────────────────────────────────────────────
function $(id) { return document.getElementById(id); }

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(id).classList.add('active');
}

function parseMMSS(str) {
  const parts = str.split(':');
  if (parts.length === 2) return parseInt(parts[0]) * 60 + parseInt(parts[1]);
  return parseInt(str) || 0;
}

function formatMMSS(secs) {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

// ── HID ───────────────────────────────────────────────────────────────────
const HID_VID = 0x19A1;

// Opens an already-VID-matched device and wires it up.
async function openDevice(device) {
  try {
    await device.open();
  } catch (err) {
    showConnectFailed();
    return;
  }
  state.hidDevice = device;
  state.modelNumber = device.productId;
  state.splashShown = false;
  device.addEventListener('inputreport', handleHIDReport);
  await resetBuzzers(); // nudge the device into streaming so the firmware check runs immediately, without waiting on a spontaneous report
  $('splash-vid-pid').textContent =
    `VID: 0x${device.vendorId.toString(16).toUpperCase().padStart(4,'0')}  ` +
    `PID: 0x${device.productId.toString(16).toUpperCase().padStart(4,'0')}`;
  $('splash-status').textContent = 'Reading device…';
  $('btn-connect').style.display = 'none';
  $('btn-exit').style.display = 'none';
}

async function connectHID() {
  let devices;
  try {
    devices = await navigator.hid.requestDevice({ filters: [{ vendorId: HID_VID }] });
  } catch (err) {
    showConnectFailed();
    return;
  }
  if (!devices || devices.length === 0) { showConnectFailed(); return; }
  await openDevice(devices[0]);
}

function handleHIDReport(event) {
  const data = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
  // Bytes 0-2 reserved. Byte 3 = player/team ID (255 = idle).
  // Model number (PID) stored in state.modelNumber at connect time.
  // Model 512 also carries players 1-2 on bits 6-7 of the 2nd byte (data[1]).
  const byte4 = data[3];
  const byte2 = data[1];

  // Model 712: data byte 0 is the channel (frequency) assigned to the interface. Keep it current
  // and show it first in the menu's Current Options list.
  if (state.modelNumber === 712 && state.channel !== data[0]) {
    state.channel = data[0];
    updateChannelSummary();
  }

  // Splash: on the first report, gate the MENU button on a firmware check —
  // the 3rd data byte (data[2]) must read 111 or the interface's firmware is too old.
  if (!state.splashShown) {
    state.splashShown = true;
    if (data[2] === 111) {
      $('splash-status').textContent =
        `Inquisitor Model ${state.modelNumber} is connected and working.`;
      $('btn-menu').style.display = 'inline-block';
    } else {
      $('splash-status').textContent = 'Firmware update required.';
      showFirmwareWarning();
    }
  }

  // Change Transmitter Code dialog is waiting for a button press to read its code
  if (hwDetecting) { hwOnDetectReport(byte4, byte2); return; }

  // Route to whichever board is on screen; both share the same idle/lock rules.
  if ($('scoreboard').classList.contains('active')) {
    handleBoardReport(byte4, byte2, 'raw-byte-display', 'buzz-player-label', handleScoreboardBuzz);
  } else if ($('cutthroat').classList.contains('active')) {
    handleBoardReport(byte4, byte2, 'ct-raw-byte-display', 'ct-buzz-player-label', handleCTBuzz);
  }
}

// True when no button is pressed. Model 512 spreads players 1-2 across bits 6-7 of
// the 2nd byte (active-low, like byte 4), so byte4 alone isn't enough to detect idle there.
function isIdleReport(byte4, byte2, modelNumber) {
  if (byte4 !== 255) return false;
  if (modelNumber === 512 && (byte2 & 192) !== 192) return false;
  return true;
}

// Shared idle/lock handling for both scoreboard screens — always show the raw byte,
// decode a buzz if nothing is currently blocking it, otherwise show why buzzing is blocked.
function handleBoardReport(byte4, byte2, rawDisplayId, playerLabelId, onBuzz) {
  $(rawDisplayId).textContent = `Byte 2: ${byte2}  Byte 4: ${byte4}`;

  if (isIdleReport(byte4, byte2, state.modelNumber)) {
    if (!state.anyTimerExpired) state.buzzLocked = false;
    if (state.inTimeout) {
      $(playerLabelId).textContent = 'Time Out';
    } else if (state.inBonus) {
      $(playerLabelId).textContent = 'Bonus';
    } else if (state.inIntro) {
      $(playerLabelId).textContent = 'INQUISITOR';
    } else {
      $(playerLabelId).textContent = state.anyTimerExpired ? 'TIME EXPIRED' : '';
    }
    return;
  }
  if (state.buzzLocked || state.anyTimerExpired || state.inBonus || state.inIntro) {
    // A held/stale press during a blocked state must still lock out further
    // reports — otherwise the same non-255 report re-fires as a fresh buzz
    // the instant the block (INQUISITOR/Bonus label) is cleared.
    state.buzzLocked = true;
    return;
  }

  state.buzzLocked = true;
  onBuzz(byte4, byte2);
}

// Default splash invitation — shown before any connect attempt has actually been made
// (e.g. no previously-paired device found on load). Not an error, so no "not found" wording.
function showConnectPrompt() {
  $('splash-vid-pid').textContent = '';
  $('splash-status').textContent =
    'Please connect your Inquisitor to any available USB port and click the CONNECT button or press EXIT.';
  $('btn-connect').style.display = 'inline-block';
  $('btn-exit').style.display = 'inline-block';
  $('btn-menu').style.display = 'none';
}

// A real connect attempt failed — VID matched but couldn't open, or the picker/requestDevice
// call itself came back empty. Gives the operator concrete troubleshooting steps.
function showConnectFailed() {
  $('splash-vid-pid').textContent = '';
  $('splash-status').innerHTML =
    'INQUISITOR NOT FOUND. Make sure your Inquisitor is connected to a USB port and then click CONNECT. ' +
    'Check USB cable. If unit still fails to connect, go to ' +
    '<a href="https://www.inquisitor.us/tech-suport/" target="_blank" rel="noopener noreferrer">' +
    'https://www.inquisitor.us/tech-suport/</a> and submit service request.';
  $('btn-connect').style.display = 'inline-block';
  $('btn-exit').style.display = 'inline-block';
  $('btn-menu').style.display = 'none';
}

// Device connected but its firmware doesn't report data[2] === 111 — too old for this software.
function showFirmwareWarning() {
  $('splash-msgbox-text').innerHTML =
    'Firmware in the Inquisitor USB interface must be updated to use this software. ' +
    'Once firmware is updated you can use either the Chrome or Windows version of the Inquisitor software. ' +
    'Go to <a href="https://www.inquisitor.us/tech-suport/" target="_blank" rel="noopener noreferrer">' +
    'https://www.inquisitor.us/tech-suport/</a> for additional information.';
  $('splash-msgbox').style.display = 'flex';
}

// Send a single-byte command to the HID device
async function sendHIDCommand(value) {
  if (!state.hidDevice || !state.hidDevice.opened) return;
  const report = new Uint8Array(1);
  report[0] = value;
  try {
    await state.hidDevice.sendReport(0, report);
  } catch (e) {
    console.warn('HID send error', e);
  }
}

// Send reset sequence (124 then 125) — HID immediately returns to sending 255
async function resetBuzzers() {
  await sendHIDCommand(124);
  await sendHIDCommand(125);
  // With a real device, keep buzzLocked=true until the HID confirms reset
  // by sending 255 (handled in handleHIDReport). Without a device, unlock now.
  if (!state.hidDevice || !state.hidDevice.opened) {
    state.buzzLocked = false;
  }
}

// ── DISPLAY SETTINGS (Set-up Options): light or dark display ───────────────
// body.theme-light switches the stylesheet's light palette on; dark is the original look.
function applyTheme() {
  document.body.classList.toggle('theme-light', state.displayTheme === 'light');
  document.querySelectorAll('input[name="disp-theme"]').forEach(r => { r.checked = r.value === state.displayTheme; });
}

// The window opens immediately to the right of the Display Settings item (its menu stays open).
function dispOpen() {
  const dlg = $('disp-dialog');
  dlg.style.display = 'block';
  const anchor = $('menu-opt-display');
  const menu = anchor.closest('.tab-dropdown');
  const c = $('app-container').getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  dlg.style.left = Math.round(m.right - c.left + 4) + 'px';
  dlg.style.top = Math.max(0, Math.min(Math.round(a.top - c.top), Math.round(c.height - dlg.offsetHeight - 4))) + 'px';
}

function dispClose() {
  $('disp-dialog').style.display = 'none';
}

// ── CHANGE CHANNEL / TRANSMITTER CODE (menu → Options) ──────────────────────
// Same HID commands as the VB.NET program (ChangeChannel.vb / ChangeXmitterCode.vb):
//   channel 0-15:      128 + channel
//   transmitter code:  160 + current code (0-31), then 192 + new code (1-31)
// The transmitters blink Morse "R" to confirm (3x for channel, 2x for code). No password.
let hwMode = null;        // 'channel' | 'unit' | null
let hwDetecting = false;  // waiting for a transmitter press to read its code

function hwStatus(msg) { $('hw-dialog-status').textContent = msg; }

function hwOpen(mode) {
  hwMode = mode;
  hwDetecting = false;
  $('hw-dialog-title').textContent = mode === 'channel' ? 'Change Channel' : 'Change Transmitter Code';
  $('hw-channel-body').style.display = mode === 'channel' ? 'block' : 'none';
  $('hw-unit-body').style.display = mode === 'unit' ? 'block' : 'none';
  hwStatus(state.hidDevice && state.hidDevice.opened ? '' : 'No Inquisitor connected.');
  $('hw-dialog').style.display = 'flex';
}

function hwClose() {
  hwDetecting = false;
  hwMode = null;
  $('hw-dialog').style.display = 'none';
}

async function hwDetect() {
  if (!state.hidDevice || !state.hidDevice.opened) { hwStatus('No Inquisitor connected.'); return; }
  $('hw-unit-old').value = '';
  hwDetecting = true;
  hwStatus('Press the transmitter button now…');
  await resetBuzzers();   // reset + arm so the next press is reported
}

function hwOnDetectReport(byte4, byte2) {
  if (isIdleReport(byte4, byte2, state.modelNumber)) return;
  const d = decodeByte4(byte4, byte2, state.modelNumber);
  if (!d) {
    hwDetecting = false;
    hwStatus('Could not read the code. Enter the current code manually.');
    return;
  }
  hwDetecting = false;
  const code = d.teamIdx * playersPerTeam() + d.playerIdx + 1;
  $('hw-unit-old').value = code;
  hwStatus(`Transmitter code ${code} detected. Enter the new code and press Send.`);
}

function hwIntField(id, lo, hi) {
  const raw = $(id).value.trim();
  const v = Number(raw);
  return (raw !== '' && Number.isInteger(v) && v >= lo && v <= hi) ? v : null;
}

async function hwSend() {
  if (!state.hidDevice || !state.hidDevice.opened) { hwStatus('No Inquisitor connected.'); return; }
  if (hwMode === 'channel') {
    const ch = hwIntField('hw-channel-input', 0, 15);
    if (ch === null) { hwStatus('Channel must be a whole number from 0 to 15.'); return; }
    await sendHIDCommand(128 + ch);
    hwStatus(`Sent. All transmitters should blink the Morse letter R three times; channel is now ${ch}.`);
  } else if (hwMode === 'unit') {
    const oldCode = hwIntField('hw-unit-old', 0, 31);
    const newCode = hwIntField('hw-unit-new', 1, 31);
    if (oldCode === null) { hwStatus('Current code must be 0 to 31 (use Detect).'); return; }
    if (newCode === null) { hwStatus('New code must be a whole number from 1 to 31.'); return; }
    hwDetecting = false;
    await sendHIDCommand(160 + oldCode);
    await sendHIDCommand(192 + newCode);
    hwStatus('Sent. The transmitter should blink the Morse letter R two times.');
  }
}

// ── SPLASH ─────────────────────────────────────────────────────────────────
function initSplash() {
  $('btn-connect').addEventListener('click', connectHID);
  $('btn-exit').addEventListener('click', () => window.close());
  $('btn-menu').addEventListener('click', () => {
    populateMenu();
    showScreen('menu');
  });
  $('btn-splash-msgbox-dismiss').addEventListener('click', () => {
    $('splash-msgbox').style.display = 'none';
    $('btn-exit').style.display = 'inline-block';
  });

  // Auto-connect on load once the VID is confirmed among previously-granted devices
  navigator.hid.getDevices().then(devices => {
    console.log('[Inquisitor] getDevices() on load:', devices.map(d =>
      `vendorId=0x${d.vendorId.toString(16)} productId=0x${d.productId.toString(16)} opened=${d.opened}`
    ));
    const dev = devices.find(d => d.vendorId === HID_VID);
    if (dev) {
      openDevice(dev);
    } else {
      showConnectPrompt();
    }
  }).catch(showConnectPrompt);
}

// ── MENU ───────────────────────────────────────────────────────────────────
function playersPerTeam() {
  if (state.modelNumber === 2012 || state.modelNumber === 4097) return 4;
  return 5; // model 712 and default
}

// The MATCH TIMER label is found relative to its input (no id of its own) so a stale cached
// index.html paired with a newer app.js can't throw here and strand the operator on a screen.
function setMatchFieldLabel(text) {
  const label = $('cfg-match').previousElementSibling;
  if (label && label.tagName === 'LABEL') label.textContent = text;
}

// Channel / transmitter-code changes only apply to the wireless model (712).
function updateHwMenuVisibility() {
  const wireless = state.modelNumber === 712;
  $('menu-opt-channel').style.display = wireless ? '' : 'none';
  $('menu-opt-unit').style.display = wireless ? '' : 'none';
  if (!wireless && hwMode) hwClose();
}

function applyPromptsClass() {
  document.body.classList.toggle('prompts-on', !!state.showPrompts);
}

// Text for an element's operator prompt. '@check' = the Buzzer Check button, which has two states.
function promptText(el) {
  const t = el.dataset.prompt;
  if (t !== '@check') return t;
  return state.buzzerCheckActive
    ? 'Resume the match: timers and stats come back on.'
    : 'Test the buzzers without changing stats or the match clock.';
}

function populateMenu() {
  applyTheme();
  updateHwMenuVisibility();
  modStopSpeech();
  modUpdateMenu();
  const count = playersPerTeam();
  const show5 = count === 5;
  $('t1-p5-row').style.display = show5 ? '' : 'none';
  $('t2-p5-row').style.display = show5 ? '' : 'none';

  $('t1-name').value = state.teams[0].name;
  for (let i = 0; i < count; i++) $(`t1-p${i+1}`).value = state.teams[0].players[i];
  $('t2-name').value = state.teams[1].name;
  for (let i = 0; i < count; i++) {
    const stored = state.teams[1].players[i];
    // Team Two's stored defaults are numbered for the 5-per-team model (Player 6-10).
    // On a 4-per-team model (2012/4097) the device's own numbering is Player 5-8,
    // so re-derive any still-untouched "Player N" default for the current model.
    $(`t2-p${i+1}`).value = /^Player \d+$/.test(stored) ? `Player ${i + count + 1}` : stored;
  }

  // Once a match is under way the MATCH TIMER field edits the remaining clock, not the
  // starting time — remember what was shown so an untouched field leaves the clock alone.
  if (state.matchInitialized) {
    state.menuMatchShown = formatMMSS(Math.max(0, state.matchSeconds));
    $('cfg-match').value = state.menuMatchShown;
    setMatchFieldLabel('MATCH TIME LEFT');
  } else {
    $('cfg-match').value = state.config.matchTimer;
    setMatchFieldLabel('MATCH TIMER');
  }
  $('cfg-tossup').value = state.config.tossupTimer;
  $('cfg-bonus').value  = state.config.bonusTimer;
  $('cfg-score').value  = state.config.scoreIncrement;

  $('opt-keep-stats').checked = state.keepStats;
  $('btn-stats').disabled = !state.keepStats;
  $('opt-voice-spotter').checked = state.voiceSpotter;
  $('opt-computer-moderator').checked = state.computerModerator;
  $('opt-show-prompts').checked = state.showPrompts;
  applyPromptsClass();
  $('opt-mode-classic').checked = state.scoreboardMode !== 'cutthroat';
  $('opt-mode-cutthroat').checked = state.scoreboardMode === 'cutthroat';
  updateBuzzerCheckVisibility();
  updateOptionsSummary();
}

// First line of the Current Options list: the interface's channel (Model 712 only; data byte 0).
function updateChannelSummary() {
  const wireless = state.modelNumber === 712;
  $('summary-channel-row').style.display = wireless ? '' : 'none';
  $('summary-channel').textContent = (wireless && state.channel !== undefined && state.channel !== null) ? state.channel : '--';
}

// Keeps the read-only "Current Options" summary in sync with the live settings.
function updateOptionsSummary() {
  updateChannelSummary();
  $('summary-keep-stats').textContent = state.keepStats ? 'On' : 'Off';
  $('summary-voice-spotter').textContent = state.voiceSpotter ? 'On' : 'Off';
  $('summary-computer-moderator').textContent = state.computerModerator ? 'On' : 'Off';
  $('summary-show-prompts').textContent = state.showPrompts ? 'On' : 'Off';
  $('summary-scoreboard-type').textContent =
    state.scoreboardMode === 'cutthroat' ? 'Cut Throat (Individual)' : 'Classic (2 Team)';
}

function saveMenuValues() {
  const count = playersPerTeam();

  state.teams[0].name = $('t1-name').value || 'Team One';
  for (let i = 0; i < count; i++)
    state.teams[0].players[i] = $(`t1-p${i+1}`).value || `Player ${i+1}`;
  state.teams[0].players.length = count;

  state.teams[1].name = $('t2-name').value || 'Team Two';
  for (let i = 0; i < count; i++)
    state.teams[1].players[i] = $(`t2-p${i+1}`).value || `Player ${i+count+1}`;
  state.teams[1].players.length = count;

  if (state.matchInitialized) {
    // Mid-match: an edited value replaces the remaining clock; the configured starting
    // time stays as-is. Blank (focus clears the field), unchanged or invalid = no change.
    const v = $('cfg-match').value.trim();
    if (/^\d+(:[0-5]?\d)?$/.test(v) && v !== state.menuMatchShown) state.matchSeconds = parseMMSS(v);
  } else {
    state.config.matchTimer   = $('cfg-match').value  || '15:00';
  }
  state.config.tossupTimer    = parseInt($('cfg-tossup').value) || 5;
  state.config.bonusTimer     = parseInt($('cfg-bonus').value)  || 10;
  state.config.scoreIncrement = parseInt($('cfg-score').value)  || 1;

  saveSetupToLocalStorage();
}

// Serializes everything on the menu page (team/player names, match config, and the
// current options) as key=value lines. Shared by Save Setup File and local-storage autosave.
function buildSetupText() {
  const count = playersPerTeam();
  const lines = [];
  lines.push(`teamOneName=${state.teams[0].name}`);
  for (let i = 0; i < count; i++) lines.push(`teamOnePlayer${i + 1}=${state.teams[0].players[i]}`);
  lines.push(`teamTwoName=${state.teams[1].name}`);
  for (let i = 0; i < count; i++) lines.push(`teamTwoPlayer${i + 1}=${state.teams[1].players[i]}`);
  lines.push(`matchTimer=${state.config.matchTimer}`);
  lines.push(`tossupTimer=${state.config.tossupTimer}`);
  lines.push(`bonusTimer=${state.config.bonusTimer}`);
  lines.push(`scoreIncrement=${state.config.scoreIncrement}`);
  lines.push(`keepStats=${state.keepStats}`);
  lines.push(`voiceSpotter=${state.voiceSpotter}`);
  lines.push(`computerModerator=${state.computerModerator}`);
  lines.push(`displayTheme=${state.displayTheme}`);
  lines.push(`moderatorMode=${state.moderatorMode}`);
  lines.push(`showPrompts=${state.showPrompts}`);
  lines.push(`scoreboardMode=${state.scoreboardMode}`);
  return lines.join('\n');
}

// Separate from InqChrome1_1's 'inquisitorSetup' -- both apps share the edtech01.github.io
// origin's localStorage, so testing 1.2 must not overwrite an operator's 1.1 setup.
const LOCAL_SETUP_KEY = 'inquisitorSetup12';

// Shows a message in the shared menu overlay (About/Help use this).
function showMsgBox(html) {
  $('menu-msgbox-text').innerHTML = html;
  $('menu-msgbox').style.display = 'flex';
}

// Mirrors the current setup into localStorage so this browser/device remembers its own
// settings across restarts even with no server behind it (e.g. installed from GitHub Pages
// on a Chromebook, where there's no serve.py to read a Documents-folder file from).
function saveSetupToLocalStorage() {
  try {
    localStorage.setItem(LOCAL_SETUP_KEY, buildSetupText());
  } catch (err) {
    console.warn('Could not save setup to local storage:', err);
  }
}

// File menu: Save/Open/Restore Setup.
async function saveSetupFile() {
  saveMenuValues(); // make sure state reflects whatever is currently typed in the fields

  try {
    const handle = await window.showSaveFilePicker({
      startIn: 'documents',
      suggestedName: 'InquisitorSetup.txt',
      types: [{ description: 'Text File', accept: { 'text/plain': ['.txt'] } }]
    });
    const writable = await handle.createWritable();
    await writable.write(buildSetupText());
    await writable.close();
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('Save Setup File failed:', err);
  }
}

// Parses the key=value setup text (shared by manual Open Setup File and silent auto-load)
// and applies it to state. Does not touch populateMenu() — callers refresh the UI themselves.
function applySetupText(text) {
  const values = {};
  text.split('\n').forEach(line => {
    const idx = line.indexOf('=');
    if (idx === -1) return;
    values[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  });

  const count = playersPerTeam();
  if (values.teamOneName !== undefined) state.teams[0].name = values.teamOneName;
  for (let i = 0; i < count; i++) {
    const v = values[`teamOnePlayer${i + 1}`];
    if (v !== undefined) state.teams[0].players[i] = v;
  }
  if (values.teamTwoName !== undefined) state.teams[1].name = values.teamTwoName;
  for (let i = 0; i < count; i++) {
    const v = values[`teamTwoPlayer${i + 1}`];
    if (v !== undefined) state.teams[1].players[i] = v;
  }

  if (values.matchTimer !== undefined) state.config.matchTimer = values.matchTimer;
  if (values.tossupTimer !== undefined) state.config.tossupTimer = parseInt(values.tossupTimer) || state.config.tossupTimer;
  if (values.bonusTimer !== undefined) state.config.bonusTimer = parseInt(values.bonusTimer) || state.config.bonusTimer;
  if (values.scoreIncrement !== undefined) state.config.scoreIncrement = parseInt(values.scoreIncrement) || state.config.scoreIncrement;
  if (values.keepStats !== undefined) state.keepStats = values.keepStats === 'true';
  if (values.voiceSpotter !== undefined) state.voiceSpotter = values.voiceSpotter === 'true';
  if (values.computerModerator !== undefined) state.computerModerator = values.computerModerator === 'true';
  if (values.displayTheme !== undefined) state.displayTheme = values.displayTheme === 'light' ? 'light' : 'dark';
  applyTheme();
  if (['display', 'read', 'both'].includes(values.moderatorMode)) state.moderatorMode = values.moderatorMode;
  if (values.showPrompts !== undefined) state.showPrompts = values.showPrompts === 'true';
  if (values.scoreboardMode !== undefined) state.scoreboardMode = values.scoreboardMode === 'cutthroat' ? 'cutthroat' : 'classic';
}

async function openSetupFile() {
  try {
    const [handle] = await window.showOpenFilePicker({
      startIn: 'documents',
      types: [{ description: 'Text File', accept: { 'text/plain': ['.txt'] } }]
    });
    const file = await handle.getFile();
    const text = await file.text();
    applySetupText(text);
    populateMenu();
    saveSetupToLocalStorage();
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('Open Setup File failed:', err);
  }
}

// ── SETUP FILE AUTO-LOAD ─────────────────────────────────────────────────────
// A browser tab can't silently read an arbitrary local file — the File System Access API
// (used by Save/Open Setup File above) only works from a real user gesture, and even a
// previously-granted handle loses its permission once the browser restarts. Two auto-load
// sources are tried instead, cheapest/most-universal first:
//   1. localStorage — instant, always available, and what makes a Chromebook installed
//      straight from GitHub Pages (no server at all behind it) remember its own settings.
//   2. GET /api/setup-file — only present when the app is served by serve.py (the local
//      Windows dev/testing flow), which reads InquisitorSetup.txt from the operator's
//      Documents folder. Applied after local storage so it wins when both exist. A 404 or
//      network failure (e.g. static hosting with no such route) is a silent no-op.
async function tryAutoLoadSetupFile() {
  try {
    const text = localStorage.getItem(LOCAL_SETUP_KEY);
    if (text) applySetupText(text);
  } catch (err) {
    console.warn('Auto-load from local storage skipped:', err);
  }

  try {
    const res = await fetch('/api/setup-file', { cache: 'no-store' });
    if (!res.ok) return;
    applySetupText(await res.text());
  } catch (err) {
    // No server-backed setup file available (e.g. static hosting) — local storage above
    // already applied whatever was saved on this device.
  }
}

function restoreDefaultSetup() {
  state.teams = [
    { name: DEFAULT_TEAMS[0].name, players: [...DEFAULT_TEAMS[0].players] },
    { name: DEFAULT_TEAMS[1].name, players: [...DEFAULT_TEAMS[1].players] }
  ];
  state.config = { ...DEFAULT_CONFIG };
  state.keepStats = false;
  state.voiceSpotter = false;
  state.computerModerator = false;
  state.displayTheme = 'dark';
  state.moderatorMode = 'both';
  state.showPrompts = false;
  state.scoreboardMode = 'classic';
  modResetAll();   // forget any loaded question set and close the moderator/display windows
  dispClose();
  populateMenu();
  saveSetupToLocalStorage();
}

function initMenu() {
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      const dd = tab.querySelector('.tab-dropdown');
      const wasOpen = dd.classList.contains('open');
      // Items marked data-keep-open (Computer Moderator) leave their menu open so the settings
      // window can sit right beside them.
      if (wasOpen && e.target.closest('[data-keep-open]')) return;
      document.querySelectorAll('.tab-dropdown').forEach(d => d.classList.remove('open'));
      if (!wasOpen) dd.classList.add('open');
      // The settings window belongs to the Computer Assist menu: close it with the menu.
      if (!$('opt-computer-moderator').closest('.tab-dropdown').classList.contains('open')) modCloseDialog();
      if (!$('menu-opt-display').closest('.tab-dropdown').classList.contains('open')) dispClose();
    });
  });
  document.addEventListener('click', () => {
    document.querySelectorAll('.tab-dropdown').forEach(d => d.classList.remove('open'));
    modCloseDialog();
    dispClose();
  });

  $('menu-file-exit').addEventListener('click', (e) => {
    e.preventDefault();
    window.close();
  });

  $('menu-file-save-setup').addEventListener('click', (e) => {
    e.preventDefault();
    saveSetupFile();
  });

  $('menu-file-open-setup').addEventListener('click', (e) => {
    e.preventDefault();
    openSetupFile();
  });

  $('menu-file-restore-setup').addEventListener('click', (e) => {
    e.preventDefault();
    restoreDefaultSetup();
  });

  // Set-up Options > Restore Factory Settings: the whole menu back to the "as installed" state
  $('menu-opt-factory').addEventListener('click', (e) => {
    e.preventDefault();
    if (window.confirm('Restore all menu settings (team and player names, timers, options and display) to the as-installed state?')) {
      restoreDefaultSetup();
    }
  });

  $('menu-opt-display').addEventListener('click', (e) => { e.preventDefault(); dispOpen(); });
  $('disp-dialog').addEventListener('click', (e) => e.stopPropagation());   // clicks inside must not close the menu
  $('disp-close').addEventListener('click', dispClose);
  document.querySelectorAll('input[name="disp-theme"]').forEach(r => {
    r.addEventListener('change', (e) => {
      if (!e.target.checked) return;
      state.displayTheme = e.target.value;
      applyTheme();
      saveSetupToLocalStorage();
    });
  });
  $('menu-opt-channel').addEventListener('click', (e) => { e.preventDefault(); hwOpen('channel'); });
  $('menu-opt-unit').addEventListener('click', (e) => { e.preventDefault(); hwOpen('unit'); });
  $('hw-send').addEventListener('click', hwSend);
  $('hw-detect').addEventListener('click', hwDetect);
  $('hw-close').addEventListener('click', hwClose);

  $('menu-info-about').addEventListener('click', (e) => {
    e.preventDefault();
    showMsgBox('InqChrome V1.2');
  });

  $('menu-info-cast-help').addEventListener('click', (e) => {
    e.preventDefault();
    showMsgBox(
      '1. Click the status area in the bottom-right corner of the screen (the clock/battery/Wi-Fi icons) to open Quick Settings.<br><br>' +
      '2. Look for a Cast tile (an icon that looks like a screen with signal waves in the corner).<br><br>' +
      '3. Click it — it lists nearby Cast devices and lets you cast your whole screen, which will include whatever the Inquisitor app window is showing.'
    );
  });

  $('menu-info-help').addEventListener('click', (e) => {
    e.preventDefault();
    showMsgBox('<a href="https://inquisitor.us" target="_blank" rel="noopener noreferrer">https://inquisitor.us</a>');
  });

  $('btn-menu-msgbox-dismiss').addEventListener('click', () => {
    $('menu-msgbox').style.display = 'none';
  });

  document.querySelectorAll('#menu-body input[type="text"]').forEach(input => {
    input.addEventListener('focus', () => { input.value = ''; });
  });

  $('btn-continue').addEventListener('click', async () => {
    saveMenuValues();
    if (state.scoreboardMode === 'cutthroat') {
      initCutthroat();
      showScreen('cutthroat');
    } else {
      initScoreboard();
      showScreen('scoreboard');
    }
    await resetBuzzers(); // clear the HID report buffer on entering the scoreboard
  });

  $('opt-keep-stats').addEventListener('change', (e) => {
    state.keepStats = e.target.checked;
    $('btn-stats').disabled = !state.keepStats;
    updateBuzzerCheckVisibility();
    updateOptionsSummary();
  });

  $('opt-voice-spotter').addEventListener('change', (e) => {
    state.voiceSpotter = e.target.checked;
    updateOptionsSummary();
  });

  $('opt-computer-moderator').addEventListener('change', (e) => {
    state.computerModerator = e.target.checked;
    modUpdateMenu();
    if (state.computerModerator) modOpenDialog();   // settings window opens beside the option
    updateOptionsSummary();
  });

  $('opt-show-prompts').addEventListener('change', (e) => {
    state.showPrompts = e.target.checked;
    applyPromptsClass();
    updateOptionsSummary();
  });

  // Operator prompts: hovering anything with a data-prompt shows its hint at the bottom
  const promptBar = $('operator-prompt');
  $('app-container').addEventListener('mouseover', (e) => {
    if (!state.showPrompts) return;
    const el = e.target.closest('[data-prompt]');
    promptBar.textContent = el ? promptText(el) : '';
  });
  $('app-container').addEventListener('mouseleave', () => { promptBar.textContent = ''; });

  $('opt-mode-classic').addEventListener('change', (e) => {
    if (e.target.checked) { state.scoreboardMode = 'classic'; updateOptionsSummary(); }
  });

  $('opt-mode-cutthroat').addEventListener('change', (e) => {
    if (e.target.checked) { state.scoreboardMode = 'cutthroat'; updateOptionsSummary(); }
  });

  $('btn-stats').addEventListener('click', () => {
    renderStats();
    showScreen('stats');
  });

  $('btn-stats-back').addEventListener('click', () => {
    showScreen('menu');
  });
}

// ── AUDIO ──────────────────────────────────────────────────────────────────

function playSound(src, onEnded) {
  try {
    const audio = new Audio(src);
    if (onEnded) audio.addEventListener('ended', onEnded);
    audio.play().catch(e => {
      console.warn('Audio not available:', e);
      if (onEnded) onEnded();
    });
  } catch (e) {
    console.warn('Audio not available:', e);
    if (onEnded) onEnded();
  }
}

// Voice Spotter: speaks "<team>, <player>" (or just "<player>" if there's no team,
// as on the Cut Throat board) once the buzz-in sound effect finishes
function announceBuzz(teamName, playerName) {
  if (!state.voiceSpotter) return;
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel(); // drop any queued announcement from a prior buzz
  const utterance = new SpeechSynthesisUtterance(teamName ? `${teamName}, ${playerName}` : playerName);
  window.speechSynthesis.speak(utterance);
}

function playBuzzTone() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = ctx.createOscillator();
    const gainNode   = ctx.createGain();

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);

    oscillator.type = 'square';
    oscillator.frequency.setValueAtTime(160, ctx.currentTime);
    gainNode.gain.setValueAtTime(0.6, ctx.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);

    oscillator.start(ctx.currentTime);
    oscillator.stop(ctx.currentTime + 0.5);
    oscillator.onended = () => ctx.close();
  } catch (e) {
    console.warn('Audio not available:', e);
  }
}

// ── SCOREBOARD ─────────────────────────────────────────────────────────────

// Decode byte 4 (+ byte 2 for Model 512) → { teamIdx, playerIdx } using device PID as the model number.
// When several buttons are down at once one is picked at random.
function decodeByte4(byte4, byte2, modelNumber) {
  // Groups of pressed player numbers, highest priority first.
  const groups = [];
  const bitsToPlayers = (val, table) => {
    const out = [];
    for (let bit = 0; bit < 8; bit++) { if (val & (1 << bit)) out.push(table[bit]); }
    return out;
  };
  let perTeam;
  if (modelNumber === 712) {
    // Byte 4 is the 1-based player number: 1-5 Team One, 6-10 Team Two
    perTeam = 5;
    groups.push(byte4 >= 1 && byte4 <= 10 ? [byte4] : []);
  } else if (modelNumber === 2012 || modelNumber === 4097) {
    // XOR with 255, bit position -> player. Bits 6 and 7 are swapped on the physical device.
    perTeam = 4;
    groups.push(bitsToPlayers(byte4 ^ 255, [1, 2, 3, 4, 5, 6, 8, 7]));
  } else if (modelNumber === 512) {
    // 10-player device, measured from hardware: players 1-2 on bits 6-7 of byte 2 (XOR 192),
    // players 3-10 on byte 4 (XOR 255) via a table that is NOT Model 2012's ordering.
    perTeam = 5;
    const val2 = byte2 ^ 192;
    const g2 = [];
    if (val2 & 64)  g2.push(1);
    if (val2 & 128) g2.push(2);
    groups.push(g2);
    groups.push(bitsToPlayers(byte4 ^ 255, [3, 4, 5, 10, 9, 8, 6, 7]));
  } else {
    return null;
  }

  const toPlayer = (n) => {
    if (n >= 1 && n <= perTeam)            return { teamIdx: 0, playerIdx: n - 1 };
    if (n > perTeam && n <= perTeam * 2)   return { teamIdx: 1, playerIdx: n - perTeam - 1 };
    return null;
  };

  const g = groups.find(x => x.length > 0);
  if (!g) return null;
  return toPlayer(g.length > 1 ? g[Math.floor(Math.random() * g.length)] : g[0]);
}

function handleScoreboardBuzz(byte4, byte2) {
  modCloseQuestion();   // a buzz stops the Computer Moderator and closes its question window
  clearInterval(state.responseInterval);
  const decoded = decodeByte4(byte4, byte2, state.modelNumber);
  if (decoded) {
    const teamName   = state.teams[decoded.teamIdx].name;
    const playerName = state.teams[decoded.teamIdx].players[decoded.playerIdx];
    playSound(decoded.teamIdx === 0 ? 'ringin.wav' : 'ringout.wav', () => announceBuzz(teamName, playerName));
    $('buzz-team-label').textContent   = teamName;
    $('buzz-player-label').textContent = playerName;
    recordBuzzStats(decoded.teamIdx, decoded.playerIdx);
    highlightTeam(decoded.teamIdx);
  } else {
    $('buzz-team-label').textContent   = '';
    $('buzz-player-label').textContent = `ID: ${byte4}`;
  }
}

// ── CUT THROAT ─────────────────────────────────────────────────────────────

// Maps a decoded {teamIdx, playerIdx} onto a single ctScores index:
// 0..count-1 = Team One, count..2count-1 = Team Two.
function ctIndexFor(teamIdx, playerIdx) {
  return teamIdx === 0 ? playerIdx : playersPerTeam() + playerIdx;
}

function handleCTBuzz(byte4, byte2) {
  modCloseQuestion();
  clearInterval(state.responseInterval);
  const decoded = decodeByte4(byte4, byte2, state.modelNumber);
  if (decoded) {
    const ctIndex = ctIndexFor(decoded.teamIdx, decoded.playerIdx);
    const playerName = state.teams[decoded.teamIdx].players[decoded.playerIdx];
    state.ctBuzzedPlayerIdx = ctIndex;
    playSound(decoded.teamIdx === 0 ? 'ringin.wav' : 'ringout.wav', () => announceBuzz('', playerName));
    $('ct-buzz-player-label').textContent = playerName;
    $('ct-buzz-score-value').textContent = state.ctScores[ctIndex];
    recordBuzzStats(decoded.teamIdx, decoded.playerIdx);
    renderCTLeaderboard();
  } else {
    $('ct-buzz-player-label').textContent = `ID: ${byte4}`;
    $('ct-buzz-score-value').textContent = '';
  }
}

// Builds the sorted (score descending) leaderboard rows from state.ctScores.
// Re-rendered wholesale on every score change since ordering can shift each time.
function renderCTLeaderboard() {
  const count = playersPerTeam();
  const entries = [];
  for (let i = 0; i < count; i++) entries.push({ ctIndex: i, name: state.teams[0].players[i], score: state.ctScores[i] });
  for (let i = 0; i < count; i++) entries.push({ ctIndex: count + i, name: state.teams[1].players[i], score: state.ctScores[count + i] });
  entries.sort((a, b) => b.score - a.score);

  const container = $('ct-leaderboard');
  container.innerHTML = '';
  entries.forEach(entry => {
    const row = document.createElement('div');
    row.className = 'ct-row' + (entry.ctIndex === state.ctBuzzedPlayerIdx ? ' highlight' : '');

    const nameEl = document.createElement('span');
    nameEl.className = 'ct-name';
    nameEl.textContent = entry.name;

    const scoreEl = document.createElement('span');
    scoreEl.className = 'ct-score';
    scoreEl.dataset.prompt = 'Click: add points. Right-click: subtract points.';
    scoreEl.textContent = entry.score;
    scoreEl.onclick = () => adjustCTScore(entry.ctIndex, 1);
    scoreEl.oncontextmenu = (e) => { e.preventDefault(); adjustCTScore(entry.ctIndex, -1); };

    row.appendChild(nameEl);
    row.appendChild(scoreEl);
    container.appendChild(row);
  });
}

function adjustCTScore(ctIndex, direction) {
  state.ctScores[ctIndex] += direction * state.config.scoreIncrement;
  if (state.ctScores[ctIndex] < 0) state.ctScores[ctIndex] = 0;

  if (direction === 1 && ctIndex === state.ctBuzzedPlayerIdx &&
      state.currentBuzz && !state.currentBuzz.pointAwarded) {
    const teamIdx = ctIndex < playersPerTeam() ? 0 : 1;
    state.currentBuzz.pointAwarded = true;
    state.stats.teams[teamIdx].tossupPoints++;
    state.stats.players[teamIdx][state.currentBuzz.playerIdx].tossupPoints++;
  }

  if (ctIndex === state.ctBuzzedPlayerIdx) $('ct-buzz-score-value').textContent = state.ctScores[ctIndex];
  renderCTLeaderboard();
}

// ── STATS ──────────────────────────────────────────────────────────────────

function initStatsData() {
  const count = playersPerTeam();
  state.stats.teams = [0, 1].map(() => ({
    tossupAttempts: 0, tossupPoints: 0,
    bonusAttempts: 0, bonusPoints: 0,
    interrupts: 0
  }));
  state.stats.players = [0, 1].map(() =>
    Array.from({ length: count }, () => ({
      tossupAttempts: 0, tossupPoints: 0, interrupts: 0,
      responseTimeTotalMs: 0, responseTimeCount: 0
    }))
  );
}

function highlightTeam(teamIdx) {
  clearHighlight();
  $(`score-box-${teamIdx}`).classList.add('highlight');
}

function clearHighlight() {
  $('score-box-0').classList.remove('highlight');
  $('score-box-1').classList.remove('highlight');
}

// A buzz is a tossup attempt for that player/team. If it happened before the
// tossup timer was started for this cycle, it's also an interrupt; otherwise
// its elapsed time since the timer started feeds that player's average response time.
function recordBuzzStats(teamIdx, playerIdx) {
  if (state.buzzerCheckActive) return; // buzzer check: buzzes display but don't count toward stats

  const teamStats   = state.stats.teams[teamIdx];
  const playerStats = state.stats.players[teamIdx][playerIdx];

  teamStats.tossupAttempts++;
  playerStats.tossupAttempts++;

  if (!state.tossupTimerStarted) {
    teamStats.interrupts++;
    playerStats.interrupts++;
  } else if (state.tossupStartTime !== null) {
    playerStats.responseTimeTotalMs += Date.now() - state.tossupStartTime;
    playerStats.responseTimeCount++;
  }

  state.currentBuzz = { teamIdx, playerIdx, pointAwarded: false };
}

function recordBonusAttempt(teamIdx) {
  state.stats.teams[teamIdx].bonusAttempts++;
}

// Resets the per-buzz-cycle stat state (called wherever a buzz is cleared/reset).
// Does NOT touch bonus eligibility/active state — that persists across the
// tossup-to-bonus transition until the next tossup timer start.
function resetBuzzCycle() {
  state.currentBuzz = null;
  state.tossupTimerStarted = false;
  state.tossupStartTime = null;
  state.inBonus = false;
  state.inIntro = false;
  clearHighlight();
}

function makeStatsRow(cells) {
  const tr = document.createElement('tr');
  cells.forEach(text => {
    const td = document.createElement('td');
    td.textContent = text;
    tr.appendChild(td);
  });
  return tr;
}

function renderStats() {
  if (!state.stats.teams.length) initStatsData();

  const teamBody = $('stats-team-body');
  teamBody.innerHTML = '';
  state.stats.teams.forEach((t, i) => {
    const tuPct = t.tossupAttempts > 0 ? Math.round(t.tossupPoints / t.tossupAttempts * 100) : 0;
    const bPct  = t.bonusAttempts  > 0 ? Math.round(t.bonusPoints  / t.bonusAttempts  * 100) : 0;
    teamBody.appendChild(makeStatsRow([
      state.teams[i].name,
      t.tossupAttempts, t.tossupPoints, `${tuPct}%`,
      t.bonusAttempts, t.bonusPoints, `${bPct}%`,
      t.interrupts
    ]));
  });

  const playerBody = $('stats-player-body');
  playerBody.innerHTML = '';
  state.stats.players.forEach((teamPlayers, teamIdx) => {
    teamPlayers.forEach((p, playerIdx) => {
      const tuPct = p.tossupAttempts > 0 ? Math.round(p.tossupPoints / p.tossupAttempts * 100) : 0;
      const avgResp = p.responseTimeCount > 0
        ? (p.responseTimeTotalMs / p.responseTimeCount / 1000).toFixed(1)
        : '—';
      playerBody.appendChild(makeStatsRow([
        state.teams[teamIdx].players[playerIdx],
        state.teams[teamIdx].name,
        p.tossupAttempts, p.tossupPoints, `${tuPct}%`,
        avgResp,
        p.interrupts
      ]));
    });
  });
}

// Resolves the DOM ids for whichever board is being driven. Classic has a team
// label; Cut Throat doesn't, so callers must guard teamLabel before using it.
// Pass `board` explicitly when the caller isn't necessarily running while that
// board's screen is the active one (e.g. Buzzer Check button wiring).
function activeBoardIds(board) {
  const isCT = board ? board === 'cutthroat' : $('cutthroat').classList.contains('active');
  if (isCT) {
    return {
      responseBox: 'ct-response-timer-box', responseValue: 'ct-response-timer-value',
      matchBox: 'ct-match-timer-box', matchValue: 'ct-match-timer-value',
      teamLabel: null, playerLabel: 'ct-buzz-player-label'
    };
  }
  return {
    responseBox: 'response-timer-box', responseValue: 'response-timer-value',
    matchBox: 'match-timer-box', matchValue: 'match-timer-value',
    teamLabel: 'buzz-team-label', playerLabel: 'buzz-player-label'
  };
}

// Buzzer Check is only useful once stats are being tracked (it exists to keep a
// substitution's test buzzes out of the stats), so hide it until Keep Match Stats
// is checked. If stats get unchecked mid-check, resume the match first.
function updateBuzzerCheckVisibility() {
  const show = state.keepStats;
  if (!show && state.buzzerCheckActive) {
    const activeButtonId = $('btn-buzzer-check').textContent === 'Resume Match' ? 'btn-buzzer-check' : 'ct-btn-buzzer-check';
    toggleBuzzerCheck(activeButtonId);
  }
  $('btn-buzzer-check').style.display = show ? '' : 'none';
  $('ct-btn-buzzer-check').style.display = show ? '' : 'none';
}

// Buzzer Check: lets operators test buzzers after a player substitution without
// touching stats or timers. Pressing it pauses the match timer (if running),
// blocks new timers/stats, and lets buzzes display normally so names can be
// confirmed. Pressing "Resume Match" clears the name label and un-pauses everything.
// `buttonId` identifies which board's button was pressed (btn-buzzer-check or
// ct-btn-buzzer-check), which also tells us which board's DOM to update.
function toggleBuzzerCheck(buttonId) {
  const board = buttonId === 'ct-btn-buzzer-check' ? 'cutthroat' : 'classic';
  const ids = activeBoardIds(board);
  const btn = $(buttonId);

  if (!state.buzzerCheckActive) {
    state.buzzerCheckActive = true;
    state.buzzerCheckMatchWasRunning = state.matchRunning;
    clearInterval(state.matchInterval);
    state.matchRunning = false;
    clearInterval(state.responseInterval);
    $(ids.responseBox).classList.remove('expired');

    // Clear any blocking state so test buzzes register and display freely.
    state.anyTimerExpired = false;
    state.responseExpired = false;
    state.inTimeout = false;
    state.inBonus = false;
    state.inIntro = false;
    state.buzzLocked = false;
    if (ids.teamLabel) $(ids.teamLabel).textContent = '';
    $(ids.playerLabel).textContent = '';

    btn.textContent = 'Resume Match';
  } else {
    state.buzzerCheckActive = false;
    if (ids.teamLabel) $(ids.teamLabel).textContent = '';
    $(ids.playerLabel).textContent = '';
    btn.textContent = 'Buzzer Check';

    if (state.buzzerCheckMatchWasRunning) startMatchTimer();
    state.buzzerCheckMatchWasRunning = false;
  }
}

function initScoreboard() {
  state.anyTimerExpired = false;
  state.buzzLocked = false;
  state.inTimeout = false;
  state.inBonus = false;
  state.inIntro = true;
  state.buzzerCheckActive = false;
  state.buzzerCheckMatchWasRunning = false;
  $('btn-buzzer-check').textContent = 'Buzzer Check';
  updateBuzzerCheckVisibility();

  updateScoreDisplay();
  $('score-name-0').textContent = state.teams[0].name;
  $('score-name-1').textContent = state.teams[1].name;
  $('buzz-team-label').textContent   = '';
  $('buzz-player-label').textContent = 'INQUISITOR';
  $('raw-byte-display').textContent  = '';

  if (!state.matchInitialized) {
    state.matchSeconds = parseMMSS(state.config.matchTimer);
    state.matchInitialized = true;
    initStatsData();
  }
  state.matchRunning  = false;
  $('match-timer-value').textContent    = formatMMSS(state.matchSeconds);
  $('response-timer-value').textContent = '00';

  // RESPONSE TIMER — left=tossup, right=bonus
  $('response-timer-box').onclick = () => startResponseTimer(state.config.tossupTimer, 'tossup');
  $('response-timer-box').oncontextmenu = (e) => {
    e.preventDefault();
    startResponseTimer(state.config.bonusTimer, 'bonus');
  };

  // MATCH TIMER — left=start, right=stop+60s timeout
  $('match-timer-box').onclick = () => startMatchTimer();
  $('match-timer-box').oncontextmenu = (e) => {
    e.preventDefault();
    callTimeout();
  };

  // Score boxes — left=increment, right=decrement
  $('score-box-0').onclick = () => adjustScore(0, 1);
  $('score-box-0').oncontextmenu = (e) => { e.preventDefault(); adjustScore(0, -1); };
  $('score-box-1').onclick = () => adjustScore(1, 1);
  $('score-box-1').oncontextmenu = (e) => { e.preventDefault(); adjustScore(1, -1); };

  // MENU button — pause timers, return to menu
  $('btn-back-to-menu').onclick = () => {
    clearInterval(state.matchInterval);
    clearInterval(state.responseInterval);
    state.matchRunning = false;
    populateMenu();
    showScreen('menu');
  };

  // BUZZER CHECK / RESUME MATCH — toggle stats/timer suspension for buzzer testing
  $('btn-buzzer-check').onclick = () => toggleBuzzerCheck('btn-buzzer-check');

  // Player label click — clear labels, reset expired state, send 124 then 125
  $('buzz-player-label').onclick = async () => {
    modCloseQuestion();
    $('buzz-team-label').textContent   = '';
    $('buzz-player-label').textContent = '';
    clearInterval(state.responseInterval);
    $('response-timer-value').textContent = '';
    $('response-timer-box').classList.remove('expired');
    state.anyTimerExpired = false;
    state.responseExpired = false;
    state.inTimeout = false;
    resetBuzzCycle();
    await resetBuzzers();
  };

  // Dismiss — close message box, clear team label, send reset to HID, unlock
  $('btn-dismiss').onclick = async () => {
    $('sb-msgbox').style.display = 'none';
    $('buzz-team-label').textContent = '';
    resetBuzzCycle();
    await resetBuzzers();
  };

  modPlacePanel('scoreboard', 'sb-footer');
}

function initCutthroat() {
  state.anyTimerExpired = false;
  state.buzzLocked = false;
  state.inTimeout = false;
  state.inBonus = false;
  state.inIntro = true;
  state.buzzerCheckActive = false;
  state.buzzerCheckMatchWasRunning = false;
  $('ct-btn-buzzer-check').textContent = 'Buzzer Check';
  updateBuzzerCheckVisibility();

  const count = playersPerTeam();
  if (state.ctScores.length !== count * 2) state.ctScores = new Array(count * 2).fill(0);
  state.ctBuzzedPlayerIdx = null;

  renderCTLeaderboard();
  $('ct-buzz-player-label').textContent = 'INQUISITOR';
  $('ct-buzz-score-value').textContent = '';
  $('ct-raw-byte-display').textContent = '';

  if (!state.matchInitialized) {
    state.matchSeconds = parseMMSS(state.config.matchTimer);
    state.matchInitialized = true;
    initStatsData();
  }
  state.matchRunning = false;
  $('ct-match-timer-value').textContent    = formatMMSS(state.matchSeconds);
  $('ct-response-timer-value').textContent = '00';

  // RESPONSE TIMER — left=tossup, right=bonus
  $('ct-response-timer-box').onclick = () => startResponseTimer(state.config.tossupTimer, 'tossup');
  $('ct-response-timer-box').oncontextmenu = (e) => {
    e.preventDefault();
    startResponseTimer(state.config.bonusTimer, 'bonus');
  };

  // MATCH TIMER — left=start, right=stop+60s timeout
  $('ct-match-timer-box').onclick = () => startMatchTimer();
  $('ct-match-timer-box').oncontextmenu = (e) => {
    e.preventDefault();
    callTimeout();
  };

  // MENU button — pause timers, return to menu
  $('ct-btn-back-to-menu').onclick = () => {
    clearInterval(state.matchInterval);
    clearInterval(state.responseInterval);
    state.matchRunning = false;
    populateMenu();
    showScreen('menu');
  };

  // BUZZER CHECK / RESUME MATCH — toggle stats/timer suspension for buzzer testing
  $('ct-btn-buzzer-check').onclick = () => toggleBuzzerCheck('ct-btn-buzzer-check');

  // Player label click — clear labels, reset expired state, send 124 then 125
  $('ct-buzz-player-label').onclick = async () => {
    modCloseQuestion();
    $('ct-buzz-player-label').textContent = '';
    $('ct-buzz-score-value').textContent = '';
    clearInterval(state.responseInterval);
    $('ct-response-timer-value').textContent = '';
    $('ct-response-timer-box').classList.remove('expired');
    state.anyTimerExpired = false;
    state.responseExpired = false;
    state.inTimeout = false;
    resetBuzzCycle();
    state.ctBuzzedPlayerIdx = null;
    renderCTLeaderboard();
    await resetBuzzers();
  };

  modPlacePanel('cutthroat', 'ct-footer');
}

function updateScoreDisplay() {
  $('score-val-0').textContent = state.scores[0];
  $('score-val-1').textContent = state.scores[1];
}

function adjustScore(teamIdx, direction) {
  state.scores[teamIdx] += direction * state.config.scoreIncrement;
  if (state.scores[teamIdx] < 0) state.scores[teamIdx] = 0;
  updateScoreDisplay();

  if (direction !== 1) return; // only a score increase can award a tossup/bonus point

  if (state.currentBuzz && !state.currentBuzz.pointAwarded && state.currentBuzz.teamIdx === teamIdx) {
    state.currentBuzz.pointAwarded = true;
    state.stats.teams[teamIdx].tossupPoints++;
    state.stats.players[teamIdx][state.currentBuzz.playerIdx].tossupPoints++;
    state.bonusEligibleTeam = teamIdx;
  } else if (state.bonusActiveTeam === teamIdx && !state.bonusPointAwarded) {
    state.bonusPointAwarded = true;
    state.stats.teams[teamIdx].bonusPoints++;
  }
}

function startResponseTimer(seconds, mode) {
  if (state.buzzerCheckActive) return;
  const ids = activeBoardIds();
  const isCT = ids.teamLabel === null;
  clearInterval(state.responseInterval);
  state.responseSeconds = seconds;
  state.responseExpired = false;
  $(ids.responseBox).classList.remove('expired');
  $(ids.responseValue).textContent = String(state.responseSeconds).padStart(2, '0');

  if (mode === 'tossup') {
    state.tossupTimerStarted = true;
    state.tossupStartTime = Date.now();
    state.bonusActiveTeam = null;
    state.bonusPointAwarded = false;
    state.inBonus = false;
    state.inIntro = false;
    if (!isCT) clearHighlight();
  } else if (mode === 'bonus') {
    state.inBonus = true;
    if (ids.teamLabel) $(ids.teamLabel).textContent = '';
    $(ids.playerLabel).textContent = 'Bonus';
    if (state.bonusEligibleTeam !== null) {
      recordBonusAttempt(state.bonusEligibleTeam);
      state.bonusActiveTeam = state.bonusEligibleTeam;
      state.bonusPointAwarded = false;
      state.bonusEligibleTeam = null;
      if (!isCT) highlightTeam(state.bonusActiveTeam);
    }
  }

  state.responseInterval = setInterval(() => {
    state.responseSeconds--;
    $(ids.responseValue).textContent =
      String(Math.max(0, state.responseSeconds)).padStart(2, '0');
    if (state.responseSeconds <= 0) {
      clearInterval(state.responseInterval);
      state.responseExpired = true;
      state.anyTimerExpired = true;
      state.buzzLocked = true;
      modCloseQuestion();
      $(ids.responseBox).classList.add('expired');
      // On Cut Throat only the tossup (left-click) timer prints TIME EXPIRED;
      // a bonus-timer expiry there leaves whatever label ("Bonus") is showing.
      if (!isCT || mode === 'tossup') {
        if (ids.teamLabel) $(ids.teamLabel).textContent = '';
        $(ids.playerLabel).textContent = 'TIME EXPIRED';
      }
      playSound('Windows XP Hardware Fail.wav');
    }
  }, 1000);
}

function startMatchTimer() {
  if (state.buzzerCheckActive) return;
  if (state.matchRunning) return;
  const ids = activeBoardIds();
  const isCT = ids.teamLabel === null;
  clearInterval(state.matchInterval);
  clearInterval(state.timeoutInterval);
  state.matchRunning = true;
  $(ids.matchBox).classList.remove('expired');

  state.matchInterval = setInterval(() => {
    state.matchSeconds--;
    $(ids.matchValue).textContent = formatMMSS(Math.max(0, state.matchSeconds));
    if (state.matchSeconds <= 0) {
      clearInterval(state.matchInterval);
      state.matchRunning = false;
      state.anyTimerExpired = true;
      state.buzzLocked = true;
      modCloseQuestion();
      $(ids.matchBox).classList.add('expired');
      if (ids.teamLabel) $(ids.teamLabel).textContent = '';
      $(ids.playerLabel).textContent = isCT ? 'Match Over' : 'TIME EXPIRED';
      playSound('Windows XP Hardware Fail.wav');
    }
  }, 1000);
}

function callTimeout() {
  if (state.buzzerCheckActive) return;
  const ids = activeBoardIds();
  clearInterval(state.matchInterval);
  clearInterval(state.responseInterval);
  state.matchRunning = false;
  state.inTimeout = true;
  if (ids.teamLabel) $(ids.teamLabel).textContent = '';
  $(ids.playerLabel).textContent = 'Time Out';
  startResponseTimer(60);
}

// ── KEYBOARD ───────────────────────────────────────────────────────────────
document.addEventListener('keydown', async (e) => {
  const onScoreboard = $('scoreboard').classList.contains('active');
  const onCutthroat  = $('cutthroat').classList.contains('active');
  if (e.code === 'Space' && (onScoreboard || onCutthroat)) {
    e.preventDefault(); // prevent page scroll
    modCloseQuestion(); // Computer Moderator: close the question window (the clear + arm below is the existing behaviour)
    const ids = activeBoardIds();
    if (ids.teamLabel) $(ids.teamLabel).textContent = '';
    $(ids.playerLabel).textContent = '';
    state.anyTimerExpired = false;
    state.responseExpired = false;
    state.inTimeout = false;
    resetBuzzCycle();
    if (onCutthroat) {
      state.ctBuzzedPlayerIdx = null;
      $('ct-buzz-score-value').textContent = '';
      renderCTLeaderboard();
    }
    await resetBuzzers();
  }
});

// ── 4:3 RESIZE ─────────────────────────────────────────────────────────────
function resizeApp() {
  const container = document.getElementById('app-container');
  const ww = window.innerWidth;
  const wh = window.innerHeight;
  if (ww / wh > 4 / 3) {
    // Wider than 4:3 — constrain by height, letterbox sides
    container.style.width  = Math.round(wh * 4 / 3) + 'px';
    container.style.height = wh + 'px';
  } else {
    // Taller than 4:3 — constrain by width, letterbox top/bottom
    container.style.width  = ww + 'px';
    container.style.height = Math.round(ww * 3 / 4) + 'px';
  }
  // 1% of the app width, so text that must be readable from across a room (the Computer Moderator
  // question) can scale with the screen -- rem sizes elsewhere stay fixed.
  container.style.setProperty('--u', (container.offsetWidth / 100) + 'px');
}
window.addEventListener('resize', resizeApp);

// ── INIT ───────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  resizeApp();
  initSplash();
  initMenu();
  initModerator();
  showScreen('splash');
  tryAutoLoadSetupFile(); // silently restore this device's last-saved setup (local storage, then serve.py if present)
});
