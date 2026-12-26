
const $ = (id) => document.getElementById(id);

const token = () => localStorage.getItem('twiggy_token');

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token() ? { authorization: `Bearer ${token()}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Something went wrong');
  return data;
}

const make = (tag, className, value) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
};

let currentRestaurant = null;

function showMessage(id, message = '') {
  $(id).textContent = message;
}

function showTab(tab) {
  const discover = tab === 'discover';

  $('discover').hidden = !discover;
  $('assistant').hidden = discover;
  $('navDiscover').classList.toggle('active', discover);
  $('navAssistant').classList.toggle('active', !discover);
}

function renderRestaurants(items) {
  const grid = $('restaurants');
  grid.replaceChildren();

  if (!items.length) {
    grid.append(make('p', 'small', 'No matching restaurants found. Try another search.'));
    return;
  }

  for (const restaurant of items) {
    const card = make('article', 'restaurant-card');
    const art = make('div', 'food-art', '🍽️');
    const content = make('div', 'card-content');

    content.append(
      make('h3', '', restaurant.name),
      make('p', 'card-meta', (restaurant.cuisines || []).join(' · ') || 'Restaurant'),
      make('p', 'card-meta', `⭐ ${restaurant.rating ?? 'New'} · ${restaurant.eta_min ?? '--'} min`),
      make('p', 'card-meta', `${restaurant.matching_dish_count ?? 0} matching dishes`)
    );

    if (restaurant.top_dishes?.length) {
      content.append(make('p', 'small',
        `Popular: ${restaurant.top_dishes.slice(0, 2).map(d => d.name).join(', ')}`
      ));
    }

    const bottom = make('div', 'card-bottom');
    bottom.append(make('strong', '', restaurant.is_open ? 'Open now' : 'Currently closed'));

    const button = make('button', '', 'View menu');
    button.type = 'button';
    button.addEventListener('click', () => loadMenu(restaurant.restaurant_id, restaurant.name));

    bottom.append(button);
    content.append(bottom);
    card.append(art, content);
    grid.append(card);
  }
}

async function loadRestaurants() {
  showMessage('discoverError', '');
  $('restaurants').replaceChildren(make('p', 'small', 'Finding restaurants...'));

  try {
    const params = new URLSearchParams({ limit: '50' });
    const cuisine = $('cuisineFilter').value;

    if (cuisine) params.set('cuisine', cuisine);

    const data = await api(`/api/restaurants?${params}`);
    renderRestaurants(data.restaurants || []);
  } catch (error) {
    $('restaurants').replaceChildren();
    showMessage('discoverError', error.message);
  }
}

async function loadMenu(id, name) {
  currentRestaurant = id;
  showMessage('menuError', '');
  $('menuTitle').textContent = name;
  $('menuMeta').textContent = 'Loading menu...';
  $('menuDishes').replaceChildren();
  $('menu').hidden = false;
  $('restaurants').hidden = true;
  $('menu').scrollIntoView({ behavior: 'smooth', block: 'start' });

  try {
    const data = await api(`/api/restaurants/${encodeURIComponent(id)}/menu`);
    $('menuTitle').textContent = data.restaurant?.name || name;
    $('menuMeta').textContent =
      `${data.dishes.length} dishes available · Filtered for your food profile`;

    if (!data.dishes.length) {
      $('menuDishes').append(make('p', 'small', 'No dishes are available for your profile right now.'));
      return;
    }

    for (const dish of data.dishes) {
      const card = make('article', 'dish-card');

      card.append(
        make('div', 'dish-icon', dish.veg ? '🥗' : '🍛'),
        make('h3', '', dish.name),
        make('p', 'dish-description',
          `${dish.cuisine || 'Popular choice'} · ${dish.veg ? 'Vegetarian' : 'Non-vegetarian'} · Spice ${dish.spice_level ?? '-'}`
        ),
        make('p', 'dish-description',
          dish.allergens?.length ? `Contains: ${dish.allergens.join(', ')}` : 'No listed allergens'
        )
      );

      const bottom = make('div', 'dish-bottom');
      bottom.append(make('strong', '', `₹${dish.price}`));

      const button = make('button', '', 'Add to cart');
      button.type = 'button';
      button.dataset.dishId = String(dish.dish_id);
      button.addEventListener('click', () => addDish(dish, button));

      bottom.append(button);
      card.append(bottom);
      $('menuDishes').append(card);
    }

    // Synchronize menu buttons with the current cart after loading the menu.
    const cart = await api('/api/cart');
    syncMenuCartButtons(cart);

  } catch (error) {
    showMessage('menuError', error.message);
  }
}

async function addDish(dish, button) {
  button.disabled = true;
  button.textContent = 'Adding...';

  try {
    const cart = await api('/api/cart/items', {
      dish_id: dish.dish_id,
      quantity: 1,
      mode: 'add'
    });

    renderCart(cart);
  } catch (error) {
    button.textContent = 'Try again';
    showMessage('menuError', error.message);
  } finally {
    button.disabled = false;
  }
}

function syncMenuCartButtons(cart) {
  const cartDishIds = new Set(
    (cart?.items || []).map(item => String(item.dish_id))
  );

  document.querySelectorAll('#menuDishes button[data-dish-id]').forEach(button => {
    const inCart = cartDishIds.has(button.dataset.dishId);
    button.textContent = inCart ? 'Added ✓' : 'Add to cart';
  });
}

function renderCart(cart) {
  // Update menu button labels before any early return.
  syncMenuCartButtons(cart);

  const box = $('cart');
  box.replaceChildren();

  if (!cart?.items?.length) {
    box.textContent = 'Empty';
    return;
  }

  box.append(make('p', 'small', cart.restaurant?.name || 'Your cart'));

  for (const item of cart.items) {
    const line = make('div', 'line cart-item');
    const details = make('div', 'cart-item-details');

    details.append(
      make('strong', '', `${item.quantity} × ${item.name}`),
      make('span', 'small', `₹${item.line_total}`)
    );

    const controls = make('div', 'cart-item-controls');

    const decreaseButton = make('button', 'quiet', '-');
    decreaseButton.type = 'button';
    decreaseButton.title = 'Decrease quantity';

    decreaseButton.addEventListener('click', async () => {
      decreaseButton.disabled = true;

      try {
        const updatedCart = await api('/api/cart/items', {
          dish_id: item.dish_id,
          quantity: item.quantity - 1,
          mode: 'set'
        });
        renderCart(updatedCart);
      } catch (error) {
        decreaseButton.disabled = false;
        showMessage('menuError', error.message);
      }
    });

    const removeButton = make('button', 'quiet', 'Remove');
    removeButton.type = 'button';

    removeButton.addEventListener('click', async () => {
      removeButton.disabled = true;

      try {
        const updatedCart = await api('/api/cart/items', {
          dish_id: item.dish_id,
          quantity: 0,
          mode: 'set'
        });
        renderCart(updatedCart);
      } catch (error) {
        removeButton.disabled = false;
        showMessage('menuError', error.message);
      }
    });

    const increaseButton = make('button', 'quiet', '+');
    increaseButton.type = 'button';
    increaseButton.title = 'Increase quantity';

    increaseButton.addEventListener('click', async () => {
      increaseButton.disabled = true;

      try {
        const updatedCart = await api('/api/cart/items', {
          dish_id: item.dish_id,
          quantity: item.quantity + 1,
          mode: 'set'
        });
        renderCart(updatedCart);
      } catch (error) {
        increaseButton.disabled = false;
        showMessage('menuError', error.message);
      }
    });

    controls.append(increaseButton, decreaseButton, removeButton);
    line.append(details, controls);
    box.append(line);
  }

  const total = make('div', 'line');
  total.append(
    make('strong', '', 'Total'),
    make('strong', '', `₹${cart.total}`)
  );

  const clearButton = make('button', '', 'Clear Cart');
  clearButton.type = 'button';

  clearButton.addEventListener('click', async () => {
    clearButton.disabled = true;

    try {
      const updatedCart = await api('/api/cart', undefined, 'DELETE');
      renderCart(updatedCart);
    } catch (error) {
      clearButton.disabled = false;
      showMessage('menuError', error.message);
    }
  });

  box.append(
    total,
    make('p', 'small', `About ${cart.eta_min} min`),
    clearButton
  );

  if (cart.over_budget) {
    box.append(make('p', 'error', `Above your ₹${cart.budget} budget`));
  }
}

$('navDiscover').addEventListener('click', () => showTab('discover'));
$('navAssistant').addEventListener('click', () => showTab('assistant'));
$('refreshRestaurants').addEventListener('click', loadRestaurants);
$('cuisineFilter').addEventListener('change', loadRestaurants);

$('backToRestaurants').addEventListener('click', () => {
  $('menu').hidden = true;
  $('restaurants').hidden = false;
  currentRestaurant = null;
});

let wasLoggedIn = false;

const observer = new MutationObserver(async () => {
  const loggedIn = !$('app').hidden;

  if (loggedIn && !wasLoggedIn) {
    wasLoggedIn = true;
    $('appNav').hidden = false;
    showTab('discover');

    try {
      const profile = await api('/api/profile');
      $('discoverSubtitle').textContent =
        `Handpicked options in ${profile.city} · ${profile.diet} preferences`;
      await loadRestaurants();
    } catch (error) {
      showMessage('discoverError', error.message);
    }
  }

  if (!loggedIn && wasLoggedIn) {
    wasLoggedIn = false;
    $('appNav').hidden = true;
    $('menu').hidden = true;
    $('restaurants').hidden = false;
    currentRestaurant = null;
  }
});

observer.observe($('app'), { attributes: true, attributeFilter: ['hidden'] });

if (!$('app').hidden) {
  wasLoggedIn = false;
  $('app').hidden = true;
  $('app').hidden = false;
}

document.addEventListener('twiggy:cart', (event) => renderCart(event.detail));
