'use strict';
// Gym membership card: a designed image (PNG) made on the server, sent by email and shown to the front desk.
const path = require('path');
const FONTS = ['Poppins-Regular.ttf', 'Poppins-Medium.ttf', 'Poppins-Bold.ttf', 'Lora-Variable.ttf'].map(f => path.join(__dirname, '..', 'fonts', f));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const memberNo = n => 'PAG-' + String(n || 0).padStart(5, '0');
const PLAN = { week: 'WEEKLY MEMBER', month: 'MONTHLY MEMBER', day: 'DAY PASS' };
const nice = d => { const [y, m, dd] = String(d).split('-').map(Number); return `${dd} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}`; };

// m: { name, plan, start_on, end_on, no }
function cardSvg(m) {
  const name = String(m.name || '').trim().replace(/\s+/g, ' ').toUpperCase().slice(0, 34);
  const fs = name.length <= 16 ? 92 : name.length <= 22 ? 76 : name.length <= 28 ? 62 : 52;
  const plan = PLAN[m.plan] || 'MEMBER';
  const pw = 80 + plan.length * 22;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#171822"/><stop offset="0.55" stop-color="#0d0e14"/><stop offset="1" stop-color="#1b1620"/></linearGradient>
<linearGradient id="gold" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#b8922a"/><stop offset="0.5" stop-color="#ffe088"/><stop offset="1" stop-color="#d4af37"/></linearGradient>
<radialGradient id="glow" cx="0.85" cy="0.1" r="0.7"><stop offset="0" stop-color="#d4af37" stop-opacity="0.22"/><stop offset="1" stop-color="#d4af37" stop-opacity="0"/></radialGradient>
<clipPath id="r"><rect width="1600" height="1000" rx="56"/></clipPath>
</defs>
<g clip-path="url(#r)">
<rect width="1600" height="1000" fill="url(#bg)"/><rect width="1600" height="1000" fill="url(#glow)"/>
<g stroke="#d4af37" stroke-opacity="0.06" stroke-width="2">${Array.from({ length: 22 }, (_, i) => `<line x1="${-400 + i * 120}" y1="1000" x2="${200 + i * 120}" y2="0"/>`).join('')}</g>
<rect x="0" y="0" width="22" height="1000" fill="#b71f28"/>
<g transform="translate(930 235) rotate(-12) scale(0.95)" opacity="0.13" fill="none" stroke="#ffe088" stroke-width="14" stroke-linecap="round">
<line x1="40" y1="150" x2="520" y2="150"/><rect x="0" y="70" width="40" height="160" rx="12"/><rect x="-50" y="100" width="36" height="100" rx="10"/><rect x="520" y="70" width="40" height="160" rx="12"/><rect x="574" y="100" width="36" height="100" rx="10"/>
</g>
</g>
<rect x="28" y="28" width="1544" height="944" rx="40" fill="none" stroke="url(#gold)" stroke-width="3" stroke-opacity="0.85"/>
<text x="110" y="150" font-family="Lora" font-size="54" font-weight="700" fill="url(#gold)" letter-spacing="4">PRIESTLY APARTMENTS</text>
<text x="112" y="204" font-family="Poppins" font-size="26" font-weight="500" fill="#a6a7b7" letter-spacing="10">AWKA  ·  GYM &amp; FITNESS</text>
<rect x="${1490 - pw}" y="100" width="${pw}" height="78" rx="39" fill="url(#gold)"/>
<text x="${1490 - pw / 2}" y="152" font-family="Poppins" font-size="30" font-weight="700" fill="#14151d" text-anchor="middle" letter-spacing="3">${esc(plan)}</text>
<text x="112" y="410" font-family="Poppins" font-size="24" font-weight="500" fill="#d4af37" letter-spacing="9">MEMBER</text>
<text x="108" y="${410 + fs + 16}" font-family="Lora" font-size="${fs}" font-weight="700" fill="#f1f0f9" letter-spacing="2">${esc(name)}</text>
<line x1="112" y1="640" x2="1488" y2="640" stroke="#d4af37" stroke-opacity="0.35" stroke-width="2"/>
<g font-family="Poppins">
<text x="112" y="706" font-size="22" font-weight="500" fill="#a6a7b7" letter-spacing="6">MEMBERSHIP NO.</text>
<text x="112" y="768" font-size="44" font-weight="700" fill="#ffe088">${esc(memberNo(m.no))}</text>
<text x="640" y="706" font-size="22" font-weight="500" fill="#a6a7b7" letter-spacing="6">VALID FROM</text>
<text x="640" y="768" font-size="44" font-weight="700" fill="#f1f0f9">${esc(nice(m.start_on))}</text>
<text x="1060" y="706" font-size="22" font-weight="500" fill="#a6a7b7" letter-spacing="6">VALID UNTIL</text>
<text x="1060" y="768" font-size="44" font-weight="700" fill="#f1f0f9">${esc(nice(m.end_on))}</text>
<text x="112" y="896" font-size="22" font-weight="400" fill="#a6a7b7">Show this card at the gym. Not transferable.</text>
<text x="1488" y="896" font-size="22" font-weight="500" fill="#d4af37" text-anchor="end">www.priestlyapartments.com</text>
</g>
</svg>`;
}

// Returns a PNG Buffer. Throws if the renderer is not installed.
function cardPng(m) {
  const { Resvg } = require('@resvg/resvg-js');
  const r = new Resvg(cardSvg(m), { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'Poppins' }, fitTo: { mode: 'width', value: 1600 } });
  return r.render().asPng();
}

function cardEmailHtml(m, cid) {
  const first = esc(String(m.name || '').trim().split(' ')[0] || 'there');
  const plan = m.plan === 'month' ? 'monthly' : 'weekly';
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:auto;color:#1e2433">
<h2 style="margin:0 0 6px;font-family:Georgia,serif">Welcome to the Priestly Apartments Gym, ${first}!</h2>
<p style="margin:0 0 14px;color:#444">Your <b>${plan} membership</b> is confirmed. Here is your membership card. You can save the image to your phone as proof of your membership.</p>
<img src="cid:${cid}" alt="Your Priestly Apartments Gym membership card" style="width:100%;max-width:640px;border-radius:18px;display:block;margin:0 0 14px">
<table style="border-collapse:collapse;width:100%;font-size:14px">
<tr><td style="padding:6px 0;color:#666">Membership no.</td><td style="padding:6px 0;text-align:right"><b>${esc(memberNo(m.no))}</b></td></tr>
<tr><td style="padding:6px 0;color:#666">Plan</td><td style="padding:6px 0;text-align:right"><b>${plan === 'monthly' ? 'Monthly' : 'Weekly'}</b></td></tr>
<tr><td style="padding:6px 0;color:#666">Valid from</td><td style="padding:6px 0;text-align:right"><b>${esc(nice(m.start_on))}</b></td></tr>
<tr><td style="padding:6px 0;color:#666">Valid until</td><td style="padding:6px 0;text-align:right"><b>${esc(nice(m.end_on))}</b></td></tr></table>
<p style="color:#444;margin-top:14px">To download the card, press and hold the image, or open the attached file. Please show it at the gym when you come.</p>
<p style="color:#888;font-size:12px;margin-top:18px">Priestly Apartments, Awka · www.priestlyapartments.com</p></div>`;
}

module.exports = { cardSvg, cardPng, cardEmailHtml, memberNo, nice };
