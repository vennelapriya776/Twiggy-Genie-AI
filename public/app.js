const $ = (id) => document.getElementById(id);
const store = {
  get: () => {
    try { return localStorage.getItem('twiggy_token'); }
    catch { return null; }
  },
  set: (v) => {
    try {
      v ? localStorage.setItem('twiggy_token', v) : localStorage.removeItem('twiggy_token');
    } catch {}
  }
};

let token = store.get();
let resetNext = false;
let events;

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const scroll = () => {
  $('log').scrollTop = $('log').scrollHeight;
};

const headers = () => ({
  'content-type': 'application/json',
  ...(token ? { authorization: `Bearer ${token}` } : {})
});

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(path, {
    method,
    headers: headers(),
    body: body && JSON.stringify(body)
  });

  const data = await res.json();

  if (!res.ok) {
    throw Object.assign(new Error(data.message || data.detail || 'Request failed'), {
      status: res.status
    });
  }

  return data;
}

/** Send cart updates to the enhanced cart renderer in discover.js. */
function renderCart(cart) {
  document.dispatchEvent(new CustomEvent('twiggy:cart', {
    detail: cart
  }));
}

/** Server-sent events over fetch, so the bearer token stays in a header. */
async function stream(path, body, onData, signal) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: headers(),
    body: body && JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const error = await res.json();
    throw new Error(error.message || error.detail || 'Stream failed');
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';

  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;

    const parts = (buffer += value).split('\n\n');
    buffer = parts.pop();

    for (const part of parts) {
      if (part.startsWith('data: ')) {
        onData(JSON.parse(part.slice(6)));
      }
    }
  }
}

const STEPS = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED'
];

function renderOrder(order) {
  const list = el('ul', 'steps');
  const at = STEPS.indexOf(order.status);

  if (order.status === 'CANCELLED') {
    list.append(el('li', 'done', 'Cancelled'));
  } else {
    STEPS.forEach((step, index) => {
      list.append(el(
        'li',
        index <= at ? 'done' : '',
        `${index <= at ? '\u25CF' : '\u25CB'} ${step.replaceAll('_', ' ').toLowerCase()}`
      ));
    });
  }

  $('order').replaceChildren(
    el('div', 'small',
      `${order.order_id} · ${order.restaurant} · \u20B9${order.total}`
    ),
    list
  );
}

function say(cls, text) {
  const node = el('div', `msg ${cls}`, text);
  $('log').append(node);
  scroll();
  return node;
}

async function send(message) {
  say('user', message);
  $('chips').hidden = true;

  const buttons = document.querySelectorAll('#composer button, #chips button');
  buttons.forEach((button) => {
    button.disabled = true;
  });

  let bubble;
  let reply = '';

  try {
    await stream('/api/chat', {
      message,
      reset: resetNext
    }, (event) => {
      if (event.type === 'tool') {
        const details = el('details', `tool${event.ok ? '' : ' failed'}`);

        details.append(
          el(
            'summary',
            '',
            `${event.ok ? '\u2713' : '\u2717'} ${event.name}: ${event.summary} (${event.ms} ms)`
          ),
          el('pre', '', JSON.stringify(event.args, null, 1))
        );

        $('log').append(details);
        bubble = null;
      } else if (event.type === 'text') {
        bubble ??= say('bot', '');
        bubble.textContent = (bubble.textContent + event.delta).trimStart();
        reply += event.delta;
      } else if (event.type === 'cart') {
        renderCart(event.cart);
      }

      scroll();
    });

    resetNext = false;

    if ($('speak').checked && reply && 'speechSynthesis' in window) {
      speechSynthesis.speak(
        new SpeechSynthesisUtterance(reply.replace(/[\u2022\u26A0\uFE0F]/g, ''))
      );
    }
  } catch (error) {
    say('bot', error.message);
  }

  buttons.forEach((button) => {
    button.disabled = false;
  });

  $('message').focus();
}

