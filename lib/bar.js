// Bar point of sale: menu, open tabs, payments, and stock (store + bar counts, refill requests).
// Called from api/walkin.js for every action that starts with "bar_".
// (Vercel Hobby allows 12 API files, so the bar lives in this library instead of a new /api file.)
const { sb, today, bad, ROOMS, mail, owners, uniq } = require('./core');
const gymcard = require('./gymcard');
const { logAction, can } = require('./staff');

const clean = (s, n) => String(s || '').replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const SETUP = 'The bar tables have not been created yet. Ask the developer to run supabase/migration-bar.sql in Supabase.';
const STOCK_SETUP = 'The stock tables have not been created yet. Ask the developer to run supabase/migration-bar-stock.sql in Supabase.';
const METHODS = ['cash', 'transfer', 'pos'];
const isId = s => /^[0-9a-f-]{36}$/.test(String(s || ''));
const sum = lines => lines.reduce((t, l) => t + l.price * l.qty, 0);
const rid = () => Math.random().toString(36).slice(2, 10);
const int = (v, lo, hi, msg) => { const n = Math.round(Number(v)); if (!(n >= lo && n <= hi)) throw bad(msg); return n; };
const TAB_OLD = 'id,no,label,table_label,status,lines,total,method,tendered,opened_by,opened_at,paid_by,paid_at';
const TAB_NEW = TAB_OLD + ',payments,shift,debt_note,debt_cleared_at,debt_cleared_by,clear_shift';
const V3_SETUP = 'The bar update has not been added to the database yet. Ask the developer to run supabase/migration-bar-v3.sql in Supabase.';
let _tc = { at: 0, v: TAB_OLD };
async function TC() {   // which tab columns exist (the v3 update adds some); re-checked every minute
  if (Date.now() - _tc.at < 60000) return _tc.v;
  const r = await sb('bar_tabs?select=payments,shift,debt_note,debt_cleared_at,debt_cleared_by,clear_shift&limit=1');
  _tc = { at: Date.now(), v: r.ok ? TAB_NEW : TAB_OLD }; return _tc.v;
}
const hasV3 = async () => (await TC()) === TAB_NEW;
const amt = v => { const n = Math.round(Number(v) || 0); if (n < 0 || n > 100000000) throw bad('Please check the amounts'); return n; };
const money = n => 'N' + Number(n || 0).toLocaleString('en-NG');
// cash given + transfer + POS for one bill. Cash may be more than is needed (change); transfer and POS may not.
function payParts(b, total) {
  let cashGiven = 0, transfer = 0, pos = 0;
  if (b.pays && typeof b.pays === 'object') { cashGiven = amt(b.pays.cash); transfer = amt(b.pays.transfer); pos = amt(b.pays.pos); }
  else {
    const m = METHODS.includes(b.method) ? b.method : ''; if (!m) throw bad('Choose how the guest paid');
    if (m === 'cash') cashGiven = Math.round(Number(b.tendered) || total); else if (m === 'transfer') transfer = total; else pos = total;
  }
  const non = transfer + pos;
  if (non > total) throw bad('Transfer and POS add up to more than the bill (' + money(total) + ').');
  const needCash = total - non;
  if (cashGiven < needCash) throw bad('The amounts are short by ' + money(needCash - cashGiven) + '.');
  const payments = [];
  if (needCash > 0) payments.push({ m: 'cash', amt: needCash });
  if (transfer > 0) payments.push({ m: 'transfer', amt: transfer });
  if (pos > 0) payments.push({ m: 'pos', amt: pos });
  return { payments, method: payments.length > 1 ? 'split' : (payments[0] ? payments[0].m : 'cash'), tendered: needCash > 0 ? cashGiven : null };
}
async function shiftOf(b) {   // morning or evening, from the shift the person chose when signing in
  const id = String(b.shiftId || ''); if (!isId(id)) return null;
  try { const r = await sb(`staff_shifts?select=shift_type&id=eq.${id}&limit=1`); return (r.ok && r.data && r.data[0] && r.data[0].shift_type) || null; } catch (e) { return null; }
}
const BASE = 'id,section,category,name,price,active,sold_out,sort';
const secOf = x => x === 'Food' ? 'Food' : x === 'Services' ? 'Services' : 'Bar';   // Drinks, Food, or Services (swimming, snooker, gym)
const FULL = BASE + ',track,store_qty,bar_qty,low_at';
const FULL3 = FULL + ',avail_on';

async function getTab(id) {
  if (!isId(id)) throw bad('Tab not found', 404);
  const r = await sb(`bar_tabs?select=${await TC()}&id=eq.${id}&limit=1`);
  if (!r.ok) throw bad(SETUP, 503);
  const t = r.data && r.data[0];
  if (!t) throw bad('Tab not found', 404);
  return t;
}
const openOnly = t => { if (t.status !== 'open') throw bad('This tab is already ' + (t.status === 'paid' ? 'paid' : t.status === 'debt' ? 'on credit' : 'closed') + '.'); return t; };
async function saveLines(t, lines) {
  const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=representation', body: { lines, total: sum(lines) } });
  if (!r.ok || !r.data || !r.data[0]) throw bad('Could not save the tab. Please try again.');
  return r.data[0];
}
// one menu item; works even before the stock update was run (then nothing is counted)
async function getItem(id) {
  const key = isId(id) ? id : '00000000-0000-0000-0000-000000000000';
  let r = await sb(`bar_items?select=${FULL3}&id=eq.${key}&limit=1`);
  if (!r.ok) r = await sb(`bar_items?select=${FULL}&id=eq.${key}&limit=1`);
  if (!r.ok) r = await sb(`bar_items?select=${BASE}&id=eq.${key}&limit=1`);
  const it = r.ok && r.data && r.data[0];
  if (it && it.section !== 'Bar') it.track = false;   // food is never counted
  return it;
}
// change an item's counts safely: reads the current numbers, lets fn decide the new ones, and only saves if nobody else changed them meanwhile
async function mutate(id, fn) {
  for (let k = 0; k < 4; k++) {
    const r = await sb(`bar_items?select=id,name,track,store_qty,bar_qty&id=eq.${id}&limit=1`);
    if (!r.ok) throw bad(STOCK_SETUP, 503);
    const cur = r.data && r.data[0];
    if (!cur) throw bad('Item not found', 404);
    const body = fn(cur);
    const u = await sb(`bar_items?id=eq.${id}&store_qty=eq.${cur.store_qty}&bar_qty=eq.${cur.bar_qty}`, { method: 'PATCH', prefer: 'return=representation', body });
    if (u.ok && u.data && u.data[0]) return { before: cur, after: u.data[0] };
  }
  throw bad('The stock was changed by someone else at the same moment. Please try again.', 409);
}
async function logMove(it, kind, ds, db, note, user) {
  try { await sb('stock_moves', { method: 'POST', prefer: 'return=minimal', body: { item_id: it.id, item_name: it.name, kind, store_delta: ds, bar_delta: db, note: clean(note, 120) || null, by_name: user.name } }); } catch (e) { /* history is a bonus */ }
}
const needStore = user => { if (!can(user, 'store')) throw bad('Only a supervisor, manager or the admin can do this.', 403); };

