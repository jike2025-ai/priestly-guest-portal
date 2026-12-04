// Bar point of sale: menu, open tabs, payments. Called from api/walkin.js for every action that starts with "bar_".
// (Vercel Hobby allows 12 API files, so the bar lives in this library instead of a new /api file.)
const { sb, today, bad } = require('./core');
const { logAction, can } = require('./staff');

const clean = (s, n) => String(s || '').replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const SETUP = 'The bar tables have not been created yet. Ask the developer to run supabase/migration-bar.sql in Supabase.';
const METHODS = ['cash', 'transfer', 'pos'];
const isId = s => /^[0-9a-f-]{36}$/.test(String(s || ''));
const sum = lines => lines.reduce((t, l) => t + l.price * l.qty, 0);
const rid = () => Math.random().toString(36).slice(2, 10);
const TAB = 'id,no,label,table_label,status,lines,total,method,tendered,opened_by,opened_at,paid_by,paid_at';

async function getTab(id) {
  if (!isId(id)) throw bad('Tab not found', 404);
  const r = await sb(`bar_tabs?select=${TAB}&id=eq.${id}&limit=1`);
  if (!r.ok) throw bad(SETUP, 503);
  const t = r.data && r.data[0];
  if (!t) throw bad('Tab not found', 404);
  return t;
}
const openOnly = t => { if (t.status !== 'open') throw bad('This tab is already ' + (t.status === 'paid' ? 'paid' : 'closed') + '.'); return t; };
async function saveLines(t, lines) {
  const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=representation', body: { lines, total: sum(lines) } });
  if (!r.ok || !r.data || !r.data[0]) throw bad('Could not save the tab. Please try again.');
  return r.data[0];
}

