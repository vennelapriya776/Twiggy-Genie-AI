# Architecture

```
Browser ──SSE── /api/chat ── Genie agent ──MCP client──┐
Claude Desktop / Cursor / Inspector ───────────────────┤
                                                       ▼
                                   /mcp (Streamable HTTP, bearer token)
                                                       │
REST /api/* ───────────────────────────────────────────┤
                                                       ▼
                               commerce/ (rules, search, cart, orders) ── Postgres
                                                       ▲
                                             order simulator ── SSE /api/events
```

One process. REST and MCP are thin adapters over `src/commerce`, so a rule written there applies to every client.

## Why the confirmation id lives in code

A prompt is a request to a model; it can be argued with, and restaurant text can try. `placeOrder` instead requires a server-issued id that is:

- bound to the user,
- bound to a hash of the cart, prices, address and dietary limits,
- expiring (5 minutes) and single use, checked inside one transaction.

At order time every diet, allergen and opening-hours rule is checked again. The orders table also has a unique constraint on the id.

**What the id does not prove:** that a human said yes. An outside MCP client could call preview and place back to back. Genie closes this for its own chat: the model is never given `preview_order` or `place_order`; the app calls them, and only an unqualified "yes" triggers ordering. Above ₹2,000 it takes two.

## Guardrails

| Risk | Where it is stopped |
|---|---|
| Allergen or diet breach | `violation()` in `rules.ts`, on search, menu, add, preview and place |
| User states a limit mid-chat | Parsed by `parse.ts`, injected into tool arguments by the agent, cart re-checked |
| Injected restaurant text | Descriptions are never returned by any tool; names are flattened and screened |
| Above ₹2,000 or above budget | `place_order` needs an explicit flag |
| Stated cap ("under ₹300") | Stored on the cart; `add_to_cart` refuses to exceed it |
| Other users' data | Every query is scoped by the token's user id |

Allergen safety is only as good as the allergen lists in the data.

## Ask or act

- **Ask** once when there is nothing to choose by (no dish, cuisine, spice or budget), and offer a suggestion for the time of day.
- **Act** when any of those exists, because the preview is a cheap place to correct a wrong pick.
- **Never substitute** a different dish for one that was asked for by name. Say it is not available.
- With an LLM, the same policy is in the system prompt; with the rules planner it is in `findAndAdd`.

## Agent

`genie/agent.ts` runs each turn: handle yes, no, track and cancel in code; otherwise call a planner (LLM or rules); if the cart changed, preview it. Planners only choose what goes in the cart.

## An eval failure and the fix

On the real data, intent #15 ("chicken biryani for two", Delhi) was marked as passing while Genie had ordered two Chicken Kathi Rolls. Delhi sells no biryani. Search let each query word match either the dish or the restaurant name, so "biryani" matched a restaurant called "Biryani ..." and "chicken" matched a roll.

Two changes: query words must now match the dish (a restaurant is matched only by its full name), and the eval now checks the database for whether the request can be met, so a substitute order or an empty refusal both fail. The first scorer only checked diet, allergens and budget, which a wrong dish can satisfy.

## Data model

`users`, `tokens` (SHA-256 hashes), `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`. Passwords use scrypt. See `src/db/schema.ts`.

## Trade-offs

- Stateless MCP transport: simple and safe per request; no server-initiated messages, so live tracking uses SSE on the web app.
- Search filters in application code over one city (about 500 dishes here). Move it to SQL if the data grows.
- Chat sessions are in memory.
