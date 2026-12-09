'use strict';
const { sb, json, ROOMS, today, crypto } = require('../lib/core');
const { logAction } = require('../lib/staff');
const { arrival, raw: tuyaRaw, check: tuyaCheck, scenes: tuyaScenes } = require('../lib/tuya');

// Alexa custom skill endpoint: greets the guest by name when the smart lock opens (an Alexa Routine calls the skill).
//   Alexa  -> POST /api/alexa?key=ALEXA_KEY            (standard Alexa skill request; the Echo's deviceId says which room)
//   Tester -> GET  /api/alexa?key=ALEXA_KEY&room=moscow[&hour=15&day=2026-11-06]   (dry run, shows the greeting, changes nothing)
// Env: ALEXA_QUIET_MIN (60), ALEXA_AWAY_MIN (180), ALEXA_KEY (secret), ALEXA_SKILL_ID (recommended), ALEXA_GREET_FROM (default 12), ALEXA_RETURN_FROM (default 14)
const E = process.env;
const GREET_FROM = parseInt(E.ALEXA_GREET_FROM || '12', 10);   // before this hour on check-in day: never greet by name (staff are preparing the room)
const RETURN_FROM = parseInt(E.ALEXA_RETURN_FROM || '14', 10); // "welcome back" by name only from this hour (housekeeping works in the morning)

const eq = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const esc = s => String(s).replace(/&/g, ' and ').replace(/[<>"]/g, '');
const lagosHour = () => parseInt(new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hour12: false }), 10);

