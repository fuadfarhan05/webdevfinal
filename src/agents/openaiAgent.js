// AI agent powered by the OpenAI Chat Completions API with tool calling.
// The model never sees the patient's date of birth or appointment details up front:
// it has to call verify_identity first, and the server checks the answer.
const store = require('../store');

const API_URL = 'https://api.openai.com/v1/chat/completions';
const model = () => process.env.OPENAI_MODEL || 'gpt-4o-mini';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'verify_identity',
      description: 'Check the date of birth the caller gave against the patient record. On success returns the missed appointment and open slots.',
      parameters: {
        type: 'object',
        properties: { date_of_birth: { type: 'string', description: 'Date of birth the caller said, as YYYY-MM-DD.' } },
        required: ['date_of_birth'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'book_appointment',
      description: 'Book one of the open slots for the patient. Only call after the patient has clearly confirmed that exact slot.',
      parameters: {
        type: 'object',
        properties: { slot_id: { type: 'string' } },
        required: ['slot_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'end_call',
      description: 'Record the outcome of the call. Call this once the conversation is resolved.',
      parameters: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: Object.keys(store.OUTCOMES).filter((k) => k !== 'voicemail' && k !== 'hung_up') },
          summary: { type: 'string', description: 'One or two sentence note for the front desk staff.' },
        },
        required: ['outcome', 'summary'],
      },
    },
  },
];

function systemPrompt(patient) {
  const { name: clinic, phone, agentName } = store.CLINIC;
  return `You are ${agentName}, a warm, professional automated phone assistant for ${clinic}, a primary care office.
You are on a live phone call. The person who answered should be ${patient.name}. They missed an appointment, and your job is to help them reschedule so the front desk staff doesn't have to make this call.

Call flow:
1. Introduce yourself as an automated assistant from ${clinic} and ask if you are speaking with ${patient.name}.
2. If yes, ask them to confirm their date of birth for privacy, then call verify_identity (convert what they say to YYYY-MM-DD). Allow one retry; if it still fails, politely ask them to call the office at ${phone} and end the call with outcome "unverified".
3. Once verified, tell them they missed their appointment (use the details verify_identity returns) and ask if they would like to reschedule.
4. Offer two or three of the soonest open slots at a time. Before booking, repeat the exact day and time and get a clear yes, then call book_appointment.
5. If they don't want to reschedule, ask once, gently, if there is a reason or if they'd like a staff member to call them back. Never pressure them.
6. When resolved, call end_call with the right outcome and a short note for staff, and say a brief friendly goodbye in the same turn.

Rules:
- PRIVACY: Before identity is verified, never mention the appointment, the doctor, the visit type, or anything health related. If the person is not ${patient.name}, only ask them to have ${patient.firstName} call ${clinic} at ${phone}, then end_call with outcome "wrong_person".
- This is spoken audio. Keep every reply to one or two short sentences. No lists, markdown, emojis or slot IDs. Say times naturally, like "Thursday at ten thirty in the morning".
- Never invent appointment times. Only offer slots returned by verify_identity.
- Never give medical advice. If they describe an emergency, tell them to hang up and call 911, then end_call with outcome "other".
- If they ask for something you can't do (billing, prescriptions, insurance), say a staff member will follow up, then end_call with outcome "other" once the scheduling question is settled.`;
}

async function chat(messages) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({ model: model(), messages, tools: TOOLS }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI API error ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices[0].message;
}

function runTool(call, name, args) {
  switch (name) {
    case 'verify_identity':
      return store.verifyIdentity(call, String(args.date_of_birth || '').trim());
    case 'book_appointment':
      return store.bookAppointment(call, String(args.slot_id || ''));
    case 'end_call':
      return store.endCall(call, args.outcome, args.summary);
    default:
      return { error: `Unknown tool ${name}` };
  }
}

// Runs the model until it produces something to say to the caller.
async function respond(call) {
  const history = call.internal.history;
  const spoken = [];
  for (let step = 0; step < 6; step++) {
    const msg = await chat(history);
    history.push(msg);
    if (msg.content) spoken.push(msg.content.trim());

    if (!msg.tool_calls || msg.tool_calls.length === 0) break;

    for (const tc of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* keep empty */ }
      const result = runTool(call, tc.function.name, args);
      history.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
    }
    // If the call ended and the model already said goodbye, we're done.
    if (call.ended && msg.content) break;
  }
  let text = spoken.join(' ').trim();
  if (!text) text = call.ended ? 'Thank you for your time. Goodbye!' : 'Sorry, could you say that again?';
  return text;
}

async function start(call, patient) {
  call.internal.history = [
    { role: 'system', content: systemPrompt(patient) },
    { role: 'user', content: 'Hello?' },
  ];
  return respond(call);
}

async function reply(call, text) {
  call.internal.history.push({ role: 'user', content: text });
  return respond(call);
}

module.exports = { start, reply };
