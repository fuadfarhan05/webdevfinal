// PCP Helper frontend: receptionist dashboard + call simulator.
const $ = (sel) => document.querySelector(sel);

const STATUS = {
  pending: ['Not called', 'pending'],
  in_call: ['On a call', 'info'],
  rescheduled: ['Rescheduled', 'good'],
  declined: ['Declined', 'bad'],
  callback_requested: ['Callback requested', 'warn'],
  wrong_person: ['Reached someone else', 'warn'],
  unverified: ['Could not verify', 'warn'],
  voicemail: ['Left voicemail', 'info'],
  hung_up: ['Call ended early', 'warn'],
  other: ['Needs staff follow-up', 'warn'],
};

const state = {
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
const statusPill = (status) => {
  const [label, tone] = STATUS[status] || [status, 'pending'];
  return `<span class="status st-${tone}">${esc(label)}</span>`;
};
const fmtClock = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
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
      $('#mic-btn').classList.remove('listening');
      if (finalText.trim()) sendReply(finalText.trim());
    };
    this.rec = rec;
    this.listening = true;
    $('#mic-btn').classList.add('listening');
    rec.start();
  },
  stop() { if (this.rec) this.rec.stop(); },
};

// ---------- rendering ----------
function renderHeader() {
  const c = state.config;
  $('#clinic-name').textContent = c.clinic.name;
  const agent = $('#agent-badge');
  agent.textContent = c.agentMode === 'openai' ? `AI agent: OpenAI ${c.model}` : 'AI agent: Demo script';
  agent.classList.toggle('live', c.agentMode === 'openai');
  agent.title = c.agentMode === 'openai' ? 'Conversations are generated by OpenAI' : 'Add OPENAI_API_KEY to .env to use the real AI agent';
  const v = $('#voice-badge');
  v.textContent = c.voiceMode === 'elevenlabs' ? 'Voice: ElevenLabs' : 'Voice: Browser';
  v.classList.toggle('live', c.voiceMode === 'elevenlabs');
  v.title = c.voiceMode === 'elevenlabs' ? 'Agent speech is generated by ElevenLabs' : 'Add ELEVENLABS_API_KEY to .env for a realistic voice';
}

function renderStats(stats) {
  $('#stat-missed').textContent = stats.missed;
  $('#stat-calls').textContent = stats.calls;
  $('#stat-rescheduled').textContent = stats.rescheduled;
  $('#stat-saved').textContent = `${stats.minutesSaved} min`;
}

function renderPatients() {
  const busy = callActive() || state.busy;
  $('#patient-rows').innerHTML = state.patients.map((p) => `
    <tr class="${state.call && state.call.patientId === p.id && callActive() ? 'active' : ''}">
      <td><div class="p-name">${esc(p.name)}</div><div class="p-sub">${esc(p.phone)}</div></td>
      <td><div>${esc(p.missedLabel)}</div><div class="p-sub">${esc(p.visitType)} · ${esc(p.doctor)}</div></td>
      <td>${statusPill(p.status)}${p.newAppointmentLabel ? `<div class="p-sub">New: ${esc(p.newAppointmentLabel)}</div>` : ''}</td>
      <td class="right"><div class="row-actions">
        <button class="btn small primary" data-call="${p.id}" ${busy ? 'disabled' : ''}>Call</button>
        <button class="btn small" data-voicemail="${p.id}" ${busy ? 'disabled' : ''} title="Simulate no answer">Voicemail</button>
      </div></td>
    </tr>`).join('');
  $('#call-next-btn').disabled = busy;
}

function renderLog() {
  const calls = state.calls.filter((c) => c.ended);
  if (!calls.length) {
    $('#call-log').innerHTML = '<div class="log-empty">No calls yet. Start one from the queue above.</div>';
    return;
  }
  const open = new Set([...document.querySelectorAll('.log-item[open]')].map((el) => el.dataset.id));
  $('#call-log').innerHTML = calls.map((c) => `
    <details class="log-item" data-id="${c.id}" ${open.has(c.id) ? 'open' : ''}>
      <summary>
        <span class="p-name">${esc(c.patientName)}</span>
        ${statusPill(c.outcome)}
        <span class="when">${fmtClock(c.startedAt)}</span>
      </summary>
      <div class="log-body">
        <div class="note"><strong>Note for staff:</strong> ${esc(c.summary)}${c.bookedLabel ? `<br><strong>New appointment:</strong> ${esc(c.bookedLabel)}` : ''}</div>
        <div class="lines">${c.messages.map((m) => m.role === 'system'
          ? `<div><em>${esc(m.text)}</em></div>`
          : `<div><b>${m.role === 'agent' ? esc(state.config.clinic.agentName) : 'Patient'}:</b> ${esc(m.text)}</div>`).join('')}</div>
      </div>
    </details>`).join('');
}