// ---------- end of day report (by shift, for one Lagos calendar day) ----------
const SH = ['morning', 'evening', 'other'];
const blankS = () => ({ tabs: 0, sales: 0, cash: 0, transfer: 0, pos: 0, credit: 0, coll: { count: 0, total: 0, cash: 0, transfer: 0, pos: 0 }, items: {}, staff: {} });
function addPays(o, t) { if (Array.isArray(t.payments) && t.payments.length) t.payments.forEach(p => { o[p.m] = (o[p.m] || 0) + p.amt; }); else if (t.method in { cash: 1, transfer: 1, pos: 1 }) o[t.method] = (o[t.method] || 0) + t.total; }
const shKey = v => (v === 'morning' || v === 'evening') ? v : 'other';
async function buildReport(day) {
  const start = `${day}T00:00:00+01:00`, end = new Date(Date.parse(start) + 864e5).toISOString();
  const TCOLS = await TC(), v3 = TCOLS === TAB_NEW;
  const S = { morning: blankS(), evening: blankS(), other: blankS() }, ALL = blankS();
  const sold = await sb(`bar_tabs?select=${TCOLS}&status=in.(paid,debt)&paid_at=gte.${encodeURIComponent(start)}&paid_at=lt.${encodeURIComponent(end)}&order=paid_at&limit=1000`);
  if (!sold.ok) throw bad(SETUP, 503);
  for (const t of sold.data || []) {
    for (const o of [ALL, S[shKey(t.shift)]]) {
      o.tabs++; o.sales += t.total;
      if (t.status === 'debt' || t.debt_cleared_at) o.credit += t.total; else addPays(o, t);
      (t.lines || []).forEach(l => { const k = (l.sec || 'Bar') + '|' + l.name; const e = o.items[k] || (o.items[k] = { name: l.name, sec: l.sec || 'Bar', qty: 0, amt: 0 }); e.qty += l.qty; e.amt += l.qty * l.price; });
      const who = t.paid_by || 'Unknown'; o.staff[who] = (o.staff[who] || 0) + t.total;
    }
  }
  let outstanding = { count: 0, total: 0 };
  if (v3) {
    const cl = await sb(`bar_tabs?select=${TCOLS}&status=eq.paid&debt_cleared_at=gte.${encodeURIComponent(start)}&debt_cleared_at=lt.${encodeURIComponent(end)}&limit=500`);
    for (const t of (cl.ok && cl.data) || []) for (const o of [ALL, S[shKey(t.clear_shift)]]) { o.coll.count++; o.coll.total += t.total; addPays(o.coll, t); }
    const dq = await sb('bar_tabs?select=id,total&status=eq.debt&limit=1000');
    for (const t of (dq.ok && dq.data) || []) { outstanding.count++; outstanding.total += t.total; }
  }
  const fin = o => Object.assign({}, o, { items: Object.values(o.items).sort((a, b) => b.amt - a.amt), staff: Object.entries(o.staff).map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total) });
  const shifts = {}; SH.forEach(k => { const o = fin(S[k]); if (k !== 'other' || o.tabs || o.coll.count) shifts[k] = o; });
  return { day, generated: new Date().toISOString(), all: fin(ALL), shifts, outstanding };
}
const SHN = { morning: 'Morning shift', evening: 'Evening shift', other: 'Shift not recorded', all: 'Whole day' };
function reportHtml(r, scope, by) {
  const e = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const block = (title, o) => {
    const cashHand = o.cash + o.coll.cash;
    let h = `<h3 style="margin:22px 0 6px;font-size:16px">${e(title)}</h3><table style="border-collapse:collapse;width:100%;font-size:14px">`;
    const row = (a, b, bold) => `<tr><td style="padding:5px 8px;border-bottom:1px solid #eee;${bold ? 'font-weight:700' : ''}">${e(a)}</td><td style="padding:5px 8px;border-bottom:1px solid #eee;text-align:right;${bold ? 'font-weight:700' : ''}">${e(b)}</td></tr>`;
    h += row('Total sales (' + o.tabs + ' tab' + (o.tabs === 1 ? '' : 's') + ')', money(o.sales), true) + row('Paid in cash', money(o.cash)) + row('Paid by transfer', money(o.transfer)) + row('Paid by POS', money(o.pos)) + row('Put on credit (debt)', money(o.credit));
    if (o.coll.count) h += row('Old debts paid (' + o.coll.count + '): cash ' + money(o.coll.cash) + ', transfer ' + money(o.coll.transfer) + ', POS ' + money(o.coll.pos), money(o.coll.total));
    h += row('Cash to hand over (sales + debts paid)', money(cashHand), true) + '</table>';
    if (o.staff.length) h += `<p style="margin:8px 0 0;font-size:13px;color:#555">By person: ${o.staff.map(x => e(x.name) + ' ' + money(x.total)).join(', ')}</p>`;
    if (o.items.length) h += `<table style="border-collapse:collapse;width:100%;font-size:13px;margin-top:8px"><tr style="background:#f6f6f6"><th style="text-align:left;padding:4px 8px">Item</th><th style="padding:4px 8px">Qty</th><th style="text-align:right;padding:4px 8px">Amount</th></tr>${o.items.map(i => `<tr><td style="padding:4px 8px;border-bottom:1px solid #f0f0f0">${e(i.name)}${i.sec === 'Food' ? ' (food)' : ''}</td><td style="padding:4px 8px;text-align:center;border-bottom:1px solid #f0f0f0">${i.qty}</td><td style="padding:4px 8px;text-align:right;border-bottom:1px solid #f0f0f0">${money(i.amt)}</td></tr>`).join('')}</table>`;
    return h;
  };
  let body = '';
  if (scope === 'morning' || scope === 'evening') body = r.shifts[scope] ? block(SHN[scope], r.shifts[scope]) : '<p>No sales recorded for this shift.</p>';
  else { body = block(SHN.all, r.all); Object.keys(r.shifts).forEach(k => { body += block(SHN[k], r.shifts[k]); }); }
  return `<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#1e2433"><h2 style="margin:0">Priestly Apartments - Bar sales report</h2><p style="margin:4px 0 0;color:#555">${e(r.day)} - ${e(SHN[scope] || SHN.all)}. Sent by ${e(by)}.</p>${body}<p style="margin-top:18px;padding:10px;background:#fff6e5;border-radius:8px;font-size:14px"><b>Debts not yet paid:</b> ${r.outstanding.count} tab(s), ${money(r.outstanding.total)}</p></div>`;
}

// Emails the closed day to every active supervisor, manager and CEO that has an email saved (plus the owners). Returns how many addresses it went to (0 = not sent).
async function leaderEmails() {   // every active supervisor, manager and CEO with an email saved, plus the owners
  let to = [];
  try { const q = await sb('staff?select=email&active=eq.true&role=in.(ceo,manager,supervisor)&email=not.is.null'); if (q.ok && Array.isArray(q.data)) to = q.data.map(x => x.email).filter(Boolean); } catch (e) { /* ignore */ }
  return uniq(to.concat(owners()));
}
async function sendClose(day, snap, by) {
  const to = await leaderEmails();
  if (!to.length) return 0;
  try { if (await mail(to, `Bar day closed - ${day} - ${money(snap.sales.all.sales)} - waiting for approval`, closeHtml(day, snap, by))) return to.length; } catch (e) { /* the printout still works */ }
  return 0;
}

