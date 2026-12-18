// In-memory data store with fictional seed data.
// Everything resets when the server restarts (or via POST /api/reset).
const crypto = require('crypto');

const CLINIC = {
  name: process.env.CLINIC_NAME || 'Riverside Family Medicine',
  phone: process.env.CLINIC_PHONE || '(555) 014-2290',
  agentName: process.env.AGENT_NAME || 'Ava',
  minutesPerCall: Number(process.env.MINUTES_PER_CALL) || 4,
};

const DOCTORS = ['Dr. Priya Patel', 'Dr. Marcus Chen', 'Dr. Elena Rodriguez'];

// All patients are fictional.
const PATIENT_SEED = [
  { name: 'Maria Gonzalez', dob: '1985-03-14', phone: '(555) 010-4821', doctor: 0, visit: 'Annual physical', time: [9, 30] },
  { name: 'James Whitaker', dob: '1962-11-02', phone: '(555) 010-7734', doctor: 1, visit: 'Blood pressure follow-up', time: [10, 15] },
  { name: 'Aisha Rahman', dob: '1994-07-23', phone: '(555) 010-3368', doctor: 2, visit: 'Sick visit', time: [11, 0] },
  { name: 'Daniel Kim', dob: '1978-01-09', phone: '(555) 010-9152', doctor: 0, visit: 'Lab results review', time: [13, 45] },
  { name: 'Linda Okafor', dob: '1957-09-30', phone: '(555) 010-2207', doctor: 1, visit: 'Diabetes check-up', time: [14, 30] },
  { name: 'Tom Becker', dob: '2001-05-18', phone: '(555) 010-6649', doctor: 2, visit: 'New patient visit', time: [15, 15] },
];

const SLOT_TIMES = [[9, 0], [10, 30], [13, 0], [15, 30]];

const OUTCOMES = {
  rescheduled: 'Rescheduled',
  declined: 'Declined',
  callback_requested: 'Callback requested',
  wrong_person: 'Reached someone else',
  unverified: 'Could not verify',
  voicemail: 'Left voicemail',
  hung_up: 'Call ended early',
  other: 'Needs staff follow-up',
};

const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
function shiftBusinessDays(from, step) {
  const d = new Date(from);
  do { d.setDate(d.getDate() + step); } while (isWeekend(d));
  return d;
}
const at = (date, [h, m]) => { const d = new Date(date); d.setHours(h, m, 0, 0); return d; };

function formatSlot(iso) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

let state;

function seed() {
  const today = new Date();
  const missedDay = shiftBusinessDays(today, -1);

  const patients = PATIENT_SEED.map((p, i) => ({
    id: `p${i + 1}`,
    name: p.name,
    firstName: p.name.split(' ')[0],
    dob: p.dob,
    phone: p.phone,
    doctor: DOCTORS[p.doctor],
    visitType: p.visit,
    missedAt: at(missedDay, p.time).toISOString(),
    status: 'pending',
    newAppointment: null,
  }));

  const slots = [];
  let day = today;
  let n = 100;
  for (let dayIdx = 0; dayIdx < 4; dayIdx++) {
    day = shiftBusinessDays(day, 1);
    for (const doctor of DOCTORS) {
      for (const t of SLOT_TIMES) {
        slots.push({ id: `S${++n}`, doctor, at: at(day, t).toISOString(), bookedBy: null });
      }
    }
  }

  state = { patients, slots, calls: [] };
}

const getPatient = (id) => state.patients.find((p) => p.id === id);
const getCall = (id) => state.calls.find((c) => c.id === id);

function openSlotsFor(patient) {
  return state.slots
    .filter((s) => s.doctor === patient.doctor && !s.bookedBy)
    .sort((a, b) => a.at.localeCompare(b.at));
}

