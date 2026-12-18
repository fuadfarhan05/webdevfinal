// Scripted agent used when no OpenAI key is configured.
// It follows the same call flow and uses the same store actions as the AI agent,
// so the dashboard, outcomes and bookings behave identically.
const store = require('../store');

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const YES = /\b(yes|yeah|yep|yup|ya|sure|correct|speaking|that'?s me|this is (he|she|him|her|me)|it'?s me|ok(ay)?|please|sounds good|right|absolutely|definitely|go ahead|perfect|works)\b/i;
const NO = /\b(no|nope|nah|not|wrong|don'?t|can'?t|cannot|won'?t)\b/i;
const CALLBACK = /\b(call (me )?back|call me later|callback|later|busy|another time|talk to (a )?(person|human|someone|staff))\b/i;

function intent(text) {
  const y = text.match(YES);
  const n = text.match(NO);
  if (y && !n) return 'yes';
  if (n && !y) return 'no';
  if (y && n) return y.index < n.index ? 'yes' : 'no';
  return 'unknown';
}

function dobMatches(text, dob) {
  const [y, m, d] = dob.split('-').map(Number);
  const t = text.toLowerCase();
  if (!t.includes(String(y))) return false;
  const month = MONTHS[m - 1];
  if (t.includes(month) || new RegExp(`\\b${month.slice(0, 3)}\\b`).test(t)) {
    return new RegExp(`\\b0?${d}(st|nd|rd|th)?\\b`).test(t);
  }
  const nums = (t.match(/\d+/g) || []).map(Number);
  return nums[0] === m && nums[1] === d;
}

const spokenTime = (iso) => {
  const d = new Date(iso);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'long' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${weekday} at ${time}`;
};

function listSlots(slots) {
  const parts = slots.map((s) => spokenTime(s.at));
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

// Figure out which of the offered slots the caller picked.
function pickSlot(text, offered, { ordinals = true, minScore = 1 } = {}) {
  const t = text.toLowerCase();
  if (ordinals && /\b(first|1st)\b/.test(t)) return offered[0];
  if (ordinals && /\b(second|2nd|middle)\b/.test(t)) return offered[1];
  if (ordinals && /\b(third|3rd)\b/.test(t)) return offered[2];
  if (ordinals && /\b(last|latest)\b/.test(t)) return offered[offered.length - 1];

  const times = [...t.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?!\s*(st|nd|rd|th))\b/g)];
  let best = null;
  let bestScore = 0;
  const namesADay = WEEKDAYS.some((w) => t.includes(w));
  for (const s of offered) {
    const d = new Date(s.at);
    let score = 0;
    if (t.includes(WEEKDAYS[d.getDay()])) score += 2;
    else if (namesADay) continue; // they asked for a different day
    for (const [, hh, mm, ampm] of times) {
      let h = Number(hh);
      if (ampm && ampm.startsWith('p') && h < 12) h += 12;
      if (ampm && ampm.startsWith('a') && h === 12) h = 0;
      const hourOk = ampm ? h === d.getHours() : h % 12 === d.getHours() % 12;
      const minOk = mm === undefined || Number(mm) === d.getMinutes();
      if (hourOk && minOk) score += 3;
    }
    if (score > bestScore) { best = s; bestScore = score; }
  }
  if (best && bestScore >= minScore) return best;
  if (!ordinals) return null;
  if (/\bone\b/.test(t)) return offered[0];
  if (/\btwo\b/.test(t)) return offered[1];
  if (/\bthree\b/.test(t)) return offered[2];
  return null;
}

function finish(call, outcome, summary, text) {
  store.endCall(call, outcome, summary);
  return text;
}

async function start(call, patient) {
  const { agentName, name } = store.CLINIC;
  call.internal.demo = { step: 'confirm_person', page: 0, offered: [], chosen: null };
  return `Hi, this is ${agentName}, an automated assistant calling from ${name}. Am I speaking with ${patient.name}?`;
}

async function reply(call, text) {
  const s = call.internal.demo;
  const patient = store.getPatient(call.patientId);
  const { name: clinic, phone } = store.CLINIC;
  const yn = intent(text);

  switch (s.step) {
    case 'confirm_person': {
      if (yn === 'yes') {
        s.step = 'verify_dob';
        return `Thanks, ${patient.firstName}. To protect your privacy, could you please confirm your date of birth?`;
      }
      if (yn === 'no') {
        return finish(call, 'wrong_person', `Reached someone other than ${patient.name}. Asked them to have ${patient.firstName} call the office.`,
          `No problem. Could you please ask ${patient.firstName} to give ${clinic} a call at ${phone}? Thank you, and have a great day.`);
      }
      return `Sorry, I didn't catch that. Am I speaking with ${patient.name}?`;
    }

    case 'verify_dob': {
      const dob = dobMatches(text, patient.dob) ? patient.dob : 'mismatch';
      const result = store.verifyIdentity(call, dob);
      if (result.verified) {
        s.step = 'offer';
        const a = result.appointment;
        return `Thank you. I'm calling because we missed you for your ${a.visitType.toLowerCase()} with ${a.doctor} on ${a.missedAt}. Would you like to reschedule?`;
      }
      if (result.attemptsLeft > 0) return `I'm sorry, that doesn't match our records. Could you say your date of birth once more, including the year?`;
      return finish(call, 'unverified', 'Caller could not verify date of birth after two attempts.',
        `I'm sorry, I wasn't able to verify your identity. Please call our office at ${phone} and our staff will be happy to help. Goodbye.`);
    }

    case 'offer': {
      if (CALLBACK.test(text)) {
        return finish(call, 'callback_requested', `${patient.firstName} asked for a staff member to call back.`,
          `Of course. I'll have someone from our front desk call you back. Thanks, ${patient.firstName}, and take care.`);
      }
      if (yn === 'no') {
        s.step = 'reason';
        return `No problem at all. Is there anything that kept you from coming in, or would you like a staff member to call you back later?`;
      }
      if (yn === 'yes') return offerPage(s, patient);
      return `Would you like me to find you a new appointment time?`;
    }

    case 'pick': {
      if (CALLBACK.test(text)) {
        return finish(call, 'callback_requested', `${patient.firstName} wants to reschedule but asked for a callback to choose a time.`,
          `Sure, I'll have our front desk call you to find a time. Thanks, ${patient.firstName}!`);
      }
      // A slot that was offered, or any open slot they named by day and time.
      const open = store.openSlotsFor(patient);
      const slot = pickSlot(text, s.offered) || pickSlot(text, open, { ordinals: false, minScore: 5 });
      if (slot) {
        s.chosen = slot;
        s.step = 'confirm_slot';
        return `Great. That's ${store.formatSlot(slot.at)} with ${patient.doctor}. Should I book it?`;
      }
      // They named a day but no exact time: offer what's open that day.
      const day = WEEKDAYS.find((d) => text.toLowerCase().includes(d));
      const sameDay = day && open.filter((o) => WEEKDAYS[new Date(o.at).getDay()] === day).slice(0, 3);
      if (sameDay && sameDay.length) {
        s.offered = sameDay;
        return `On ${day[0].toUpperCase() + day.slice(1)} I have ${listSlots(sameDay)}. Which works best?`;
      }
      if (/\b(none|neither|other|different|else|more|later|next week)\b/i.test(text) || yn === 'no') {
        s.page += 1;
        return offerPage(s, patient);
      }
      return `Sorry, which one works for you? I have ${listSlots(s.offered)}.`;
    }

    case 'confirm_slot': {
      if (yn === 'yes') {
        const res = store.bookAppointment(call, s.chosen.id);
        if (!res.ok) { s.step = 'pick'; return `Sorry, that time was just taken. ${offerPage(s, patient)}`; }
        return finish(call, 'rescheduled', `Rescheduled to ${res.confirmed} with ${res.doctor}.`,
          `You're all set for ${res.confirmed} with ${res.doctor}. We'll send you a reminder the day before. Have a great day, ${patient.firstName}!`);
      }
      if (yn === 'no') { s.step = 'pick'; return `No problem. Which other time works? I have ${listSlots(s.offered)}.`; }
      return `Should I go ahead and book ${store.formatSlot(s.chosen.at)}?`;
    }

    case 'reason': {
      if (CALLBACK.test(text) || yn === 'yes') {
        return finish(call, 'callback_requested', `Did not reschedule on the call; asked for a staff callback. Said: "${text}"`,
          `Of course, I'll have someone from our office reach out. Take care, ${patient.firstName}.`);
      }
      return finish(call, 'declined', `Declined to reschedule. Said: "${text}"`,
        `Understood, I've made a note for our staff. If you change your mind, you can reach us anytime at ${phone}. Take care!`);
    }

    default:
      return 'Thank you, goodbye!';
  }
}

// Order open slots so each group of three spreads across different days and times.
function spreadSlots(slots) {
  const byDay = new Map();
  for (const sl of slots) {
    const key = new Date(sl.at).toDateString();
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(sl);
  }
  const days = [...byDay.values()].map((list, i) => list.slice(i % list.length).concat(list.slice(0, i % list.length)));
  const out = [];
  for (let r = 0; out.length < slots.length; r++) {
    for (const list of days) if (list[r]) out.push(list[r]);
  }
  return out;
}

function offerPage(s, patient) {
  const open = spreadSlots(store.openSlotsFor(patient));
  const page = open.slice(s.page * 3, s.page * 3 + 3);
  if (page.length === 0) {
    s.step = 'reason';
    return `I'm sorry, I don't have any other openings this week. Would you like a staff member to call you to find a time?`;
  }
  s.offered = page;
  s.step = 'pick';
  return `${s.page === 0 ? 'I can' : 'Sure, I can also'} offer ${listSlots(page)}. Which works best for you?`;
}

module.exports = { start, reply, dobMatches, pickSlot, intent };
