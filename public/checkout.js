const $ = (id) => document.getElementById(id);

const token = () => localStorage.getItem('twiggy_token');

async function api(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      ...(token() ? { authorization: `Bearer ${token()}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.message || data.detail || 'Checkout failed');
  return data;
}

const make = (tag, className, value) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
};

let preview = null;
let busy = false;

function showError(container, message) {
  container.append(make('p', 'error', message));
}

function hasCartItems() {
  const box = $('cart');
  if (!box) return false;

  return [...box.querySelectorAll('.line')]
    .some(line => /\bTotal\b/i.test(line.textContent))
    || (/\bTotal\b/i.test(box.textContent) && !/\bEmpty\b/i.test(box.textContent));
}

function addProceedButton() {
  const box = $('cart');
  if (!box || box.querySelector('#proceedCheckout')) return;

  const button = make('button', '', 'Proceed to Checkout');
  button.id = 'proceedCheckout';
  button.type = 'button';
  button.addEventListener('click', startCheckout);
  box.append(button);
}

function renderOrder(order) {
  const steps = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const list = make('ul', 'steps');
  const at = steps.indexOf(order.status);

  if (order.status === 'CANCELLED') {
    list.append(make('li', 'done', 'Cancelled'));
  } else {
    steps.forEach((step, index) => {
      list.append(make(
        'li',
        index <= at ? 'done' : '',
        `${index <= at ? '●' : '○'} ${step.replaceAll('_', ' ').toLowerCase()}`
      ));
    });
  }

  $('order').replaceChildren(
    make('div', 'small', `${order.order_id} · ${order.restaurant} · ₹${order.total}`),
    list
  );
}

function renderPreview(container, data) {
  preview = data;

  const panel = make('section', 'checkout-preview');
  panel.append(make('h3', '', 'Review your order'));

  panel.append(
    make('p', 'small', `Restaurant: ${data.cart.restaurant?.name || 'Restaurant'}`)
  );

  for (const item of data.cart.items || []) {
    const line = make('div', 'line');
    line.append(
      make('span', '', `${item.quantity} × ${item.name}`),
      make('span', '', `₹${item.line_total}`)
    );
    panel.append(line);
  }

  const total = make('div', 'line');
  total.append(
    make('strong', '', 'Total'),
    make('strong', '', `₹${data.cart.total}`)
  );
  panel.append(total);

  panel.append(
    make('p', 'small', `Estimated delivery: ${data.cart.eta_min} min`),
    make('p', 'small', `Delivery address: ${data.delivery_address || 'Not provided'}`)
  );

  if (data.requires_high_value_confirmation) {
    const label = make('label', 'checkout-ack');
    const checkbox = make('input');
    checkbox.type = 'checkbox';
    checkbox.id = 'checkoutHighValue';
    label.append(checkbox, document.createTextNode(
      ' I understand this is a high-value order and approve the amount.'
    ));
    panel.append(label);
  }

  if (data.requires_over_budget_confirmation) {
    const label = make('label', 'checkout-ack');
    const checkbox = make('input');
    checkbox.type = 'checkbox';
    checkbox.id = 'checkoutOverBudget';
    label.append(checkbox, document.createTextNode(
      ' I understand this order exceeds my budget and want to continue.'
    ));
    panel.append(label);
  }

  const confirm = make('button', '', 'Confirm and Place Order');
  confirm.type = 'button';
  confirm.addEventListener('click', placeOrder);
  panel.append(confirm);

  const cancel = make('button', 'quiet', 'Cancel Checkout');
  cancel.type = 'button';
  cancel.addEventListener('click', closePreview);
  panel.append(cancel);

  container.append(panel);
}

function closePreview() {
  preview = null;
  $('checkoutControls')?.remove();
  addProceedButton();
}

async function startCheckout() {
  if (busy) return;

  busy = true;
  const box = $('cart');
  const button = $('proceedCheckout');
  if (button) {
    button.disabled = true;
    button.textContent = 'Preparing checkout...';
  }

  try {
    const data = await api('/api/orders/preview', {});
    button?.remove();

    const controls = make('div');
    controls.id = 'checkoutControls';
    renderPreview(controls, data);
    box.append(controls);
  } catch (error) {
    showError(box, error.message);
    if (button) {
      button.disabled = false;
      button.textContent = 'Proceed to Checkout';
    }
  } finally {
    busy = false;
  }
}

async function placeOrder() {
  if (busy || !preview) return;

  const highRequired = preview.requires_high_value_confirmation;
  const budgetRequired = preview.requires_over_budget_confirmation;

  if (highRequired && !$('checkoutHighValue')?.checked) {
    alert('Please explicitly approve the high-value amount.');
    return;
  }

  if (budgetRequired && !$('checkoutOverBudget')?.checked) {
    alert('Please explicitly approve exceeding your budget.');
    return;
  }

  const panel = $('checkoutControls');
  const button = panel?.querySelector('button');
  if (button) {
    button.disabled = true;
    button.textContent = 'Placing order...';
  }

  busy = true;

  try {
    const order = await api('/api/orders', {
      confirmation_id: preview.confirmation_id,
      confirm_high_value: highRequired ? true : false,
      confirm_over_budget: budgetRequired ? true : false
    });

    preview = null;
    renderOrder(order);
    $('cart').replaceChildren(
      make('p', 'small', 'Order placed. Your cart is now empty.')
    );
    $('order').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    preview = null;
    $('cart').replaceChildren(make('p', 'error', error.message));

    const retry = make('button', '', 'Refresh Cart');
    retry.type = 'button';
    retry.addEventListener('click', async () => {
      try {
        const cart = await api('/api/cart');
        $('cart').replaceChildren();
        if (cart.items?.length) {
          addProceedButton();
        } else {
          $('cart').append(make('p', 'small', 'Your cart is empty.'));
        }
      } catch (e) {
        showError($('cart'), e.message);
      }
    });
    $('cart').append(retry);
  } finally {
    busy = false;
  }
}

const cart = $('cart');

if (cart) {
  const observer = new MutationObserver(() => {
    if ($('checkoutControls')) return;
    if (hasCartItems()) addProceedButton();
  });

  observer.observe(cart, { childList: true });

  if (!$('app').hidden) {
    api('/api/cart')
      .then(data => {
        if (data.items?.length) addProceedButton();
      })
      .catch(() => {});
  }
}