function renderTranscript({ typing = false } = {}) {
  const agentName = state.config.clinic.agentName;
  const el = $('#transcript');
  el.innerHTML = state.call.messages.map((m) => m.role === 'system'
    ? `<div class="msg system">${esc(m.text)}</div>`
    : `<div class="msg ${m.role}"><span class="who">${m.role === 'agent' ? `${esc(agentName)} (AI agent)` : 'Patient (you)'}</span><div class="bubble">${esc(m.text)}</div></div>`,
  ).join('') + (typing ? '<div class="msg agent typing"><span class="who">' + esc(agentName) + '</span><div class="bubble"><span></span><span></span><span></span></div></div>' : '');
  el.scrollTop = el.scrollHeight;
}

function lastAgentEl() {
  const els = document.querySelectorAll('#transcript .msg.agent:not(.typing)');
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
  $('#quick-replies').innerHTML = replies.map((r) => `<button type="button" class="chip" ${state.busy ? 'disabled' : ''}>${esc(r)}</button>`).join('');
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
  $('#call-name').textContent = `${patient.name} · ${patient.phone}`;
  const status = $('#call-status');
  status.textContent = call.ended ? 'Call ended' : 'Connected';
  status.classList.toggle('ended', call.ended);

  $('#roleplay-info').innerHTML = `
    <dt>Name</dt><dd>${esc(patient.name)}</dd>
    <dt>Date of birth</dt><dd>${esc(fmtDob(patient.dob))}</dd>
    <dt>Missed</dt><dd>${esc(patient.visitType)}, ${esc(patient.missedLabel)}</dd>
    <dt>Doctor</dt><dd>${esc(patient.doctor)}</dd>`;

  $('#call-input').classList.toggle('hidden', call.ended);
  $('#reply-input').disabled = state.busy;
  $('#send-btn').disabled = state.busy;
  $('#mic-btn').disabled = state.busy || !SR;
  $('#mic-btn').title = SR ? 'Speak your answer' : 'Speech input needs Chrome or Edge. You can type instead.';
  renderQuickReplies();

  const result = $('#call-result');
  if (call.ended) {
    result.classList.remove('hidden');
    result.innerHTML = `
      <div class="result-row"><strong>Outcome</strong>${statusPill(call.outcome)}</div>
      <p>${esc(call.summary)}</p>
      ${call.bookedLabel ? `<div class="booked">New appointment: ${esc(call.bookedLabel)}</div>` : ''}
      <div class="result-row">
        <span class="muted">Logged to the call log for the front desk.</span>
        <button class="btn primary small" id="close-call-btn">Done</button>
      </div>`;
  } else {
    result.classList.add('hidden');
  }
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
  if (chip) sendReply(chip.textContent);
});

$('#mic-btn').addEventListener('click', () => (mic.listening ? mic.stop() : mic.start()));
$('#hangup-btn').addEventListener('click', hangUp);
$('#phone').addEventListener('click', (e) => { if (e.target.id === 'close-call-btn') closeCall(); });
$('#sound-toggle').addEventListener('change', (e) => { if (!e.target.checked) voice.stop(); });

$('#reset-btn').addEventListener('click', async () => {
  if (callActive()) return toast('Finish or end the current call first.');
  if (!confirm('Reset all demo patients, bookings and the call log?')) return;
  await api('/api/reset', {});
  closeCall();
  await refresh();
  toast('Demo data reset.');
});

// Some browsers load speech voices asynchronously.
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};

(async function init() {
  try {
    state.config = await api('/api/config');
    renderHeader();
    await refresh();
  } catch (err) {
    toast(`Could not reach the server: ${err.message}`);
  }
})();
