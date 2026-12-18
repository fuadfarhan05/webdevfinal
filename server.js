require('dotenv').config();
const path = require('path');
const express = require('express');
const store = require('./src/store');
const tts = require('./src/tts');
const openaiAgent = require('./src/agents/openaiAgent');
const demoAgent = require('./src/agents/demoAgent');

const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const useOpenAI = () => Boolean(process.env.OPENAI_API_KEY) && process.env.FORCE_DEMO !== 'true';
const agentFor = (call) => (call.mode === 'openai' ? openaiAgent : demoAgent);

// Wrap async route handlers so errors become JSON responses.
const route = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(err);
  res.status(err.status || 502).json({ error: err.message });
});
const httpError = (status, message) => Object.assign(new Error(message), { status });

app.get('/api/config', (req, res) => {
  res.json({
    clinic: store.CLINIC,
    agentMode: useOpenAI() ? 'openai' : 'demo',
    voiceMode: tts.enabled() ? 'elevenlabs' : 'browser',
    model: useOpenAI() ? (process.env.OPENAI_MODEL || 'gpt-4o-mini') : null,
  });
});

app.get('/api/dashboard', (req, res) => {
  res.json({ stats: store.stats(), patients: store.listPatients(), calls: store.listCalls() });
});

// Start a call. answered=false simulates no pickup, so the agent leaves a voicemail.
app.post('/api/calls', route(async (req, res) => {
  const { patientId, answered = true } = req.body || {};
  const patient = store.getPatient(patientId);
  if (!patient) throw httpError(404, 'Patient not found');
  if (patient.status === 'in_call') throw httpError(409, 'That patient is already on a call');

  const call = store.createCall(patient, useOpenAI() ? 'openai' : 'demo');
  try {
    if (!answered) {
      const { name, phone, agentName } = store.CLINIC;
      store.addMessage(call, 'system', 'No answer. Reached voicemail.');
      // Voicemails stay minimal for privacy: no appointment or health details.
      store.addMessage(call, 'agent',
        `Hi, this message is for ${patient.firstName}. This is ${agentName}, an automated assistant from ${name}. Please give us a call back at ${phone} at your convenience. Thank you!`);
      store.endCall(call, 'voicemail', 'No answer. Left a privacy-safe voicemail asking the patient to call back.');
    } else {
      store.addMessage(call, 'patient', 'Hello?');
      store.addMessage(call, 'agent', await agentFor(call).start(call, patient));
    }
  } catch (err) {
    store.endCall(call, 'other', `Call failed: ${err.message}`);
    throw err;
  }
  res.status(201).json({ call: store.publicCall(call), patient: store.publicPatient(patient) });
}));

app.post('/api/calls/:id/messages', route(async (req, res) => {
  const call = store.getCall(req.params.id);
  if (!call) throw httpError(404, 'Call not found');
  if (call.ended) throw httpError(409, 'Call already ended');
  const text = String((req.body && req.body.text) || '').trim().slice(0, 500);
  if (!text) throw httpError(400, 'Message text is required');

  store.addMessage(call, 'patient', text);
  const reply = await agentFor(call).reply(call, text);
  store.addMessage(call, 'agent', reply);
  res.json({ call: store.publicCall(call) });
}));

app.post('/api/calls/:id/hangup', (req, res) => {
  const call = store.getCall(req.params.id);
  if (!call) return res.status(404).json({ error: 'Call not found' });
  if (!call.ended) {
    store.addMessage(call, 'system', 'Call ended before it was resolved.');
    store.endCall(call, 'hung_up', 'The call ended before the patient made a decision. Try again later.');
  }
  res.json({ call: store.publicCall(call) });
});

app.post('/api/tts', route(async (req, res) => {
  const text = String((req.body && req.body.text) || '').slice(0, 1000);
  if (!text) throw httpError(400, 'Text is required');
  const audio = await tts.synthesize(text);
  if (!audio) return res.status(204).end();
  res.set('Content-Type', 'audio/mpeg').send(audio);
}));

app.post('/api/reset', (req, res) => {
  store.seed();
  res.json({ ok: true });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`PCP Helper running at http://localhost:${port}`);
  console.log(`  Agent: ${useOpenAI() ? `OpenAI (${process.env.OPENAI_MODEL || 'gpt-4o-mini'})` : 'Demo (scripted)'}`);
  console.log(`  Voice: ${tts.enabled() ? 'ElevenLabs' : 'Browser speech synthesis'}`);
});