function createCall(patient, mode) {
  const call = {
    id: crypto.randomUUID(),
    patientId: patient.id,
    patientName: patient.name,
    mode,
    startedAt: new Date().toISOString(),
    endedAt: null,
    ended: false,
    verified: false,
    verifyAttempts: 0,
    outcome: null,
    summary: null,
    bookedSlotId: null,
    messages: [],
    internal: {}, // agent-specific private state (LLM history, demo state machine)
  };
  state.calls.unshift(call);
  patient.status = 'in_call';
  return call;
}

function addMessage(call, role, text) {
  const msg = { role, text, at: new Date().toISOString() };
  call.messages.push(msg);
  return msg;
}

// ---- Actions shared by both agents (this is what the "tools" do) ----

function verifyIdentity(call, dob) {
  const patient = getPatient(call.patientId);
  if (call.verified) return { verified: true };
  call.verifyAttempts += 1;
  if (dob === patient.dob) {
    call.verified = true;
    return {
      verified: true,
      appointment: {
        doctor: patient.doctor,
        visitType: patient.visitType,
        missedAt: formatSlot(patient.missedAt),
      },
      openSlots: openSlotsFor(patient).slice(0, 8).map((s) => ({ slot_id: s.id, when: formatSlot(s.at) })),
    };
  }
  return { verified: false, attemptsLeft: Math.max(0, 2 - call.verifyAttempts) };
}

function bookAppointment(call, slotId) {
  const patient = getPatient(call.patientId);
  if (!call.verified) return { ok: false, error: 'Identity not verified yet.' };
  const slot = state.slots.find((s) => s.id === slotId);
  if (!slot || slot.doctor !== patient.doctor) return { ok: false, error: 'Unknown slot id.' };
  if (slot.bookedBy && slot.bookedBy !== patient.id) return { ok: false, error: 'That slot was just taken.' };
  // Release a previously booked slot if the patient changes their mind.
  if (call.bookedSlotId && call.bookedSlotId !== slotId) {
    const prev = state.slots.find((s) => s.id === call.bookedSlotId);
    if (prev) prev.bookedBy = null;
  }
  slot.bookedBy = patient.id;
  call.bookedSlotId = slot.id;
  patient.newAppointment = { slotId: slot.id, at: slot.at, doctor: slot.doctor };
  return { ok: true, confirmed: formatSlot(slot.at), doctor: slot.doctor };
}

function endCall(call, outcome, summary) {
  if (call.ended) return { ok: true };
  const patient = getPatient(call.patientId);
  call.ended = true;
  call.endedAt = new Date().toISOString();
  call.outcome = OUTCOMES[outcome] ? outcome : 'other';
  if (call.bookedSlotId && call.outcome !== 'rescheduled') call.outcome = 'rescheduled';
  call.summary = summary || OUTCOMES[call.outcome];
  patient.status = call.outcome;
  return { ok: true };
}

function stats() {
  const done = state.calls.filter((c) => c.ended);
  return {
    missed: state.patients.length,
    calls: done.length,
    rescheduled: state.patients.filter((p) => p.status === 'rescheduled').length,
    minutesSaved: done.length * CLINIC.minutesPerCall,
  };
}

function publicPatient(p) {
  return {
    ...p,
    missedLabel: formatSlot(p.missedAt),
    newAppointmentLabel: p.newAppointment ? formatSlot(p.newAppointment.at) : null,
  };
}

function publicCall(c) {
  const { internal, ...rest } = c;
  const slot = c.bookedSlotId && state.slots.find((s) => s.id === c.bookedSlotId);
  return {
    ...rest,
    outcomeLabel: c.outcome ? OUTCOMES[c.outcome] : null,
    bookedLabel: slot ? formatSlot(slot.at) : null,
  };
}

seed();

module.exports = {
  CLINIC, OUTCOMES,
  seed, stats, formatSlot,
  listPatients: () => state.patients.map(publicPatient),
  listCalls: () => state.calls.map(publicCall),
  getPatient, getCall, openSlotsFor, createCall, addMessage, publicCall, publicPatient,
  verifyIdentity, bookAppointment, endCall,
};