/** Pushes order status changes into the chat. Reconnects if the stream drops. */
async function watchOrders() {
  events?.abort();
  const mine = (events = new AbortController());

  while (!mine.signal.aborted) {
    try {
      await stream('/api/events', null, (order) => {
        renderOrder(order);
        say(
          'bot',
          `Order ${order.order_id} is now ${order.status.replaceAll('_', ' ').toLowerCase()}.`
        );
      }, mine.signal);
    } catch {}

    if (!mine.signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

async function enter() {
  try {
    const me = await api('/api/profile');

    $('profileLine').textContent =
      `${me.city} · ${me.diet} · avoids ${me.allergens.join(', ') || 'nothing'} · \u20B9${me.budget}`;

    $('auth').hidden = true;
    $('app').hidden = false;
    $('who').hidden = false;

    renderCart(await api('/api/cart'));

    const { orders } = await api('/api/orders');
    if (orders[0]) renderOrder(orders[0]);

    watchOrders();
  } catch {
    leave();
  }
}

function leave() {
  token = null;
  store.set(null);
  events?.abort();

  $('log').replaceChildren();
  $('order').textContent = 'None yet';

  $('auth').hidden = false;
  $('app').hidden = true;
  $('who').hidden = true;
  $('saveProfile').hidden = true;

  $('auth').querySelectorAll(
    '[name=mode], [name=email], [name=password]'
  ).forEach((node) => {
    (node.closest('label') ?? node).hidden = false;
    node.disabled = false;
  });
}

const profileFrom = (form) => {
  const fields = Object.fromEntries(new FormData(form));

  return {
    ...fields,
    budget: Number(fields.budget) || 500,
    address: fields.address || undefined,
    allergens: (fields.allergens || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  };
};

$('auth').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('authError').textContent = '';

  const mode = event.submitter?.value ?? 'login';

  try {
    const data = profileFrom(event.target);

    token = (await api(
      `/api/auth/${mode}`,
      mode === 'login'
        ? { email: data.email, password: data.password }
        : data
    )).token;

    store.set(token);
    await enter();
  } catch (error) {
    $('authError').textContent = error.message;
  }
});

$('editProfile').onclick = async () => {
  const me = await api('/api/profile');
  const form = $('auth');

  form.elements.budget.value = me.budget;

  for (const key of ['city', 'address', 'diet']) {
    form.elements[key].value = me[key];
  }

  form.elements.allergens.value = me.allergens.join(', ');

  form.querySelectorAll(
    '[name=mode], [name=email], [name=password]'
  ).forEach((node) => {
    (node.closest('label') ?? node).hidden = true;
    node.disabled = true;
  });

  $('saveProfile').hidden = false;
  form.hidden = false;
  $('app').hidden = true;
};

$('saveProfile').onclick = async () => {
  try {
    await api('/api/profile', profileFrom($('auth')), 'PUT');

    $('auth').querySelectorAll(
      '[name=mode], [name=email], [name=password]'
    ).forEach((node) => {
      (node.closest('label') ?? node).hidden = false;
      node.disabled = false;
    });

    $('saveProfile').hidden = true;
    resetNext = true;
    await enter();
  } catch (error) {
    $('authError').textContent = error.message;
  }
};

$('logout').onclick = leave;

$('newChat').onclick = () => {
  $('log').replaceChildren();
  $('chips').hidden = false;
  resetNext = true;
};

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();

  const message = $('message').value.trim();

  if (message) {
    $('message').value = '';
    send(message);
  }
});

$('chips').addEventListener('click', (event) => {
  if (event.target.tagName === 'BUTTON') {
    send(event.target.textContent);
  }
});

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;

if (!Speech) {
  $('mic').hidden = true;
} else {
  $('mic').onclick = () => {
    const recognition = new Speech();
    recognition.lang = 'en-IN';

    recognition.onresult = (event) => {
      send(event.results[0][0].transcript);
    };

    recognition.onend = () => {
      $('mic').textContent = '\uD83C\uDFA4';
    };

    $('mic').textContent = '\u25CF';
    recognition.start();
  };
}

token ? enter() : leave();
