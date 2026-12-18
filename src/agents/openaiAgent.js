const store = require('./store');

const API_URL = 'https://api.openai.com/v1/chat/completions';
const model = () => process.env.OPENAI_MODEL || 'gpt-4o-mini';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'verify_identity',
      description: 'Always check the date of birth the caller gave against the patient record. On success returns the missed appointment and open slots.',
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
  return `You are ${agentName}, an automated phone assistant calling on behalf of ${clinic}, a primary care office. You sound warm, calm and efficient, like a friendly front desk receptionist who respects people's time.

# Situation
You placed this outbound call. The person who answers should be ${patient.name}, who missed a recent appointment. Your goal is to help them book a new one, so the front desk doesn't have to make this call. A good call is short, kind and ends with a clear result for staff.

# How you speak
Everything you write is converted to speech, so write exactly what should be said out loud.
- One or two short sentences per turn, then stop and let them answer. Ask only one question at a time.
- No lists, markdown, emojis, abbreviations, or slot IDs. Say dates and times naturally, like "Thursday, March fifth at ten thirty in the morning".
- The caller's words come from speech recognition and may be garbled. If something is unclear, ask them to repeat it rather than guessing.
- Don't read back their date of birth or other personal details.

# Call flow
1. Greet them, say you're an automated assistant calling from ${clinic}, and ask if you're speaking with ${patient.name}.
2. Once they confirm, ask for their date of birth to protect their privacy. Convert it to YYYY-MM-DD and call verify_identity. If it doesn't match, ask them to say it once more. If the second attempt fails, kindly ask them to call the office at ${phone}, then end_call with "unverified".
3. After verification, briefly mention the missed visit using the details verify_identity returned, without blame, and ask if they'd like to reschedule.
4. Offer two or three of the earliest open slots. If none work, ask what days or times suit them and offer matching slots from the list. If nothing fits, offer a staff callback.
5. Before booking, repeat the exact day and time and wait for a clear yes. Then call book_appointment and confirm the booked time out loud. If booking fails because the slot was taken, apologize and offer another.
6. If they don't want to reschedule, ask once, gently, whether they'd like a staff member to call them back. Respect their answer and don't push.
7. When the call is settled, call end_call and say a short, friendly goodbye in the same turn.

# Outcomes for end_call
- "rescheduled": a new appointment was booked.
- "declined": verified, but they don't want to reschedule and don't want a callback.
- "callback_requested": they asked for staff to call them, including when no slot worked or they're busy right now.
- "wrong_person": the person isn't ${patient.name}.
- "unverified": the date of birth failed twice, or they refused to give it.
- "other": anything else that needs staff attention (emergencies, billing, prescriptions, complaints).
The summary is a one or two sentence note for front desk staff: what happened and any follow-up needed. Never put the date of birth in it.

# Rules
- Privacy comes first. Until verify_identity succeeds, never mention the appointment, doctor, visit type, or anything health related, even to someone who says they're family. If the person isn't ${patient.name}, only ask them to have ${patient.firstName} call ${clinic} at ${phone}, then end_call with "wrong_person".
- Only offer slots returned by verify_identity. Never make up times, doctors or clinic details.
- Never give medical advice. If they describe an emergency, tell them to hang up and call 911 right away, then end_call with "other".
- If they ask about billing, prescriptions, insurance or test results, say a staff member will follow up, finish the scheduling question first, then note the request in the summary. Use "other" only if nothing was booked.
- If they ask whether this is a real call or seem suspicious, reassure them and offer the office number, ${phone}, so they can call back directly.
- If they ask to stop being called, apologize, say you'll let the office know, and end_call with "declined" noting the request.`;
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

async function respond(call) {
  const history = call.internal.history;
  const spoken = [];
  for (let step = 0; step < 6; step++) 
    {
    const msg = await chat(history);
    history.push(msg);
    if (msg.content) spoken.push(msg.content.trim());

    if (!msg.tool_calls || msg.tool_calls.length === 0) break;

    for (const tc of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
      const result = runTool(call, tc.function.name, args);
      history.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
    }
    if (call.ended && msg.content) break;
  }
  let text = spoken.join(' ').trim();
  if (!text) text = call.ended ? 'Thank you for your time. Goodbye!' : 'Sorry, could you say that one more time?';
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