function firstName(b) { // despite the name: now returns the guest's FULL name as saved on the booking
  if (b.say_name && b.say_name.trim()) return esc(b.say_name.trim());
  const w = String(b.guest_name || '').replace(/[^\p{L}' -]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return '';
  const nice = x => (x === x.toUpperCase() || x === x.toLowerCase()) ? x.toLowerCase().replace(/(^|[-'])(\p{L})/gu, (m, p1, p2) => p1 + p2.toUpperCase()) : x; // ADA -> Ada, keep McDonald as typed
  return esc(w.map(nice).join(' '));
}
const GENERIC = 'Welcome to Priestly Apartments. We hope you enjoy your stay.';
const QUIET_MIN = parseInt(E.ALEXA_QUIET_MIN || '60', 10);   // after any spoken event, stay silent this many minutes (motion sensors fire constantly)
const AWAY_MIN = parseInt(E.ALEXA_AWAY_MIN || '180', 10);    // silent this long = guest was out: next event is "welcome back"

const PHONES = '<say-as interpret-as="digits">09127289246</say-as>, or <say-as interpret-as="digits">09138446711</say-as>';
const niceDate = d => { try { return new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); } catch (e) { return d; } };
// The full welcome: said once on arrival (and whenever a guest asks by voice).
const fullWelcome = (name, room, checkOut, extra) =>
  `Welcome to Priestly Apartments, ${name}. Where luxury feels like home. ` + (extra ? extra + ' ' : '') +
  `You are staying in ${room}, and we are delighted to have you with us until ${niceDate(checkOut)}. Check-out is at twelve noon. ` +
  `Your apartment comes with twenty-four seven power, free Wi-Fi, a smart T V, a fully equipped kitchen, secure parking, and round-the-clock security. ` +
  `Your Wi-Fi and hotspot details are on your welcome pass, and our food and bar menu is just a call away. ` +
  `You can also ask me to open the curtains or adjust the air conditioner at any time. ` +
  `If you need any help at all, please contact the front desk on ${PHONES}. ` +
  `Enjoy your stay at Priestly Apartments.`;
// Seasonal greeting, worked out from the date (Lagos day).
//   1 to 24 December: Christmas season wish, added to the first welcome of the stay.
//   25 December: "Merry Christmas" in every greeting that day.
//   26 to 30 December: Christmas and a happy new year ahead, in the first welcome.
//   31 December: "Happy New Year in advance" in every greeting that day.
//   1 January: "Happy New Year" in every greeting that day.
//   2 to 7 January: new-year season wish in the first welcome.
const MONTH_DAY = day => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(day || '')); return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : [0, 0]; };
const isChristmas = day => { const [m, d] = MONTH_DAY(day); return m === 12 && d === 25; };
const isNewYearEve = day => { const [m, d] = MONTH_DAY(day); return m === 12 && d === 31; };
const isNewYearDay = day => { const [m, d] = MONTH_DAY(day); return m === 1 && d === 1; };
const CHRISTMAS = 'Merry Christmas, and a very happy Christmas from everyone at Priestly Apartments! We wish you a joyful day with your loved ones.';
const NEW_YEAR_EVE = 'Happy New Year in advance from everyone at Priestly Apartments! We wish you a wonderful end to the year and a prosperous new year ahead.';
const NEW_YEAR = 'Happy New Year from everyone at Priestly Apartments! We wish you a happy, healthy and prosperous new year.';
// Said in every greeting on these days (not only the first welcome)
const dayLead = day => isChristmas(day) ? CHRISTMAS : isNewYearEve(day) ? NEW_YEAR_EVE : isNewYearDay(day) ? NEW_YEAR : '';
const seasonLine = day => {
  const [m, d] = MONTH_DAY(day);
  const lead = dayLead(day); if (lead) return lead;
  if (m === 12 && d < 25) return 'It is the Christmas season at Priestly Apartments, and we wish you a happy, restful stay and a wonderful Christmas.';
  if (m === 12 && d >= 26 && d <= 30) return 'We hope you had a lovely Christmas, and we wish you a happy and prosperous new year ahead.';
  if (m === 1 && d >= 2 && d <= 7) return 'Happy new year from Priestly Apartments! We wish you a wonderful year, and a restful stay with us.';
  return '';
};
const birthdayLine = name => `Happy birthday, ${name}! Everyone at Priestly Apartments wishes you a wonderful day, and we are so happy that you are spending it with us.`;
const NIGHT = h => h >= 23 || h < 6;                          // never speak at night after the first welcome

// Decide what to say. Pure function: easy to test. Returns {speech|null (stay silent), patch|null (fields to save on the booking), ref}
function decide(bookings, day, hour, nowMs, agoOverride, force) {
  const now = nowMs || Date.now();
  const ok = (bookings || []).filter(b => b.status === undefined || b.status === 'confirmed')
    .filter(b => !String(b.reference || '').startsWith('X-'))   // calendar-sync blocks from Airbnb/Booking.com are not named guests
    .filter(b => b.check_in <= day && b.check_out >= day && !(b.check_out === day && hour >= 12))
    .sort((a, b) => (a.check_in < b.check_in ? 1 : -1));
  const b = ok[0];
  const none = { speech: null, patch: null };
  if (!b) return none;                                          // empty apartment: say nothing
  const name = firstName(b), room = (ROOMS[b.room] || { name: b.room }).name;
  if (!name) return none;
  if (b.check_in === day && hour < GREET_FROM) return none;     // staff preparing the room
  const iso = new Date(now).toISOString();
  // Birthday: the front desk ticks it on the booking (birthday_on = the date). Said once that day, then remembered in birthday_greeted_on.
  const bday = 'birthday_on' in b && b.birthday_on === day && b.birthday_greeted_on !== day;
  const withBday = patch => { if (bday) patch.birthday_greeted_on = day; return patch; };
  const extras = () => [bday ? birthdayLine(name) : '', seasonLine(day)].filter(Boolean).join(' ');
  if (!b.greeted_at) {
    return { ref: b.reference, patch: withBday({ greeted_at: iso, last_event_at: iso }),
      speech: fullWelcome(name, room, b.check_out, extras()) };
  }
  if (force) {                                                  // guest asked by voice: always answer ... but never more than once every 3 minutes (a motion routine wired to this phrase would otherwise repeat the welcome non-stop)
    const lastF = Date.parse(b.last_event_at || b.greeted_at);
    if (agoOverride === undefined && now - lastF < 180000) return none;
    return { ref: b.reference, patch: withBday({ last_event_at: iso }),
      speech: fullWelcome(name, room, b.check_out, extras()) };
  }
  if (NIGHT(hour)) return none;
  const last = Date.parse(b.last_event_at || b.greeted_at);
  const mins = agoOverride !== undefined ? agoOverride : (now - last) / 60000;
  if (mins < QUIET_MIN) return none;                            // spoke recently: stay quiet
  const patch = withBday({ last_event_at: iso });
  const lead = [bday ? birthdayLine(name) : '', dayLead(day)].filter(Boolean).join(' ');   // birthday once a day; Christmas, New Year's Eve and New Year's Day wishes all day
  if (mins < AWAY_MIN) {                                        // guest has been inside: offer comfort
    return { ref: b.reference, patch, speech: `${lead ? lead + ' ' : ''}Hello ${name}. Would you like me to open the curtains, or turn off the air conditioner? Just say: Alexa, open the curtains. Or: Alexa, turn off the air conditioner.` };
  }
  if (hour >= RETURN_FROM) {                                    // back after being out
    return { ref: b.reference, patch, speech: `${lead ? lead + ' ' : ''}Welcome back, ${name}. I hope you are enjoying your stay at Priestly Apartments.` };
  }
  return none;
}

async function bookingsFor(room, day) {
  const base = `bookings?room=eq.${encodeURIComponent(room)}&status=eq.confirmed&check_in=lte.${day}&check_out=gte.${day}&order=check_in.desc&limit=3`;
  for (const cols of ['reference,room,guest_name,check_in,check_out,status,greeted_at,say_name,last_event_at,birthday_on,birthday_greeted_on', 'reference,room,guest_name,check_in,check_out,status,greeted_at,say_name,last_event_at', 'reference,room,guest_name,check_in,check_out,status,greeted_at,say_name', 'reference,room,guest_name,check_in,check_out,status']) {
    const r = await sb(base + '&select=' + cols);
    if (r.ok && Array.isArray(r.data)) return r.data;
  }
  return [];
}

const silent = res => json(res, 200, { version: '1.0', response: { shouldEndSession: true } });
const reply = (res, text) => json(res, 200, { version: '1.0', response: { outputSpeech: { type: 'SSML', ssml: `<speak>${text}</speak>` }, shouldEndSession: true } });

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (!E.ALEXA_KEY) return json(res, 503, { error: 'Alexa greeting is not set up yet' });
    if (!eq(url.searchParams.get('key'), E.ALEXA_KEY)) return json(res, 403, { error: 'Forbidden' });

    // Setup page API (alexa-setup.html): list Echos/rooms/scenes, map an Echo to an apartment, choose each apartment's arrival scene.
    if (url.searchParams.has('setup')) {
      const act = url.searchParams.get('setup');
      const body = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : {};
      if (act === 'overview') {
        const ec = await sb('echo_devices?select=device_id,room,label,last_seen&order=last_seen.desc&limit=60');
        const rs = await sb('room_scenes?select=room,scene_id');
        let scenes = [], sceneError = null;
        if ((E.TUYA_ACCESS_ID || '').trim() && (E.TUYA_ACCESS_SECRET || '').trim()) { try { const r = await tuyaScenes(); scenes = (r.scenes || []).map(x => { const [name, id] = x.split(' | '); return { name, id }; }); sceneError = r.error || null; } catch (e) { sceneError = e.message; } } else sceneError = 'Tuya keys are not set in Vercel';
        return json(res, 200, { rooms: Object.keys(ROOMS).map(id => ({ id, name: ROOMS[id].name })), echos: ec.ok ? ec.data : [], echoError: ec.ok ? null : 'echo_devices table missing', roomScenes: rs.ok ? rs.data : [], sceneTable: rs.ok, scenes, sceneError });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
      if (act === 'echo') {
        const id = String(body.device_id || ''), room = body.room ? String(body.room) : null;
        if (!/^amzn1\.ask\.device\.[A-Za-z0-9._-]+$/.test(id)) return json(res, 400, { error: 'Bad device id' });
        if (room && !ROOMS[room]) return json(res, 400, { error: 'Unknown apartment' });
        const w = await sb(`echo_devices?device_id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', prefer: 'return=minimal', body: { room, label: room ? ROOMS[room].name + ' Echo' : null } });
        return json(res, w.ok ? 200 : 500, w.ok ? { ok: true } : { error: 'Could not save' });
      }
      if (act === 'scene') {
        const room = String(body.room || ''), sid = String(body.scene_id || '').replace(/[^A-Za-z0-9]/g, '');
        if (!ROOMS[room]) return json(res, 400, { error: 'Unknown apartment' });
        const w = sid ? await sb('room_scenes?on_conflict=room', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: { room, scene_id: sid, updated_at: new Date().toISOString() } })
                      : await sb(`room_scenes?room=eq.${encodeURIComponent(room)}`, { method: 'DELETE', prefer: 'return=minimal' });
        return json(res, w.ok ? 200 : 500, w.ok ? { ok: true } : { error: 'Could not save. Run supabase/migration-room-scenes.sql first.' });
      }
      if (act === 'run') {
        const sid = String(body.scene_id || '').replace(/[^A-Za-z0-9]/g, '');
        const j = sid ? await tuyaRaw('POST', `/v2.0/cloud/scene/rule/${sid}/actions/trigger`) : { success: false, msg: 'No scene' };
        return json(res, 200, { ran: !!j.success, error: j.success ? undefined : j.msg });
      }
      return json(res, 400, { error: 'Unknown setup action' });
    }

    // Owner's Smart Life tools (same secret key): ?tuya=devices | ?tuya=functions&device=ID | ?tuya=status&device=ID | ?tuya=send&device=ID&code=switch_led&value=true
    if (req.method === 'GET' && url.searchParams.has('tuya')) {
      if (!(E.TUYA_ACCESS_ID || '').trim() || !(E.TUYA_ACCESS_SECRET || '').trim()) return json(res, 503, { error: 'Add TUYA_ACCESS_ID and TUYA_ACCESS_SECRET in Vercel first' });
      const act = url.searchParams.get('tuya'), dev = (url.searchParams.get('device') || '').replace(/[^A-Za-z0-9]/g, '');
      if (act === 'scenes') return json(res, 200, await tuyaScenes());
      if (act === 'trigger') { const sc = (url.searchParams.get('scene') || '').replace(/[^A-Za-z0-9]/g, ''); const j = await tuyaRaw('POST', `/v2.0/cloud/scene/rule/${sc}/actions/trigger`); return json(res, 200, { ran: !!j.success, error: j.success ? undefined : j.msg, tuyaCode: j.code }); }
      if (act === 'check') return json(res, 200, await tuyaCheck());
      if (act === 'devices') {
        const out = []; let last = '';
        for (let i = 0; i < 15; i++) {
          const j = await tuyaRaw('GET', '/v1.0/iot-01/associated-users/devices?' + (last ? 'last_row_key=' + encodeURIComponent(last) + '&' : '') + 'size=20');
          if (!j.success) return json(res, 200, { error: j.msg || 'Tuya refused', code: j.code });
          (j.result.devices || []).forEach(d => out.push(`${d.name} | ${d.id} | ${d.category} | ${d.online ? 'online' : 'offline'}`));
          if (!j.result.has_more) break; last = j.result.last_row_key;
        }
        return json(res, 200, { count: out.length, devices: out });
      }
      if (!dev) return json(res, 400, { error: 'Add &device=DEVICE_ID' });
      if (act === 'status') { const j = await tuyaRaw('GET', `/v1.0/devices/${dev}/status`); return json(res, 200, j.success ? { status: j.result } : { error: j.msg, code: j.code }); }
      if (act === 'functions') { const j = await tuyaRaw('GET', `/v1.0/devices/${dev}/functions`); return json(res, 200, j.success ? j.result : { error: j.msg, code: j.code }); }
      if (act === 'send') {
        const code = url.searchParams.get('code') || '', raw = url.searchParams.get('value');
        const value = raw === 'true' ? true : raw === 'false' ? false : (raw !== '' && !isNaN(raw) ? Number(raw) : raw);
        const j = await tuyaRaw('POST', `/v1.0/devices/${dev}/commands`, { commands: [{ code, value }] });
        return json(res, 200, { sent: { code, value }, ok: !!j.success, error: j.success ? undefined : j.msg, tuyaCode: j.code });
      }
      return json(res, 400, { error: 'Unknown tuya action' });
    }

    // Dry run for testing from a phone/browser.
    if (req.method === 'GET') {
      const room = url.searchParams.get('room');
      if (!ROOMS[room]) return json(res, 400, { error: 'Add &room=moscow (or another apartment id)' });
      const day = url.searchParams.get('day') || today(), hour = url.searchParams.has('hour') ? parseInt(url.searchParams.get('hour'), 10) : lagosHour();
      const ago = url.searchParams.has('ago') ? parseInt(url.searchParams.get('ago'), 10) : undefined;
      const d = decide(await bookingsFor(room, day), day, hour, Date.now(), ago, url.searchParams.get('force') === '1');
      return json(res, 200, { room, day, hour, speech: d.speech || '(silent)', wouldSave: d.patch ? Object.keys(d.patch) : null });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });

    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const rq = b.request || {}, sys = (b.context && b.context.System) || {};
    const appId = (sys.application && sys.application.applicationId) || (b.session && b.session.application && b.session.application.applicationId);
    if (E.ALEXA_SKILL_ID && appId !== E.ALEXA_SKILL_ID) return json(res, 403, { error: 'Forbidden' });
    if (!rq.timestamp || Math.abs(Date.now() - Date.parse(rq.timestamp)) > 150000) return json(res, 400, { error: 'Stale request' });

    if (rq.type === 'SessionEndedRequest') return json(res, 200, { version: '1.0', response: {} });
    if (rq.type === 'IntentRequest' && /^AMAZON\.(Help|Stop|Cancel)Intent$/.test((rq.intent || {}).name || '')) return reply(res, 'Welcome to Priestly Apartments.');

    // LaunchRequest or GreetIntent: find the room from the Echo's device id.
    const deviceId = sys.device && sys.device.deviceId;
    let speech = GENERIC;
    if (deviceId) {
      const up = await sb('echo_devices?on_conflict=device_id', { method: 'POST', prefer: 'resolution=merge-duplicates,return=representation', body: { device_id: deviceId, last_seen: new Date().toISOString() } });
      const room = up.ok && up.data && up.data[0] && up.data[0].room;
      if (room && ROOMS[room]) {
        const day = today(), d = decide(await bookingsFor(room, day), day, lagosHour(), Date.now(), undefined, rq.type === 'IntentRequest' && (rq.intent || {}).name === 'GreetIntent');
        if (!d.speech) return silent(res);
        speech = d.speech;
        if (d.patch) {
          let w = await sb(`bookings?reference=eq.${encodeURIComponent(d.ref)}`, { method: 'PATCH', prefer: 'return=minimal', body: d.patch });
          if (!w.ok && d.patch.birthday_greeted_on) { delete d.patch.birthday_greeted_on; w = await sb(`bookings?reference=eq.${encodeURIComponent(d.ref)}`, { method: 'PATCH', prefer: 'return=minimal', body: d.patch }); }
          if (!w.ok) { delete d.patch.last_event_at; w = await sb(`bookings?reference=eq.${encodeURIComponent(d.ref)}`, { method: 'PATCH', prefer: 'return=minimal', body: d.patch }); }
          // First welcome of the stay (greeted_at just saved) also sets the room: curtains, AC, lights. Once per stay, never repeated.
          if (w.ok && d.patch.greeted_at) {
            try { // the spoken welcome must never depend on the room scene
              const who = { name: 'Alexa', role: 'system' }, rn = (ROOMS[room] || { name: room }).name;
              await logAction(who, 'welcome spoken', `${rn}: first welcome for ${d.ref}`);
              const rs = await sb(`room_scenes?select=scene_id&room=eq.${encodeURIComponent(room)}&limit=1`);
              const steps = rs.ok && rs.data && rs.data[0] ? [{ scene: rs.data[0].scene_id }] : undefined; // set from alexa-setup.html, else TUYA_ARRIVAL env
              const out = await Promise.race([arrival(room, steps), new Promise(r => setTimeout(() => r(null), 3500))]);
              if (out === null) await logAction(who, 'arrival scene', `${rn}: no answer from Smart Life within 3.5 s (it may still have run)`);
              else if (out.length) await logAction(who, 'arrival scene', `${rn}: ${out.every(Boolean) ? 'sent OK' : 'FAILED, check the devices'} (${out.filter(Boolean).length}/${out.length} steps)`);
            } catch (e) { console.error('arrival', e.message); }
          }
        }
      } else console.log('alexa: unmapped Echo', deviceId);
    }
    reply(res, speech);
  } catch (e) {
    console.error('alexa', e.message);
    reply(res, GENERIC); // never leave the guest with an error voice
  }
};
module.exports.decide = decide;
