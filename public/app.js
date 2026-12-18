// PCP Helper frontend: receptionist dashboard + call simulator.
const $ = (sel) => document.querySelector(sel);

// FlowState Tag: the label carries the meaning; only "done well" and
// "live" states get the selected (blue) treatment.
const STATUS = {
  pending: ['Not called', false, 'circle-dashed'],
  in_call: ['On a call', true, 'phone-call'],
  rescheduled: ['Rescheduled', true, 'check'],
  declined: ['Declined', false, 'x'],
  callback_requested: ['Callback requested', false, 'phone-incoming'],
  wrong_person: ['Reached someone else', false, 'user-x'],
  unverified: ['Could not verify', false, 'shield-alert'],
  voicemail: ['Left voicemail', false, 'voicemail'],
  hung_up: ['Call ended early', false, 'phone-off'],
  other: ['Needs staff follow-up', false, 'flag'],
};

const state = {
  view: 'queue',
  config: null,
  patients: [],
  calls: [],
  call: null,        // the call shown in the phone panel
  patient: null,
  busy: false,       // waiting on the server
  timer: null,
};

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Lucide icons, rendered the way FlowState's Icon component does it:
// a real inline SVG that inherits currentColor. Filled only when active.
const toPascal = (n) => String(n).split(/[-_\s]+/).map((p) => p[0].toUpperCase() + p.slice(1)).join('');
function hydrateIcons(root = document) {
  if (!window.lucide) return;
  root.querySelectorAll('.icon[data-icon]').forEach((el) => {
    const key = el.dataset.icon + (el.dataset.filled ? ':f' : '');
    if (el.dataset.rendered === key) return;
    const node = window.lucide.icons[toPascal(el.dataset.icon)];
    if (!node) return;
    const svg = window.lucide.createElement(node);
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.setAttribute('fill', el.dataset.filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('aria-hidden', 'true');
    el.replaceChildren(svg);
    el.dataset.rendered = key;
  });
}
const icon = (name) => `<span class="icon" data-icon="${name}"></span>`;
const statusPill = (status) => {
  const [label, selected, ic] = STATUS[status] || [status, false, 'circle'];
  return `<span class="tag${selected ? ' selected' : ''}">${icon(ic)}${esc(label)}</span>`;
};
const fmtClock = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const fmtShort = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/, (\d+:)/, ' · $1');
const fmtDob = (dob) => new Date(`${dob}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 6000);
}

const callActive = () => state.call && !state.call.ended;

// ---------- voice output ----------
const voice = {
  audio: null,
  token: 0,
  stop() {
    this.token++;
    if (this.audio) { this.audio.pause(); this.audio = null; }
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    document.querySelectorAll('.msg.speaking').forEach((el) => el.classList.remove('speaking'));
  },
  async speak(text, el) {
    this.stop();
    if (!$('#sound-toggle').checked) return;
    const token = this.token;
    el?.classList.add('speaking');
    try {
      if (state.config.voiceMode === 'elevenlabs') {
        try {
          const res = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
          if (token !== this.token) return;
          if (res.status === 200) {
            const url = URL.createObjectURL(await res.blob());
            if (token !== this.token) return;
            await this.playAudio(url);
            URL.revokeObjectURL(url);
            return;
          }
          if (res.status !== 204) {
            const data = await res.json().catch(() => ({}));
            toast(`ElevenLabs voice failed, using the browser voice. ${data.error || ''}`);
          }
        } catch (err) {
          toast(`ElevenLabs voice failed, using the browser voice. ${err.message}`);
        }
      }
      if (token === this.token) await this.browserSpeak(text);
    } finally {
      if (token === this.token) el?.classList.remove('speaking');
    }
  },
  playAudio(url) {
    return new Promise((resolve) => {
      const audio = new Audio(url);
      this.audio = audio;
      audio.onended = audio.onerror = audio.onpause = () => resolve();
      audio.play().catch(resolve);
    });
  },
  browserSpeak(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window)) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
      u.voice = voices.find((v) => /samantha|google us english|aria|jenny|female/i.test(v.name)) || voices[0] || null;
      u.rate = 1.02;
      u.onend = u.onerror = () => resolve();
      speechSynthesis.speak(u);
    });
  },
};

// ---------- voice input (Web Speech API) ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const mic = {
  rec: null,
  listening: false,
  start() {
    if (!SR || this.listening || !callActive() || state.busy) return;
    voice.stop();
    const rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let finalText = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
        else interim += e.results[i][0].transcript;
      }
      $('#reply-input').value = (finalText + interim).trim();
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed') toast('Microphone access was blocked. You can still type your answers.');
    };
    rec.onend = () => {
      this.listening = false;
      this.rec = null;
      $('#mic-btn').classList.remove('on');
      if (finalText.trim()) sendReply(finalText.trim());
    };
    this.rec = rec;
    this.listening = true;
    $('#mic-btn').classList.add('on');
    rec.start();
  },
  stop() { if (this.rec) this.rec.stop(); },
};

// ---------- rendering ----------
function renderHeader() {
  const c = state.config;
  $('#clinic-name').textContent = c.clinic.name;
  $('#clinic-phone').textContent = c.clinic.phone;
  const agent = $('#agent-tag');
  agent.innerHTML = `${icon('bot')}${c.agentMode === 'openai' ? `OpenAI ${esc(c.model)}` : 'Demo script'}`;
  agent.classList.toggle('selected', c.agentMode === 'openai');
  agent.title = c.agentMode === 'openai' ? 'Conversations are generated by OpenAI' : 'Add OPENAI_API_KEY to .env to use the real AI agent';
  const v = $('#voice-tag');
  v.innerHTML = `${icon('audio-lines')}${c.voiceMode === 'elevenlabs' ? 'ElevenLabs voice' : 'Browser voice'}`;
  v.classList.toggle('selected', c.voiceMode === 'elevenlabs');
  v.title = c.voiceMode === 'elevenlabs' ? 'Agent speech is generated by ElevenLabs' : 'Add ELEVENLABS_API_KEY to .env for a realistic voice';
  hydrateIcons($('.topbar'));
}

function renderStats(stats) {
  $('#stat-calls').textContent = stats.calls;
  $('#stat-rescheduled').textContent = stats.rescheduled;
  $('#stat-saved').textContent = stats.minutesSaved;

  const left = state.patients.filter((p) => ['pending', 'voicemail', 'hung_up'].includes(p.status)).length;
  $('#hero-message').innerHTML = left === 0
    ? `Every patient from yesterday has been reached. <span class="hero-number">${stats.minutesSaved}</span> minutes of calls are off your desk today.`
    : `You have <span class="hero-number">${left}</span> ${left === 1 ? 'patient' : 'patients'} left to call from yesterday's no-shows. The agent can take them while you run insurance checks.`;

  const reached = state.patients.filter((p) => !['pending', 'in_call'].includes(p.status)).length;
  const total = state.patients.length;
  $('#milestone-sub').textContent = reached === total
    ? 'The whole queue has been worked.'
    : `${total - reached} of ${total} patients still waiting on a call.`;
  $('#progress-fill').style.width = `${total ? (reached / total) * 100 : 0}%`;
  $('#progress-label').textContent = `${reached} of ${total} reached`;
}

