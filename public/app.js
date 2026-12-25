const $ = (id) => document.getElementById(id);
const store = { get: () => { try { return localStorage.getItem('twiggy_token'); } catch { return null; } }, set: (v) => { try { v ? localStorage.setItem('twiggy_token', v) : localStorage.removeItem('twiggy_token'); } catch {} } };
let token = store.get();
let resetNext = false;
let events;

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const scroll = () => { $('log').scrollTop = $('log').scrollHeight; };
const headers = () => ({ 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) });
async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(path, { method, headers: headers(), body: body && JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.message), { status: res.status });
  return data;
}
/** Server-sent events over fetch, so the bearer token stays in a header. */
async function stream(path, body, onData, signal) {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: headers(), body: body && JSON.stringify(body), signal });
  if (!res.ok) throw new Error((await res.json()).message);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const parts = (buffer += value).split('\n\n');
    buffer = parts.pop();
    for (const p of parts) if (p.startsWith('data: ')) onData(JSON.parse(p.slice(6)));
  }
}

function renderCart(cart) {
  const box = $('cart');
  box.replaceChildren();
  if (!cart.items.length) return void (box.textContent = 'Empty');
  box.append(el('div', 'small', cart.restaurant.name));
  for (const i of cart.items) {
    const line = el('div', 'line');
    line.append(el('span', '', `${i.quantity} × ${i.name}`), el('span', '', `₹${i.line_total}`));
    box.append(line);
  }
  const total = el('div', 'line');
  total.append(el('strong', '', 'Total'), el('strong', '', `₹${cart.total}`));
  box.append(total, el('div', 'small', `About ${cart.eta_min} min`));
  if (cart.over_budget) box.append(el('div', 'error', `Above your ₹${cart.budget} budget`));
}

const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
function renderOrder(o) {
  const list = el('ul', 'steps');
  const at = STEPS.indexOf(o.status);
  if (o.status === 'CANCELLED') list.append(el('li', 'done', 'Cancelled'));
  else STEPS.forEach((s, i) => list.append(el('li', i <= at ? 'done' : '', `${i <= at ? '●' : '○'} ${s.replaceAll('_', ' ').toLowerCase()}`)));
  $('order').replaceChildren(el('div', 'small', `${o.order_id} · ${o.restaurant} · ₹${o.total}`), list);
}

function say(cls, text) { const n = el('div', `msg ${cls}`, text); $('log').append(n); scroll(); return n; }

async function send(message) {
  say('user', message);
  $('chips').hidden = true;
  const buttons = document.querySelectorAll('#composer button, #chips button');
  buttons.forEach((b) => (b.disabled = true));
  let bubble, reply = '';
  try {
    await stream('/api/chat', { message, reset: resetNext }, (e) => {
      if (e.type === 'tool') {
        const d = el('details', `tool${e.ok ? '' : ' failed'}`);
        d.append(el('summary', '', `${e.ok ? '✓' : '✗'} ${e.name}: ${e.summary} (${e.ms} ms)`), el('pre', '', JSON.stringify(e.args, null, 1)));
        $('log').append(d);
        bubble = null;
      } else if (e.type === 'text') {
        bubble ??= say('bot', '');
        bubble.textContent = (bubble.textContent + e.delta).trimStart();
        reply += e.delta;
      } else if (e.type === 'cart') renderCart(e.cart);
      scroll();
    });
    resetNext = false;
    if ($('speak').checked && reply && 'speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(reply.replace(/[•⚠️]/g, '')));
  } catch (err) {
    say('bot', err.message);
  }
  buttons.forEach((b) => (b.disabled = false));
  $('message').focus();
}

/** Pushes order status changes into the chat. Reconnects if the stream drops. */
async function watchOrders() {
  events?.abort();
  const mine = (events = new AbortController());
  while (!mine.signal.aborted) {
    try {
      await stream('/api/events', null, (o) => { renderOrder(o); say('bot', `Order ${o.order_id} is now ${o.status.replaceAll('_', ' ').toLowerCase()}.`); }, mine.signal);
    } catch {}
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function enter() {
  try {
    const me = await api('/api/profile');
    $('profileLine').textContent = `${me.city} · ${me.diet} · avoids ${me.allergens.join(', ') || 'nothing'} · ₹${me.budget}`;
    $('auth').hidden = true; $('app').hidden = false; $('who').hidden = false;
    renderCart(await api('/api/cart'));
    const { orders } = await api('/api/orders');
    if (orders[0]) renderOrder(orders[0]);
    watchOrders();
  } catch {
    leave();
  }
}
function leave() {
  token = null; store.set(null); events?.abort();
  $('log').replaceChildren(); $('order').textContent = 'None yet';
  $('auth').hidden = false; $('app').hidden = true; $('who').hidden = true;
  $('saveProfile').hidden = true;
  $('auth').querySelectorAll('[name=mode], [name=email], [name=password]').forEach((n) => { (n.closest('label') ?? n).hidden = false; n.disabled = false; });
}

const profileFrom = (form) => {
  const f = Object.fromEntries(new FormData(form));
  return { ...f, budget: Number(f.budget) || 500, address: f.address || undefined, allergens: (f.allergens || '').split(',').map((s) => s.trim()).filter(Boolean) };
};
$('auth').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('authError').textContent = '';
  const mode = e.submitter?.value ?? 'login';
  try {
    const data = profileFrom(e.target);
    token = (await api(`/api/auth/${mode}`, mode === 'login' ? { email: data.email, password: data.password } : data)).token;
    store.set(token);
    await enter();
  } catch (err) { $('authError').textContent = err.message; }
});
$('editProfile').onclick = async () => {
  const me = await api('/api/profile');
  const form = $('auth');
  for (const k of ['city', 'address', 'diet', 'budget']) form.elements[k].value = me[k];
  form.elements.allergens.value = me.allergens.join(', ');
  form.querySelectorAll('[name=mode], [name=email], [name=password]').forEach((n) => { (n.closest('label') ?? n).hidden = true; n.disabled = true; });
  $('saveProfile').hidden = false; form.hidden = false; $('app').hidden = true;
};
$('saveProfile').onclick = async () => {
  try {
    await api('/api/profile', profileFrom($('auth')), 'PUT');
    $('auth').querySelectorAll('[name=mode], [name=email], [name=password]').forEach((n) => { (n.closest('label') ?? n).hidden = false; n.disabled = false; });
    $('saveProfile').hidden = true; resetNext = true;
    await enter();
  } catch (err) { $('authError').textContent = err.message; }
};
$('logout').onclick = leave;
$('newChat').onclick = () => { $('log').replaceChildren(); $('chips').hidden = false; resetNext = true; };
$('composer').addEventListener('submit', (e) => { e.preventDefault(); const m = $('message').value.trim(); if (m) { $('message').value = ''; send(m); } });
$('chips').addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') send(e.target.textContent); });

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Speech) $('mic').hidden = true;
else $('mic').onclick = () => {
  const rec = new Speech();
  rec.lang = 'en-IN';
  rec.onresult = (e) => send(e.results[0][0].transcript);
  rec.onend = () => ($('mic').textContent = '🎤');
  $('mic').textContent = '●';
  rec.start();
};

token ? enter() : leave();