function closeHtml(day, snap, by) {
  const e = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const r = snap.sales, a = r.all;
  const tbl = (head, rows) => `<table style="border-collapse:collapse;width:100%;font-size:13px;margin-top:6px"><tr style="background:#f6f6f6">${head.map((h, i) => `<th style="padding:4px 8px;text-align:${i ? 'right' : 'left'}">${e(h)}</th>`).join('')}</tr>${rows.map((x, n) => `<tr>${x.map((c, i) => `<td style="padding:3px 8px;border-bottom:1px solid #eee;text-align:${i ? 'right' : 'left'}">${i ? e(c) : (n + 1) + '. ' + e(c)}</td>`).join('')}</tr>`).join('')}</table>`;
  return `<div style="font-family:Arial,sans-serif;max-width:680px;margin:auto;color:#1e2433"><h2 style="margin:0">Priestly Apartments - Bar day closed</h2><p style="margin:4px 0 0;color:#555">${e(day)}. Closed by ${e(by)}. <b>Waiting for approval</b>: a supervisor or manager opens <a href="https://www.priestlyapartments.com/bar.html">the bar page</a> &gt; Close day &gt; Approve this day. To keep a paper copy, press Print on this email.</p>
<h3 style="margin:18px 0 6px">Sales of the day (morning and evening together)</h3>
<table style="border-collapse:collapse;width:100%;font-size:14px">${[['Total sales (' + a.tabs + ' tabs)', money(a.sales)], ['Paid in cash', money(a.cash)], ['Paid by transfer', money(a.transfer)], ['Paid by POS', money(a.pos)], ['Put on credit (debt)', money(a.credit)], ['Old debts paid', money(a.coll.total)], ['Cash to hand over', money(a.cash + a.coll.cash)], ['Debts not yet paid (' + r.outstanding.count + ')', money(r.outstanding.total)]].map(x => `<tr><td style="padding:4px 8px;border-bottom:1px solid #eee">${e(x[0])}</td><td style="padding:4px 8px;border-bottom:1px solid #eee;text-align:right">${e(x[1])}</td></tr>`).join('')}</table>
<h3 style="margin:18px 0 0">Items sold</h3>${a.items.length ? tbl(['Item', 'Qty', 'Amount'], a.items.map(i => [i.name, i.qty, money(i.amt)])) : '<p>Nothing sold.</p>'}
<h3 style="margin:18px 0 0">Remaining at the bar and in the store</h3>${snap.stock.length ? tbl(['Item', 'Bar', 'Store'], snap.stock.map(i => [i.n, i.bar, i.store])) : '<p>No stock counts.</p>'}</div>`;
}