function renderPatients() {
  const busy = callActive() || state.busy;
  $('#patient-rows').innerHTML = state.patients.map((p) => `
    <div class="row${state.call && state.call.patientId === p.id && callActive() ? ' active' : ''}">
      <div><div class="row-name">${esc(p.name)}</div><div class="row-sub">${esc(p.phone)}</div></div>
      <div><div class="row-main">${esc(fmtShort(p.missedAt))}</div><div class="row-sub">${esc(p.visitType)} · ${esc(p.doctor)}</div></div>
      <div class="row-status">${statusPill(p.status)}${p.newAppointmentLabel ? `<span class="row-sub">New: ${esc(p.newAppointmentLabel)}</span>` : ''}</div>
      <div class="row-actions">
        <button class="btn ghost sm" type="button" data-call="${p.id}" ${busy ? 'disabled' : ''}>${icon('phone')}Call</button>
        <button class="icon-btn sm" type="button" data-voicemail="${p.id}" ${busy ? 'disabled' : ''} aria-label="Simulate no answer (voicemail)" title="Simulate no answer (voicemail)">${icon('voicemail')}</button>
      </div>
    </div>`).join('');
  $('#call-next-btn').disabled = busy;
  hydrateIcons($('#patient-rows'));
}

function renderLog() {
  const calls = state.calls.filter((c) => c.ended);
  if (!calls.length) {
    $('#call-log').innerHTML = '<div class="surface log-empty">No calls yet. Start one from the Follow-up Queue and it will show up here.</div>';
    return;
  }
  const agentName = esc(state.config.clinic.agentName);
  const open = new Set([...document.querySelectorAll('.log-item[open]')].map((el) => el.dataset.id));
  $('#call-log').innerHTML = calls.map((c) => `
    <details class="surface log-item" data-id="${c.id}" ${open.has(c.id) ? 'open' : ''}>
      <summary>
        <span class="log-name">${esc(c.patientName)}<span class="log-snippet">${esc(c.summary)}</span></span>
        ${statusPill(c.outcome)}
        <span class="log-when">${fmtClock(c.startedAt)}</span>
        <span class="icon chev" data-icon="chevron-down"></span>
      </summary>
      <div class="log-body">
        <div class="log-note"><b>Note for staff:</b> ${esc(c.summary)}${c.bookedLabel ? `<br><b>New appointment:</b> ${esc(c.bookedLabel)}` : ''}</div>
        <div class="log-lines">${c.messages.map((m) => m.role === 'system'
          ? `<div><em>${esc(m.text)}</em></div>`
          : `<div><b>${m.role === 'agent' ? agentName : 'Patient'}:</b> ${esc(m.text)}</div>`).join('')}</div>
      </div>
    </details>`).join('');
  hydrateIcons($('#call-log'));
}