async function handle(b, user) {
  const act = String(b.action || '');
  if (!can(user, 'bar')) throw bad('Your role cannot use the bar. Ask a manager or the admin.', 403);

  if (act === 'bar_load') {
    const it = await sb('bar_items?select=id,section,category,name,price,active,sold_out,sort&order=sort,name&limit=500');
    if (!it.ok) throw bad(SETUP, 503);
    const tabs = await sb(`bar_tabs?select=${TAB}&status=eq.open&order=opened_at&limit=200`);
    const since = encodeURIComponent(today() + 'T00:00:00+01:00');
    const paid = await sb(`bar_tabs?select=${TAB}&status=eq.paid&paid_at=gte.${since}&order=paid_at.desc&limit=300`);
    const done = paid.ok && Array.isArray(paid.data) ? paid.data : [];
    const by = { cash: 0, transfer: 0, pos: 0 };
    done.forEach(t => { by[t.method] = (by[t.method] || 0) + t.total; });
    return { me: { name: user.name, role: user.role, manage: can(user, 'bar_manage'), supervisor: can(user, 'cancel_any') }, items: it.data || [], tabs: tabs.ok ? tabs.data : [], recent: done.slice(0, 15), summary: { count: done.length, total: done.reduce((t, x) => t + x.total, 0), by } };
  }

  if (act === 'bar_open') {
    const label = clean(b.label, 40); if (label.length < 1) throw bad('Please enter the guest name or seat');
    const r = await sb('bar_tabs', { method: 'POST', prefer: 'return=representation', body: { label, table_label: clean(b.table, 20) || null, opened_by: user.name } });
    if (!r.ok) throw bad(SETUP, 503);
    await logAction(user, 'bar tab opened', label);
    return { tab: r.data[0] };
  }

  if (act === 'bar_add') {
    const t = openOnly(await getTab(b.tab));
    const q = await sb(`bar_items?select=id,section,name,price,active,sold_out&id=eq.${isId(b.item) ? b.item : '00000000-0000-0000-0000-000000000000'}&limit=1`);
    const it = q.ok && q.data && q.data[0];
    if (!it || !it.active) throw bad('That item is not on the menu', 404);
    if (it.sold_out) throw bad(it.name + ' is finished (sold out).');
    const n = Math.min(50, Math.max(1, parseInt(b.qty, 10) || 1));
    const lines = Array.isArray(t.lines) ? t.lines.slice() : [];
    // same item that has not been sent yet: add to its count; otherwise a new line (so a second round prints separately)
    const ex = lines.find(l => l.item === it.id && !l.printed);
    if (ex) ex.qty = Math.min(99, ex.qty + n); else lines.push({ id: rid(), item: it.id, sec: it.section, name: it.name, price: it.price, qty: n, printed: false });
    return { tab: await saveLines(t, lines) };
  }

  if (act === 'bar_qty') {
    const t = openOnly(await getTab(b.tab));
    const lines = Array.isArray(t.lines) ? t.lines.slice() : [];
    const i = lines.findIndex(l => l.id === b.line || (b.item && l.item === b.item && !l.printed)); if (i < 0) throw bad('Line not found', 404);
    const qty = Math.max(0, Math.min(99, parseInt(b.qty, 10) || 0));
    // an item already sent to the bar can only be reduced or removed by a supervisor, so nothing disappears after it was served
    if (lines[i].printed && qty < lines[i].qty && !can(user, 'cancel_any')) throw bad('This item was already sent to the bar. Ask a supervisor to remove it.', 403);
    if (qty === 0) { await logAction(user, 'bar item removed', `${t.label}: ${lines[i].qty} x ${lines[i].name}${lines[i].printed ? ' (was sent)' : ''}`); lines.splice(i, 1); }
    else lines[i].qty = qty;
    return { tab: await saveLines(t, lines) };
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
    const method = METHODS.includes(b.method) ? b.method : ''; if (!method) throw bad('Choose how the guest paid');
    const total = sum(lines);
    let tendered = null;
    if (method === 'cash') { tendered = Math.round(Number(b.tendered) || total); if (tendered < total) throw bad('The cash given is less than the total.'); }
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'paid', total, method, tendered, paid_by: user.name, paid_at: new Date().toISOString(), lines: lines.map(l => Object.assign({}, l, { printed: true })) } });
    if (!r.ok || !r.data || !r.data[0]) throw bad('Could not close the tab. Please try again.');
    await logAction(user, 'bar sale', `#${t.no} ${t.label}: N${total.toLocaleString('en-NG')}, ${method}`);
    return { tab: r.data[0] };
  }

  if (act === 'bar_void') {
    if (!can(user, 'cancel_any')) throw bad('Only a supervisor, manager or the admin can void a tab.', 403);
    const t = openOnly(await getTab(b.tab));
    const reason = clean(b.reason, 120); if (reason.length < 3) throw bad('Please say why the tab is voided');
    const r = await sb(`bar_tabs?id=eq.${t.id}&status=eq.open`, { method: 'PATCH', prefer: 'return=minimal', body: { status: 'void', void_reason: reason } });
    if (!r.ok) throw bad('Could not void the tab.');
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

  if (act === 'bar_item_save') {
    if (!can(user, 'bar_manage')) throw bad('Only a manager or the admin can change the menu.', 403);
    const name = clean(b.name, 60), category = clean(b.category, 40), price = Math.round(Number(b.price));
    const section = b.section === 'Food' ? 'Food' : 'Bar';
    if (name.length < 2) throw bad('Please enter the item name');
    if (category.length < 2) throw bad('Please enter the category');
    if (!(price >= 0 && price <= 5000000)) throw bad('Please enter a valid price');
    const row = { name, category, price, section, active: b.active !== false };
    const r = isId(b.id) ? await sb(`bar_items?id=eq.${b.id}`, { method: 'PATCH', prefer: 'return=minimal', body: row }) : await sb('bar_items', { method: 'POST', prefer: 'return=minimal', body: Object.assign(row, { sort: 9999 }) });
    if (!r.ok) throw bad(SETUP, 503);
    await logAction(user, isId(b.id) ? 'bar menu edited' : 'bar menu item added', `${name}: N${price.toLocaleString('en-NG')}${row.active ? '' : ' (hidden)'}`);
    return { ok: true };
  }

  throw bad('Unknown action');
}

module.exports = { handle };