async function handle(b, user) {
  const act = String(b.action || '');
  if (!can(user, 'bar')) {   // a waiter can take orders and payment but not stock or voids
    if (!(can(user, 'bar_order') && ['bar_load', 'bar_open', 'bar_add', 'bar_qty', 'bar_sent', 'bar_pay', 'bar_discard', 'bar_credit', 'bar_debt_clear', 'bar_food_avail', 'bar_report', 'bar_report_send'].includes(act))) throw bad(can(user, 'bar_order') ? 'Waiters can take orders and payment only. Ask the bartender for this.' : 'Your role cannot use the bar. Ask a manager or the admin.', 403);
  }
  const store = can(user, 'store');
  const supervisor = can(user, 'cancel_any');

  if (act === 'bar_load') {
    let stock = true;
    let it = await sb(`bar_items?select=${FULL3}&order=sort,name&limit=1000`);
    if (!it.ok) it = await sb(`bar_items?select=${FULL}&order=sort,name&limit=1000`);
    if (!it.ok) { stock = false; it = await sb(`bar_items?select=${BASE}&order=sort,name&limit=1000`); }
    if (!it.ok) throw bad(SETUP, 503);
    const items = (it.data || []).map(x => { const o = Object.assign({ track: false, store_qty: 0, bar_qty: 0, low_at: 3 }, x); if (!store) delete o.store_qty; if (o.section !== 'Bar') { o.track = false; o.store_qty = 0; o.bar_qty = 0; o.avail = ('avail_on' in x) ? x.avail_on === today() : true; } else o.avail = true; return o; });
    const TCOLS = await TC();
    const tabs = await sb(`bar_tabs?select=${TCOLS}&status=eq.open&order=opened_at&limit=200`);
    const since = encodeURIComponent(today() + 'T00:00:00+01:00');
    const sold = await sb(`bar_tabs?select=${TCOLS}&status=in.(paid,debt)&paid_at=gte.${since}&order=paid_at.desc&limit=400`);
    const soldRows = sold.ok && Array.isArray(sold.data) ? sold.data : [];
    const done = soldRows.filter(t => t.status === 'paid');
    const by = { cash: 0, transfer: 0, pos: 0 };
    const addBy = t => { if (Array.isArray(t.payments) && t.payments.length) t.payments.forEach(p => { by[p.m] = (by[p.m] || 0) + p.amt; }); else by[t.method] = (by[t.method] || 0) + t.total; };
    done.filter(t => !t.debt_cleared_at).forEach(addBy);
    let collected = 0, debts = [];
    if (TCOLS === TAB_NEW) {
      const cl = await sb(`bar_tabs?select=${TCOLS}&status=eq.paid&debt_cleared_at=gte.${since}&limit=200`);
      (cl.ok && Array.isArray(cl.data) ? cl.data : []).forEach(t => { addBy(t); collected += t.total; });
      const dq = await sb(`bar_tabs?select=${TCOLS}&status=eq.debt&order=paid_at&limit=300`);
      if (dq.ok && Array.isArray(dq.data)) debts = dq.data;
    }
    const credit = soldRows.filter(t => t.status === 'debt' || t.debt_cleared_at).reduce((n, t) => n + t.total, 0);
    let cats = [], reqs = [];
    if (stock) {
      const c = await sb('bar_cats?select=section,name&order=name&limit=200'); if (c.ok && Array.isArray(c.data)) cats = c.data;
      const days = encodeURIComponent(new Date(Date.now() - 3 * 864e5).toISOString());
      const q = await sb(`bar_requests?select=*&or=(status.eq.pending,resolved_at.gt.${days})&order=requested_at.desc&limit=80`);
      if (q.ok && Array.isArray(q.data)) reqs = store ? q.data : q.data.filter(r => r.requested_by === user.name);
    }
    // guests staying in the apartments right now (so the bar can charge a tab to a room)
    let inhouse = [];
    try {
      const td = today();
      let g = await sb(`bookings?select=reference,room,guest_name,check_in,check_out&status=eq.confirmed&check_in=lte.${td}&check_out=gte.${td}&checked_out_at=is.null&order=room&limit=60`);
      if (!g.ok) g = await sb(`bookings?select=reference,room,guest_name,check_in,check_out&status=eq.confirmed&check_in=lte.${td}&check_out=gte.${td}&order=room&limit=60`);
      if (g.ok && Array.isArray(g.data)) inhouse = g.data.filter(x => ROOMS[x.room]).map(x => ({ ref: x.reference, room: x.room, roomName: ROOMS[x.room].name, guest: x.guest_name }));
    } catch (e) { /* no in-house list: the bar still works with typed names */ }
    const rooms = Object.entries(ROOMS).map(([id, v]) => ({ id, name: v.name }));
    return { inhouse, rooms, me: { name: user.name, role: user.role, v3: TCOLS === TAB_NEW, pay: can(user, 'bar') || can(user, 'bar_pay'), manage: can(user, 'bar_manage'), supervisor: can(user, 'cancel_any'), close: can(user, 'bar'), store }, stock, cats, reqs, items, tabs: tabs.ok ? tabs.data : [], recent: done.slice(0, 15), debts, summary: { count: soldRows.length, total: soldRows.reduce((t, x) => t + x.total, 0), credit, collected, by } };
  }

  if (act === 'bar_report' || act === 'bar_report_send') {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || '')) ? b.day : today();
    const r = await buildReport(day);
    if (act === 'bar_report') return { report: r };
    const scope = ['morning', 'evening'].includes(b.scope) ? b.scope : 'day';
    let to = [];
    try { const q = await sb('staff?select=email,role&active=eq.true&role=in.(ceo,manager,supervisor)&email=not.is.null'); if (q.ok && Array.isArray(q.data)) to = q.data.map(x => x.email); } catch (e) { /* ignore */ }
    to = uniq(to.concat(owners()));
    if (!to.length) throw bad('No email address is saved for the CEO, manager or supervisor. Add their email under Staff first.', 409);
    let ok = false;
    try { ok = await mail(to, `Bar sales report - ${day} (${scope === 'day' ? 'whole day' : scope + ' shift'}) - ${money(scope === 'day' ? r.all.sales : (r.shifts[scope] || { sales: 0 }).sales)}`, reportHtml(r, scope, user.name)); } catch (e) { ok = false; }
    if (!ok) throw bad('The email could not be sent. Please try again, or print the report.', 502);
    await logAction(user, 'bar report emailed', `${day}, ${scope}, to ${to.length} address(es)`);
    return { ok: true, sent: to.length };
  }


  // ---------- Close the day ----------
  // The evening shift closes the whole day (morning + evening together) once every tab is closed. The supervisor then approves it.
  const CLOSE_SETUP = 'Closing the day has not been set up in the database yet. Ask the developer to run supabase/migration-bar-day-close.sql in Supabase.';
  const CC = 'day,closed_by,closed_shift,closed_at,report,status,approved_by,approved_at';
  const dayOk = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const yesterday = () => new Date(Date.parse(today() + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);

  if (act === 'bar_close_get') {   // the closing for one day, plus recent closings (for the supervisor to approve)
    const day = dayOk(b.day) ? b.day : today();
    const r = await sb(`bar_day_close?select=${CC}&day=eq.${day}&limit=1`);
    if (!r.ok) throw bad(CLOSE_SETUP, 503);
    const since = new Date(Date.parse(today() + 'T00:00:00Z') - 20 * 864e5).toISOString().slice(0, 10);
    const l = await sb(`bar_day_close?select=day,closed_by,closed_at,status,approved_by,approved_at&day=gte.${since}&order=day.desc&limit=30`);
    return { close: (r.data && r.data[0]) || null, recent: (l.ok && l.data) || [], today: today() };
  }

  if (act === 'bar_close') {
    if (!can(user, 'bar')) throw bad('Only the bar staff on the evening shift can close the day.', 403);
    const day = dayOk(b.day) ? b.day : today();
    if (day !== today() && day !== yesterday()) throw bad('You can only close today, or yesterday if it was not closed.', 409);
    const shift = await shiftOf(b);
    if (shift !== 'evening' && !supervisor) throw bad('Only the evening shift closes the day. The morning shift sales are counted together with the evening shift.', 403);
    const ex = await sb(`bar_day_close?select=day&day=eq.${day}&limit=1`);
    if (!ex.ok) throw bad(CLOSE_SETUP, 503);
    if (ex.data && ex.data[0]) throw bad('This day has already been closed.', 409);
    const op = await sb('bar_tabs?select=label,table_label&status=eq.open&limit=50');
    if (op.ok && op.data && op.data.length) throw bad(`There ${op.data.length === 1 ? 'is 1 open tab' : 'are ' + op.data.length + ' open tabs'} (${op.data.slice(0, 4).map(t => t.label).join(', ')}${op.data.length > 4 ? ', ...' : ''}). Close or cancel every open tab first, then close the day.`, 409);
    const rep = await buildReport(day);
    let it = await sb('bar_items?select=name,category,bar_qty,store_qty,active&section=eq.Bar&track=eq.true&order=category,name&limit=500');
    const stock = ((it.ok && it.data) || []).filter(x => x.active || x.bar_qty > 0 || x.store_qty > 0).map(x => ({ n: x.name, c: x.category, bar: x.bar_qty || 0, store: x.store_qty || 0 }));
    const snap = { v: 1, sales: rep, stock };
    const ins = await sb('bar_day_close', { method: 'POST', prefer: 'return=minimal', body: { day, closed_by: user.name, closed_shift: shift, report: snap } });
    if (ins.status === 409) throw bad('This day has already been closed.', 409);
    if (!ins.ok) throw bad(CLOSE_SETUP, 503);
    await logAction(user, 'bar day closed', `${day}: sales ${money(rep.all.sales)}, ${rep.all.tabs} tab(s)`);
    const emailed = await sendClose(day, snap, user.name);   // sent automatically to the supervisor, manager and CEO
    return { ok: true, day, emailed, close: { day, closed_by: user.name, closed_shift: shift, closed_at: new Date().toISOString(), report: snap, status: 'pending' } };
  }

  if (act === 'bar_close_resend') {   // safety net if the first email did not go
    if (!can(user, 'bar')) throw bad('Not allowed.', 403);
    const day = dayOk(b.day) ? b.day : '';
    const r = await sb(`bar_day_close?select=${CC}&day=eq.${day}&limit=1`);
    const row = r.ok && r.data && r.data[0];
    if (!row) throw bad('That day has not been closed.', 404);
    const n = await sendClose(day, row.report, row.closed_by);
    if (!n) throw bad('The email could not be sent. Check that the supervisor and manager have an email address under Staff, then try again.', 502);
    return { ok: true, sent: n };
  }

  if (act === 'bar_close_approve' || act === 'bar_close_reopen') {
    if (!supervisor) throw bad('Only a supervisor or manager can ' + (act === 'bar_close_approve' ? 'approve' : 'reopen') + ' a closed day.', 403);
    const day = dayOk(b.day) ? b.day : '';
    if (!day) throw bad('Choose the day');
    const r = await sb(`bar_day_close?select=day,status,closed_by&day=eq.${day}&limit=1`);
    const row = r.ok && r.data && r.data[0];
    if (!row) throw bad('That day has not been closed.', 404);
    if (act === 'bar_close_approve') {
      if (row.status === 'approved') throw bad('Already approved.', 409);
      const u = await sb(`bar_day_close?day=eq.${day}&status=eq.pending`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'approved', approved_by: user.name, approved_at: new Date().toISOString() } });
      if (!u.ok) throw bad('Could not approve. Please try again.', 502);
      await logAction(user, 'bar day approved', `${day} (closed by ${row.closed_by})`);
      return { ok: true };
    }
    const d = await sb(`bar_day_close?day=eq.${day}`, { method: 'DELETE', prefer: 'return=minimal' });
    if (!d.ok) throw bad('Could not reopen. Please try again.', 502);
    await logAction(user, 'bar day reopened', `${day} (was ${row.status}, closed by ${row.closed_by})`);
    return { ok: true };
  }


  /* ---------- Gym: day, weekly and monthly members. The money goes through a normal tab, so it is in the sales and the closing report ---------- */
  const GYM_PLANS = { day: { item: 'Gym - day pass', label: 'Day pass' }, week: { item: 'Gym - weekly', label: 'Weekly' }, month: { item: 'Gym - monthly', label: 'Monthly' } };
  const GYM_SETUP = 'The gym list has not been set up in the database yet. Ask the developer to run supabase/migration-bar-services-gym.sql in Supabase.';
  const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const addMonth = d => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m, dd)); if (t.getUTCMonth() !== (m % 12)) t.setUTCDate(0); return addDays(t.toISOString().slice(0, 10), -1); };   // one month, last day included
  const gymEnd = (plan, start) => plan === 'day' ? start : plan === 'week' ? addDays(start, 6) : addMonth(start);

  const GM = 'id,created_at,name,phone,email,plan,start_on,end_on,amount,tab_id,created_by,no,card_sent_at';
  const isEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '')) && String(e).length <= 120;

  // After a gym pass is paid (or a gym debt is cleared): email the card to the member and tell the CEO and supervisor about a new weekly/monthly member.
  async function gymAfter(tabId) {
    const out = { card: false, email: '', notified: false };
    try {
      if (!isId(tabId)) return out;
      const r = await sb(`gym_members?select=${GM},notified_at&tab_id=eq.${tabId}&limit=1`);
      const m = r.ok && r.data && r.data[0]; if (!m || m.plan === 'day') return out;
      const claim = await sb(`gym_members?id=eq.${m.id}&notified_at=is.null`, { method: 'PATCH', prefer: 'return=representation', body: { notified_at: new Date().toISOString() } });
      if (claim.ok && claim.data && claim.data[0]) {   // first time only
        const to = await leaderEmails();
        if (to.length) {
          const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1e2433"><h2 style="margin:0 0 8px">New gym member registered</h2><table style="border-collapse:collapse;width:100%;font-size:15px">${[['Name', m.name], ['Plan', m.plan === 'month' ? 'Monthly' : 'Weekly'], ['Membership no.', gymcard.memberNo(m.no)], ['Valid', gymcard.nice(m.start_on) + ' to ' + gymcard.nice(m.end_on)], ['Amount', money(m.amount)], ['Phone', m.phone || '-'], ['Email', m.email || '-'], ['Registered by', m.created_by || '-']].map(x => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee;color:#666">${x[0]}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right"><b>${String(x[1]).replace(/[<>&]/g, '')}</b></td></tr>`).join('')}</table><p style="color:#666;font-size:13px">All members are listed on the bar page under Gym.</p></div>`;
          try { out.notified = await mail(to, `New gym member: ${m.name} (${m.plan === 'month' ? 'monthly' : 'weekly'})`, html); } catch (e) { /* ignore */ }
        }
      }
      if (m.email && isEmail(m.email) && !m.card_sent_at) {
        const sent = await sendCard(m);
        if (sent) { out.card = true; out.email = m.email; }
      }
    } catch (e) { console.error('gymAfter', e && e.message); }
    return out;
  }
  async function sendCard(m) {
    const png = gymcard.cardPng(m);
    const cid = 'membercard';
    const ok = await mail(m.email, `Your Priestly Apartments Gym membership card (${gymcard.memberNo(m.no)})`, gymcard.cardEmailHtml(m, cid), [{ filename: `Priestly-Gym-Membership-${gymcard.memberNo(m.no)}.png`, content: png.toString('base64'), content_id: cid }]);
    if (ok) await sb(`gym_members?id=eq.${m.id}`, { method: 'PATCH', prefer: 'return=minimal', body: { card_sent_at: new Date().toISOString() } }).catch(() => {});
    return ok;
  }

  if (act === 'bar_gym_list') {
    const prices = {};
    const pi = await sb(`bar_items?select=name,price&section=eq.Services&name=in.(${Object.values(GYM_PLANS).map(p => '"' + p.item + '"').join(',')})`);
    ((pi.ok && pi.data) || []).forEach(x => { prices[x.name] = x.price; });
    const plans = Object.keys(GYM_PLANS).map(k => ({ key: k, label: GYM_PLANS[k].label, price: prices[GYM_PLANS[k].item] || 0 }));
    const since = addDays(today(), -120);
    const m = await sb(`gym_members?select=${GM}&end_on=gte.${since}&order=end_on.desc,created_at.desc&limit=600`);
    if (!m.ok) throw bad(GYM_SETUP, 503);
    const ids = (m.data || []).map(x => x.tab_id).filter(isId);
    const st = {};
    if (ids.length) { const t = await sb(`bar_tabs?select=id,status&id=in.(${ids.join(',')})`); ((t.ok && t.data) || []).forEach(x => { st[x.id] = x.status; }); }
    const members = (m.data || []).map(x => Object.assign(x, { pay: (x.tab_id ? st[x.tab_id] : 'paid') || 'gone', cardNo: gymcard.memberNo(x.no) })).filter(x => x.pay !== 'gone' && x.pay !== 'void');
    return { plans, members, today: today() };
  }

  if (act === 'bar_gym_sell') {
    const plan = GYM_PLANS[b.plan]; if (!plan) throw bad('Please choose the gym plan');
    const name = clean(b.name, 60), phone = clean(b.phone, 20), email = clean(b.email, 120).toLowerCase();
    if (name.length < 2) throw bad('Please enter the member name');
    if (b.plan !== 'day' && !isEmail(email)) throw bad('Please enter the member\'s email address. The membership card is sent to it.');
    if (email && !isEmail(email)) throw bad('That email address does not look right.');
    const start = dayOk(b.start) ? b.start : today();
    if (start < today() || start > addDays(today(), 60)) throw bad('The start date must be today or a date in the next 60 days.');
    const it = await sb(`bar_items?select=id,name,price,section&name=eq.${encodeURIComponent(plan.item)}&section=eq.Services&limit=1`);
    const item = it.ok && it.data && it.data[0];
    if (!item) throw bad(GYM_SETUP, 503);
    if (!(item.price > 0)) throw bad(`The price of ${plan.label.toLowerCase()} gym has not been set yet. A manager sets "${plan.item}" under Edit menu.`, 409);
    try { const cl = await sb(`bar_day_close?select=day&day=eq.${today()}&limit=1`); if (cl.ok && cl.data && cl.data[0]) throw bad('Today has been closed. No new sales can be made. A supervisor can reopen the day if it was closed by mistake.', 409); } catch (e) { if (e && e.status === 409) throw e; }
    const end = gymEnd(b.plan, start);
    const lname = b.plan === 'day' ? `Gym day pass (valid ${start}) - ${name}` : `Gym ${plan.label.toLowerCase()} ${start} to ${end} - ${name}`;
    const lines = [{ id: rid(), item: item.id, sec: 'Services', name: lname, price: item.price, qty: 1, printed: true, trk: false }];
    const tr = await sb('bar_tabs', { method: 'POST', prefer: 'return=representation', body: { label: 'Gym: ' + name, table_label: null, opened_by: user.name, lines, total: item.price } });
    if (!tr.ok || !tr.data || !tr.data[0]) throw bad(SETUP, 503);
    const tab = tr.data[0];
    const mr = await sb('gym_members', { method: 'POST', prefer: 'return=representation', body: { name, phone: phone || null, email: email || null, plan: b.plan, start_on: start, end_on: end, amount: item.price, tab_id: tab.id, created_by: user.name, shift: await shiftOf(b) } });
    if (!mr.ok) { await sb(`bar_tabs?id=eq.${tab.id}`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'void', void_reason: 'gym member could not be saved' } }); throw bad(GYM_SETUP, 503); }
    await logAction(user, 'gym pass sold', `${name}: ${plan.label}, ${start} to ${end}, ${money(item.price)}`);
    return { tab, member: mr.data[0] };
  }

  if (act === 'bar_gym_card' || act === 'bar_gym_resend') {   // show the card to the front desk, or email it again
    if (!isId(b.id)) throw bad('Member not found', 404);
    const r = await sb(`gym_members?select=${GM}&id=eq.${b.id}&limit=1`);
    const m = r.ok && r.data && r.data[0]; if (!m) throw bad('Member not found', 404);
    if (m.plan === 'day') throw bad('A day pass has a receipt, not a membership card.', 409);
    const t = m.tab_id ? await sb(`bar_tabs?select=status&id=eq.${m.tab_id}&limit=1`) : null;
    if (t && !(t.ok && t.data && ['paid', 'debt'].includes(t.data[0] && t.data[0].status))) throw bad('The card is available once the pass is paid.', 409);
    if (act === 'bar_gym_card') return { image: 'data:image/png;base64,' + gymcard.cardPng(m).toString('base64'), no: gymcard.memberNo(m.no), name: m.name };
    const email = b.email ? clean(b.email, 120).toLowerCase() : m.email;
    if (!isEmail(email)) throw bad('Please enter a valid email address.');
    if (email !== m.email) { await sb(`gym_members?id=eq.${m.id}`, { method: 'PATCH', prefer: 'return=minimal', body: { email } }); m.email = email; }
    let ok = false; try { ok = await sendCard(m); } catch (e) { console.error('card email', e && e.message); }
    if (!ok) throw bad('The email could not be sent. Please check the address and try again.', 502);
    await logAction(user, 'gym card emailed', `${m.name} (${gymcard.memberNo(m.no)}) to ${email}`);
    return { ok: true, email };
  }

  if (act === 'bar_gym_cancel') {   // only before it is paid
    if (!isId(b.id)) throw bad('Member not found', 404);
    const m = await sb(`gym_members?select=id,name,tab_id&id=eq.${b.id}&limit=1`);
    const mem = m.ok && m.data && m.data[0]; if (!mem) throw bad('Member not found', 404);
    if (mem.tab_id) {
      const t = await sb(`bar_tabs?select=id,status&id=eq.${mem.tab_id}&limit=1`);
      const tb = t.ok && t.data && t.data[0];
      if (tb && tb.status !== 'open') throw bad('This pass is already paid. A supervisor must void it from the tab history.', 409);
      if (tb) await sb(`bar_tabs?id=eq.${tb.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'void', void_reason: 'gym pass cancelled before payment' } });
    }
    await sb(`gym_members?id=eq.${b.id}`, { method: 'DELETE', prefer: 'return=minimal' });
    await logAction(user, 'gym pass cancelled', mem.name);
    return { ok: true };
  }

  if (act === 'bar_open') {
    let label = clean(b.label, 40), table = clean(b.table, 20);
    if (b.ref) {   // a guest staying in an apartment: the name and apartment come from the booking, never from the screen
      const td = today();
      const g = await sb(`bookings?select=guest_name,room&reference=eq.${encodeURIComponent(String(b.ref).slice(0, 40))}&status=eq.confirmed&check_in=lte.${td}&check_out=gte.${td}&limit=1`);
      if (!g.ok || !g.data || !g.data[0] || !ROOMS[g.data[0].room]) throw bad('That guest is not checked in any more. Refresh the page.', 409);
      label = clean(g.data[0].guest_name, 40); table = ROOMS[g.data[0].room].name;
    }
    if (label.length < 1) throw bad('Please enter the guest name or seat');
    try { const cl = await sb(`bar_day_close?select=day&day=eq.${today()}&limit=1`); if (cl.ok && cl.data && cl.data[0]) throw bad('Today has been closed. No new tabs can be opened. A supervisor can reopen the day if it was closed by mistake.', 409); } catch (e) { if (e && e.status === 409) throw e; }
    const r = await sb('bar_tabs', { method: 'POST', prefer: 'return=representation', body: { label, table_label: table || null, opened_by: user.name } });
    if (!r.ok) throw bad(SETUP, 503);
    await logAction(user, 'bar tab opened', label);
    return { tab: r.data[0] };
  }

  if (act === 'bar_add') {
    const t = openOnly(await getTab(b.tab));
    const it = await getItem(b.item);
    if (!it || !it.active) throw bad('That item is not on the menu', 404);
    if (it.sold_out) throw bad(it.name + ' is finished (sold out).');
    if (it.section === 'Food' && ('avail_on' in it) && it.avail_on !== today()) throw bad(it.name + ' is not available today.', 409);
    if (it.section === 'Services' && !(it.price > 0)) throw bad('The price of ' + it.name + ' has not been set yet. A manager sets it under Edit menu.', 409);
    const n = Math.min(50, Math.max(1, parseInt(b.qty, 10) || 1));
    let stockNow;
    if (it.track) {   // counted item: it leaves the bar stock as soon as it goes on a tab
      const m = await mutate(it.id, c => {
        if (c.bar_qty < n) throw bad(c.bar_qty > 0 ? `Only ${c.bar_qty} ${it.name} left at the bar.` : `${it.name} is finished at the bar. Request a refill under In stock.`, 409);
        return { bar_qty: c.bar_qty - n };
      });
      stockNow = m.after.bar_qty;
    }
    try {
      const lines = Array.isArray(t.lines) ? t.lines.slice() : [];
      // same item that has not been sent yet: add to its count; otherwise a new line (so a second round prints separately)
      const ex = lines.find(l => l.item === it.id && !l.printed);
      if (ex) ex.qty = Math.min(99, ex.qty + n); else lines.push({ id: rid(), item: it.id, sec: it.section, name: it.name, price: it.price, qty: n, printed: false, trk: !!it.track });
      return { tab: await saveLines(t, lines), stock: it.track ? { [it.id]: stockNow } : {} };
    } catch (e) { if (it.track) await mutate(it.id, c => ({ bar_qty: c.bar_qty + n })).catch(() => {}); throw e; }
  }

  if (act === 'bar_qty') {
    const t = openOnly(await getTab(b.tab));
    const lines = Array.isArray(t.lines) ? t.lines.slice() : [];
    const i = lines.findIndex(l => l.id === b.line || (b.item && l.item === b.item && !l.printed)); if (i < 0) throw bad('Line not found', 404);
    const l = lines[i], qty = Math.max(0, Math.min(99, parseInt(b.qty, 10) || 0)), diff = qty - l.qty;
    // an item already sent to the bar can only be reduced or removed by a supervisor, so nothing disappears after it was served
    if (l.printed && qty < l.qty && !can(user, 'cancel_any')) throw bad('This item was already sent to the bar. Ask a supervisor to remove it.', 403);
    const stockNow = {};
    if (l.trk && diff !== 0) {
      const m = await mutate(l.item, c => {
        if (diff > 0 && c.bar_qty < diff) throw bad(c.bar_qty > 0 ? `Only ${c.bar_qty} ${l.name} left at the bar.` : `${l.name} is finished at the bar.`, 409);
        return { bar_qty: c.bar_qty - diff };
      });
      stockNow[l.item] = m.after.bar_qty;
    }
    if (qty === 0) { await logAction(user, 'bar item removed', `${t.label}: ${l.qty} x ${l.name}${l.printed ? ' (was sent)' : ''}`); lines.splice(i, 1); }
    else lines[i] = Object.assign({}, l, { qty });
    return { tab: await saveLines(t, lines), stock: stockNow };
  }

  if (act === 'bar_sent') {   // the slip for these lines has been printed
    const t = openOnly(await getTab(b.tab));
    const ids = Array.isArray(b.lines) ? b.lines : [], its = Array.isArray(b.items) ? b.items : [];
    const lines = (t.lines || []).map(l => (ids.includes(l.id) || (!l.printed && its.includes(l.item))) ? Object.assign({}, l, { printed: true }) : l);
    return { tab: await saveLines(t, lines) };
  }

  if (act === 'bar_pay') {
    const t = openOnly(await getTab(b.tab));
    const lines = t.lines || []; if (!lines.length) throw bad('This tab has no items.');
    const total = sum(lines);
    const pp = payParts(b, total);
    const body = { status: 'paid', total, method: pp.method, tendered: pp.tendered, paid_by: user.name, paid_at: new Date().toISOString(), lines: lines.map(l => Object.assign({}, l, { printed: true })) };
    if (await hasV3()) { body.payments = pp.payments; body.shift = await shiftOf(b); }
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=representation', body });
    if (!r.ok || !r.data || !r.data[0]) throw bad('Could not close the tab. Please try again.');
    await logAction(user, 'bar sale', `#${t.no} ${t.label}: ${money(total)}, ${pp.payments.map(p => p.m + ' ' + money(p.amt)).join(' + ') || pp.method}`);
    const gym = lines.some(l => /^Gym (weekly|monthly)/.test(l.name || '')) ? await gymAfter(t.id) : undefined;
    return { tab: r.data[0], gym };
  }

  if (act === 'bar_credit') {   // a known customer takes the drinks now and pays later: the tab becomes a debt
    if (!(await hasV3())) throw bad(V3_SETUP, 503);
    const t = openOnly(await getTab(b.tab));
    const lines = t.lines || []; if (!lines.length) throw bad('This tab has no items.');
    const total = sum(lines), note = clean(b.note, 120);
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'debt', method: 'credit', total, tendered: null, payments: [], paid_by: user.name, paid_at: new Date().toISOString(), shift: await shiftOf(b), debt_note: note || null, lines: lines.map(l => Object.assign({}, l, { printed: true })) } });
    if (!r.ok || !r.data || !r.data[0]) throw bad('Could not put the tab on credit. Please try again.');
    await logAction(user, 'bar credit (debt)', `#${t.no} ${t.label}: ${money(total)}${note ? '. ' + note : ''}`);
    return { tab: r.data[0] };
  }

  if (act === 'bar_debt_clear') {   // the customer has come back and paid
    if (!(await hasV3())) throw bad(V3_SETUP, 503);
    const t = await getTab(b.tab);
    if (t.status !== 'debt') throw bad('This debt is already cleared.', 409);
    const pp = payParts(b, t.total);
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.debt`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'paid', method: pp.method, tendered: pp.tendered, payments: pp.payments, debt_cleared_at: new Date().toISOString(), debt_cleared_by: user.name, clear_shift: await shiftOf(b) } });
    if (!r.ok || !r.data || !r.data[0]) throw bad('Could not clear the debt. Please try again.');
    await logAction(user, 'bar debt cleared', `#${t.no} ${t.label}: ${money(t.total)}, ${pp.payments.map(p => p.m + ' ' + money(p.amt)).join(' + ')}`);
    const gym = (t.lines || []).some(l => /^Gym (weekly|monthly)/.test(l.name || '')) ? await gymAfter(t.id) : undefined;
    return { tab: r.data[0], gym };
  }

  if (act === 'bar_food_avail') {   // today's food: the person on duty ticks what is cooked and available
    const on = (Array.isArray(b.on) ? b.on : []).filter(isId).slice(0, 300), off = (Array.isArray(b.off) ? b.off : []).filter(isId).slice(0, 300);
    if (on.length) { const r = await sb(`bar_items?section=eq.Food&id=in.(${on.join(',')})`, { method: 'PATCH', prefer: 'return=minimal', body: { avail_on: today() } }); if (!r.ok) throw bad(V3_SETUP, 503); }
    if (off.length) { const r = await sb(`bar_items?section=eq.Food&id=in.(${off.join(',')})`, { method: 'PATCH', prefer: 'return=minimal', body: { avail_on: null } }); if (!r.ok) throw bad(V3_SETUP, 503); }
    await logAction(user, 'bar food availability', `${on.length} available, ${off.length} not available`);
    return { ok: true };
  }

  if (act === 'bar_discard') {   // a tab opened by mistake: anyone may cancel it while it has no items
    const t = openOnly(await getTab(b.tab));
    if ((t.lines || []).length) throw bad('This tab already has items. A supervisor must void it.', 409);
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'void', void_reason: 'opened by mistake (no items)' } });
    if (!r.ok) throw bad('Could not cancel the tab.');
    await logAction(user, 'bar tab cancelled (empty)', `#${t.no} ${t.label}`);
    return { ok: true };
  }

  if (act === 'bar_void') {
    if (!can(user, 'cancel_any')) throw bad('Only a supervisor, manager or the admin can void a tab.', 403);
    const t = openOnly(await getTab(b.tab));
    const reason = clean(b.reason, 120); if (reason.length < 3) throw bad('Please say why the tab is voided');
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'void', void_reason: reason } });
    if (!r.ok) throw bad('Could not void the tab.');
    // items that were never sent to the bar go back into the bar stock; items already served are counted as used
    for (const l of (t.lines || [])) if (l.trk && !l.printed) await mutate(l.item, c => ({ bar_qty: c.bar_qty + l.qty })).catch(() => {});
    await logAction(user, 'bar tab voided', `#${t.no} ${t.label}: N${sum(t.lines || []).toLocaleString('en-NG')}. ${reason}`);
    return { ok: true };
  }

  if (act === 'bar_soldout') {   // 86 an item: anyone at the bar can mark it finished or back in stock
    if (!isId(b.item)) throw bad('Item not found', 404);
    const r = await sb(`bar_items?id=eq.${b.item}`, { method: 'PATCH', prefer: 'return=minimal', body: { sold_out: !!b.soldOut } });
    if (!r.ok) throw bad(SETUP, 503);
    await logAction(user, b.soldOut ? 'bar item sold out' : 'bar item back in stock', clean(b.name, 60));
    return { ok: true };
  }

  /* ---------- menu: items and categories (manager and admin) ---------- */
  if (act === 'bar_item_save') {
    if (!can(user, 'bar_manage')) throw bad('Only a manager or the admin can change the menu.', 403);
    const name = clean(b.name, 60), category = clean(b.category, 40), price = Math.round(Number(b.price));
    const section = secOf(b.section);
    if (name.length < 2) throw bad('Please enter the item name');
    if (category.length < 2) throw bad('Please enter the category');
    if (!(price >= 0 && price <= 5000000)) throw bad('Please enter a valid price');
    const row = { name, category, price, section, active: b.active !== false };
    const low = Math.round(Number(b.lowAt)); const wantsStock = b.track !== undefined;
    if (wantsStock) { row.track = section !== 'Bar' ? false : !!b.track; if (low >= 0 && low <= 9999) row.low_at = low; }
    let r;
    if (isId(b.id)) r = await sb(`bar_items?id=eq.${b.id}`, { method: 'PATCH', prefer: 'return=minimal', body: row });
    else {
      if (wantsStock && b.track && section === 'Bar') { row.store_qty = Math.max(0, Math.round(Number(b.storeQty)) || 0); row.bar_qty = Math.max(0, Math.round(Number(b.barQty)) || 0); }
      r = await sb('bar_items', { method: 'POST', prefer: 'return=minimal', body: Object.assign(row, { sort: 9999 }) });
    }
    if (!r.ok && wantsStock) throw bad(STOCK_SETUP, 503);
    if (!r.ok) throw bad(SETUP, 503);
    // a category made by typing it into an item becomes a real category too
    await sb('bar_cats?on_conflict=section,name', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: { section, name: category } }).catch(() => {});
    await logAction(user, isId(b.id) ? 'bar menu edited' : 'bar menu item added', `${name}: N${price.toLocaleString('en-NG')}${row.active ? '' : ' (hidden)'}`);
    return { ok: true };
  }

  if (act === 'bar_cat_save') {
    if (!can(user, 'bar_manage')) throw bad('Only a manager or the admin can change the menu.', 403);
    const name = clean(b.name, 40), section = secOf(b.section);
    if (name.length < 2) throw bad('Please enter the category name');
    const r = await sb('bar_cats?on_conflict=section,name', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: { section, name } });
    if (!r.ok) throw bad(STOCK_SETUP, 503);
    await logAction(user, 'bar category added', `${section}: ${name}`);
    return { ok: true };
  }

  if (act === 'bar_cat_rename') {
    if (!can(user, 'bar_manage')) throw bad('Only a manager or the admin can change the menu.', 403);
    const section = secOf(b.section), from = clean(b.from, 40), to = clean(b.to, 40);
    if (to.length < 2) throw bad('Please enter the new category name');
    const q = `section=eq.${section}&category=eq.${encodeURIComponent(from)}`;
    const r = await sb(`bar_items?${q}`, { method: 'PATCH', prefer: 'return=minimal', body: { category: to } });
    if (!r.ok) throw bad(SETUP, 503);
    await sb(`bar_cats?section=eq.${section}&name=eq.${encodeURIComponent(from)}`, { method: 'DELETE', prefer: 'return=minimal' }).catch(() => {});
    await sb('bar_cats?on_conflict=section,name', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: { section, name: to } }).catch(() => {});
    await logAction(user, 'bar category renamed', `${from} -> ${to}`);
    return { ok: true };
  }

  /* ---------- store and bar stock ---------- */
  if (act === 'bar_store_receive') {   // new goods arrive in the store
    needStore(user);
    const n = int(b.qty, 1, 100000, 'Enter how many arrived (1 or more)');
    const m = await mutate(isId(b.item) ? b.item : '', c => ({ store_qty: c.store_qty + n, track: true }));
    await logMove(m.after, 'received', n, 0, b.note, user);
    await logAction(user, 'stock received', `${m.after.name}: +${n} in store`);
    return { ok: true };
  }

  if (act === 'bar_transfer') {   // supervisor moves goods from the store to the bar
    needStore(user);
    const n = int(b.qty, 1, 100000, 'Enter how many to move (1 or more)');
    const m = await mutate(isId(b.item) ? b.item : '', c => {
      if (c.store_qty < n) throw bad(`The store only has ${c.store_qty} ${c.name}.`, 409);
      return { store_qty: c.store_qty - n, bar_qty: c.bar_qty + n, track: true };
    });
    await logMove(m.after, 'transfer', -n, n, b.note, user);
    await logAction(user, 'stock to bar', `${m.after.name}: ${n} from store to bar`);
    return { ok: true };
  }

  if (act === 'bar_return') {   // goods go back from the bar to the store
    needStore(user);
    const n = int(b.qty, 1, 100000, 'Enter how many to return (1 or more)');
    const m = await mutate(isId(b.item) ? b.item : '', c => {
      if (c.bar_qty < n) throw bad(`The bar only has ${c.bar_qty} ${c.name}.`, 409);
      return { store_qty: c.store_qty + n, bar_qty: c.bar_qty - n };
    });
    await logMove(m.after, 'return', n, -n, b.note, user);
    await logAction(user, 'stock back to store', `${m.after.name}: ${n} from bar to store`);
    return { ok: true };
  }

  if (act === 'bar_store_count' || act === 'bar_count') {   // a physical count: set the true number, with a reason
    needStore(user);
    const n = int(b.count, 0, 1000000, 'Enter the number you counted (0 or more)');
    const note = clean(b.note, 120); if (note.length < 3) throw bad('Please give a short reason (for example: monthly count, 2 broken).');
    const field = act === 'bar_count' ? 'bar_qty' : 'store_qty';
    const m = await mutate(isId(b.item) ? b.item : '', () => ({ [field]: n, track: true }));
    const d = n - m.before[field];
    await logMove(m.after, field === 'bar_qty' ? 'bar count' : 'store count', field === 'store_qty' ? d : 0, field === 'bar_qty' ? d : 0, note, user);
    await logAction(user, field === 'bar_qty' ? 'bar stock counted' : 'store stock counted', `${m.after.name}: ${m.before[field]} -> ${n}. ${note}`);
    return { ok: true };
  }

  if (act === 'bar_req_create') {   // the bar asks the supervisor for a refill
    const it = await getItem(b.item); if (!it) throw bad('Item not found', 404);
    const qty = int(b.qty, 1, 10000, 'Enter how many you need (1 or more)');
    const ex = await sb(`bar_requests?select=id&item_id=eq.${it.id}&status=eq.pending&limit=1`);
    if (!ex.ok) throw bad(STOCK_SETUP, 503);
    if (ex.data && ex.data[0]) throw bad(`A refill request for ${it.name} is already waiting for the supervisor.`);
    const r = await sb('bar_requests', { method: 'POST', prefer: 'return=minimal', body: { item_id: it.id, item_name: it.name, qty, note: clean(b.note, 120) || null, requested_by: user.name } });
    if (!r.ok) throw bad(STOCK_SETUP, 503);
    await logAction(user, 'refill requested', `${it.name}: ${qty}`);
    return { ok: true };
  }

  if (act === 'bar_req_resolve') {
    needStore(user);
    const q = await sb(`bar_requests?select=*&id=eq.${isId(b.id) ? b.id : '00000000-0000-0000-0000-000000000000'}&limit=1`);
    const rq = q.ok && q.data && q.data[0]; if (!rq) throw bad('Request not found', 404);
    if (rq.status !== 'pending') throw bad('This request was already ' + rq.status + '.');
    const stamp = { resolved_by: user.name, resolved_at: new Date().toISOString() };
    if (b.decision === 'decline') {
      const r = await sb(`bar_requests?id=eq.${rq.id}&status=eq.pending`, { method: 'PATCH', prefer: 'return=minimal', body: Object.assign({ status: 'declined', response: clean(b.note, 120) || null }, stamp) });
      if (!r.ok) throw bad(STOCK_SETUP, 503);
      await logAction(user, 'refill declined', `${rq.item_name}: ${rq.qty} for ${rq.requested_by}`);
      return { ok: true };
    }
    const n = int(b.qty == null ? rq.qty : b.qty, 1, 100000, 'Enter how many to give (1 or more)');
    const m = await mutate(rq.item_id, c => {
      if (c.store_qty < n) throw bad(`The store only has ${c.store_qty} ${c.name}. Give less, or receive new stock first.`, 409);
      return { store_qty: c.store_qty - n, bar_qty: c.bar_qty + n, track: true };
    });
    await sb(`bar_requests?id=eq.${rq.id}`, { method: 'PATCH', prefer: 'return=minimal', body: Object.assign({ status: 'approved', qty_approved: n }, stamp) });
    await logMove(m.after, 'transfer', -n, n, 'Refill for ' + rq.requested_by, user);
    await logAction(user, 'refill approved', `${rq.item_name}: ${n} to bar for ${rq.requested_by}`);
    return { ok: true };
  }

  if (act === 'bar_moves') {
    needStore(user);
    const r = await sb('stock_moves?select=item_name,kind,store_delta,bar_delta,note,by_name,at&order=at.desc&limit=60');
    if (!r.ok) throw bad(STOCK_SETUP, 503);
    return { moves: r.data };
  }

  throw bad('Unknown action');
}

module.exports = { handle };