function renderTranscript({ typing = false } = {}) {
  const agentName = state.config.clinic.agentName;
  const el = $('#transcript');
  el.innerHTML = state.call.messages.map((m) => m.role === 'system'
    ? `<div class="msg system">${esc(m.text)}</div>`
    : `<div class="msg ${m.role}"><span class="who">${m.role === 'agent' ? `${esc(agentName)} (AI agent)` : 'Patient (you)'}</span><div class="bubble">${esc(m.text)}</div></div>`,
  ).join('') + (typing ? `<div class="loader" role="status"><span class="loader-title">${esc(agentName)} is replying</span><div class="loader-rule"><span></span></div></div>` : '');
  el.scrollTop = el.scrollHeight;
}

function lastAgentEl() {
  const els = document.querySelectorAll('#transcript .msg.agent');
  return els[els.length - 1];
}

function renderQuickReplies() {
  const p = state.patient;
  const replies = [
    `Yes, this is ${p.firstName}`,
    `It's ${fmtDob(p.dob)}`,
    'Yes, let\'s reschedule',
    'The first one works',
    'Do you have anything later?',
    'No thanks, not right now',
    'Can someone call me back later?',
    'Sorry, wrong number',
  ];
  $('#quick-replies').innerHTML = replies.map((r) => `<button type="button" class="chip" aria-disabled="${state.busy}">${esc(r)}</button>`).join('');
}

function renderPhone() {
  if (!state.call) {
    $('#phone-idle').classList.remove('hidden');
    $('#phone-call').classList.add('hidden');
    return;
  }
  const { call, patient } = state;
  $('#phone-idle').classList.add('hidden');
  $('#phone-call').classList.remove('hidden');
  $('#call-name').textContent = patient.name;
  $('#call-phone').textContent = patient.phone;
  const status = $('#call-status');
  status.textContent = call.ended ? 'Call ended' : state.busy && !call.id ? 'Dialing' : 'Connected';
  status.classList.toggle('live', !call.ended);

  $('#roleplay-info').innerHTML = `
    <dt>Name</dt><dd>${esc(patient.name)}</dd>
    <dt>Date of birth</dt><dd>${esc(fmtDob(patient.dob))}</dd>
    <dt>Missed</dt><dd>${esc(patient.visitType)}, ${esc(patient.missedLabel)}</dd>
    <dt>Doctor</dt><dd>${esc(patient.doctor)}</dd>`;

  $('#call-input').classList.toggle('hidden', call.ended);
  $('#hangup-btn').classList.toggle('hidden', call.ended);
  $('#reply-input').disabled = state.busy;
  $('#send-btn').disabled = state.busy;
  $('#mic-btn').disabled = state.busy || !SR;
  $('#mic-btn').title = SR ? 'Speak your answer' : 'Speech input needs Chrome or Edge. Type your answer instead.';
  renderQuickReplies();

  const result = $('#call-result');
  if (call.ended) {
    result.classList.remove('hidden');
    result.innerHTML = `
      <div class="result-row"><span class="result-title">Outcome</span>${statusPill(call.outcome)}</div>
      <p class="result-summary">${esc(call.summary)}</p>
      ${call.bookedLabel ? `<div class="result-booked"><span class="label">New appointment</span>${esc(call.bookedLabel)}</div>` : ''}
      <div class="result-row">
        <span class="result-foot">Saved to the Call Log.</span>
        <button class="btn ghost sm" type="button" id="close-call-btn">Done</button>
      </div>`;
    hydrateIcons(result);
  } else {
    result.classList.add('hidden');
  }
}

function renderView() {
  $('#view-queue').classList.toggle('hidden', state.view !== 'queue');
  $('#view-log').classList.toggle('hidden', state.view !== 'log');
  document.querySelectorAll('.nav-item').forEach((el) => {
    const active = el.dataset.nav === state.view;
    if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    const ic = el.querySelector('.icon');
    if (active) ic.dataset.filled = '1'; else delete ic.dataset.filled;
  });
  hydrateIcons(document.querySelector('.sidebar'));
}

function navigate(view) {
  state.view = view === 'log' ? 'log' : 'queue';
  if (location.hash !== `#${state.view}`) history.replaceState(null, '', `#${state.view}`);
  renderView();
  window.scrollTo({ top: 0 });
}

function renderAll() {
  renderPatients();
  renderPhone();
  renderLog();
}

function tickTimer() {
  if (!state.call) return;
  const end = state.call.endedAt ? new Date(state.call.endedAt) : new Date();
  const secs = Math.max(0, Math.floor((end - new Date(state.call.startedAt)) / 1000));
  $('#call-timer').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

// ---------- data ----------
async function refresh() {
  const data = await api('/api/dashboard');
  state.patients = data.patients;
  state.calls = data.calls;
  if (state.patient) state.patient = state.patients.find((p) => p.id === state.patient.id) || state.patient;
  renderStats(data.stats);
  renderAll();
}

// ---------- call flow ----------
async function startCall(patientId, answered = true) {
  if (callActive() || state.busy) return;
  voice.stop();
  state.busy = true;
  state.patient = state.patients.find((p) => p.id === patientId);
  state.call = { patientId, messages: [{ role: 'system', text: answered ? 'Dialing…' : 'Dialing… no answer.' }], ended: false, startedAt: new Date().toISOString() };
  renderAll();
  renderTranscript({ typing: true });
  clearInterval(state.timer);
  state.timer = setInterval(tickTimer, 1000);

  try {
    const data = await api('/api/calls', { patientId, answered });
    state.call = data.call;
    state.patient = data.patient;
  } catch (err) {
    toast(err.message);
    state.call = null;
    state.busy = false;
    clearInterval(state.timer);
    await refresh();
    return;
  }
  state.busy = false;
  await refresh();
  renderTranscript();
  $('#reply-input').focus();
  await afterAgentTurn();
}

async function sendReply(text) {
  text = text.trim();
  if (!text || !callActive() || state.busy) return;
  voice.stop();
  mic.stop();
  state.busy = true;
  $('#reply-input').value = '';
  state.call.messages.push({ role: 'patient', text });
  renderPhone();
  renderTranscript({ typing: true });

  try {
    const data = await api(`/api/calls/${state.call.id}/messages`, { text });
    state.call = data.call;
  } catch (err) {
    toast(err.message);
    state.call.messages.pop();
    $('#reply-input').value = text;
  }
  state.busy = false;
  renderTranscript();
  await refresh();
  $('#reply-input').focus();
  await afterAgentTurn();
}

async function afterAgentTurn() {
  const last = state.call.messages[state.call.messages.length - 1];
  if (last && last.role === 'agent') await voice.speak(last.text, lastAgentEl());
  if (state.call && state.call.ended) {
    clearInterval(state.timer);
    tickTimer();
  } else if ($('#handsfree-toggle').checked && SR && state.call && !state.busy) {
    mic.start();
  }
}

async function hangUp() {
  if (!callActive()) return;
  voice.stop();
  mic.stop();
  try {
    const data = await api(`/api/calls/${state.call.id}/hangup`, {});
    state.call = data.call;
  } catch (err) { toast(err.message); }
  clearInterval(state.timer);
  tickTimer();
  renderTranscript();
  await refresh();
}

function closeCall() {
  voice.stop();
  state.call = null;
  state.patient = null;
  renderAll();
}

// ---------- events ----------
$('#patient-rows').addEventListener('click', (e) => {
  const callBtn = e.target.closest('[data-call]');
  const vmBtn = e.target.closest('[data-voicemail]');
  if (callBtn) startCall(callBtn.dataset.call, true);
  if (vmBtn) startCall(vmBtn.dataset.voicemail, false);
});

$('#call-next-btn').addEventListener('click', () => {
  const next = state.patients.find((p) => p.status === 'pending')
    || state.patients.find((p) => ['voicemail', 'hung_up'].includes(p.status));
  if (!next) return toast('Everyone in the queue has been reached.');
  startCall(next.id, true);
});

$('#reply-form').addEventListener('submit', (e) => {
  e.preventDefault();
  sendReply($('#reply-input').value);
});

$('#quick-replies').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (chip && chip.getAttribute('aria-disabled') !== 'true') sendReply(chip.textContent);
});

$('#mic-btn').addEventListener('click', () => (mic.listening ? mic.stop() : mic.start()));
$('#hangup-btn').addEventListener('click', hangUp);
$('#phone').addEventListener('click', (e) => { if (e.target.id === 'close-call-btn') closeCall(); });
$('#sound-toggle').addEventListener('change', (e) => { if (!e.target.checked) voice.stop(); });

const modal = {
  open() { $('#modal').classList.remove('hidden'); $('#modal-cancel').focus(); },
  close() { $('#modal').classList.add('hidden'); },
};
$('#reset-btn').addEventListener('click', () => {
  if (callActive()) return toast('Finish or end the current call first.');
  modal.open();
});
$('#modal-cancel').addEventListener('click', modal.close);
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') modal.close(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') modal.close(); });
$('#modal-confirm').addEventListener('click', async () => {
  modal.close();
  await api('/api/reset', {});
  closeCall();
  await refresh();
  toast('Demo reset. All six patients are back in the queue.');
});

document.querySelectorAll('[data-nav]').forEach((el) => el.addEventListener('click', (e) => {
  e.preventDefault();
  navigate(el.dataset.nav);
}));

// Some browsers load speech voices asynchronously.
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};

(async function init() {
  try {
    state.config = await api('/api/config');
    renderHeader();
    hydrateIcons();
    navigate(location.hash.replace('#', ''));
    await refresh();
  } catch (err) {
    toast(`Could not reach the server: ${err.message}`);
  }
})();
