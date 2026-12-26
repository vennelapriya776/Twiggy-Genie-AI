# Twiggy Genie

A food-delivery commerce API, a remote MCP server, and Genie, a web ordering agent that uses the same MCP tools. TypeScript, Express, Postgres (or embedded PGlite), official MCP SDK.

`data/` holds the official Twiggy Genie dataset (v1). Step-by-step test commands are in [TESTING.md](TESTING.md).

Twiggy Genie enables natural-language food discovery and ordering through a web-based AI assistant.
It combines a commerce API, authenticated remote MCP tools, and an LLM-powered agent.
Built with dietary and allergen safeguards, budget checks, order previews, and user-specific data isolation.

## Run

Needs Node 22 or later.

```bash
npm ci
npm start          # loads .env if present; http://localhost:3000, MCP at /mcp
npm run typecheck
npm test
npm run evals
```

No configuration is needed for local testing. To use an LLM and a hosted database, copy `.env.example` to `.env` and fill in the values. `npm start` automatically loads `.env` on Node 22.9+.

Without `LLM_API_KEY`, Genie uses a keyword planner. It handles the flows in the brief but understands far less free-form language than an LLM, so set a key for demos.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Each call creates a new user and returns `{"token": "..."}` (valid 30 days). `diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Signing up or logging in (`/api/auth/signup`, `/api/auth/login`) returns the same kind of token.

## Connect an MCP client

MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

Claude Desktop (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "https://YOUR_HOST/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer YOUR_TOKEN" } } } }
```

MCP Inspector is the only one of these that has been run against this server.

## MCP tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Filters: query, cuisine, veg, price, rating, ETA, spice. Returns only dishes safe for the user |
| `get_menu` | One restaurant's safe dishes |
| `add_to_cart` | `mode: "set"` with quantity 0 removes; one restaurant per cart |
| `view_cart` | Current cart |
| `preview_order` | Checks the cart and returns a `confirmation_id` (5 minutes, single use) |
| `place_order` | Needs that id; extra flags above ₹2,000 or above budget |
| `track_order`, `cancel_order` | Status; cancel before cooking starts |
| `order_history` | Past orders, for "my usual" |

## REST API

Bearer token on everything except signup, login, eval token and health.

`GET/PUT /api/profile` · `GET /api/restaurants` · `GET /api/restaurants/:id/menu` · `GET/DELETE /api/cart` · `POST /api/cart/items` · `POST /api/orders/preview` · `POST /api/orders` · `GET /api/orders[/:id]` · `POST /api/orders/:id/cancel` · `GET /api/events` (order updates, SSE) · `POST /api/chat` (agent, SSE)

## Eval results

The 40 official intents (`evals/intents.json`), run on 25 Dec 2026 with the **rules planner, no LLM**, with the clock fixed at 13:00.

| Metric | Value |
|---|---|
| Task success | 40/40 |
| Constraint violations | 0 |
| Orders placed | 17 |
| Correct no-match responses | 17 |
| Clarifying questions or declines | 6 |
| Avg tool calls per task | 4.8 |
| Latency per task, median / p95 | 38 ms / 64 ms (local) |
| LLM tokens (in / out) | 0 / 0 |
| LLM cost | $0 (no LLM) |

All 40 cases passed. The 17 no-match cases correctly returned no order because the requested dish, restaurant or city combination was unavailable or conflicted with constraints. The remaining cases resulted in 17 orders and 6 clarifying questions or declines.

The evaluation uses the rules planner, not the LLM. The LLM path has been tested separately against a scripted fake model; the 40/40 score must not be interpreted as an LLM benchmark.
## Features

Mandatory M1–M6, streaming with a tool-call trace (G1), "my usual" from order history (G2), live order updates over SSE (G3). Bonus: Hinglish phrases, voice input and spoken replies (browser speech APIs, depends on the browser, not tested with a microphone), and a time-of-day suggestion when Genie asks what you want. Group orders are not built.

## Data handling

- Ids are kept as supplied. Dish cuisine is not in the dataset, so it is derived from the dish name (`src/commerce/seed.ts`).
- Fish dishes list no allergen, so `fish` is added from the name.
- Both `is_open: false` and `open_hours` (Asia/Kolkata) block orders. Set `ENFORCE_OPEN_HOURS=false` to use `is_open` only, or `APP_CLOCK=13:00` to freeze the time for testing.
- "Spicy" means spice level 3 or more.

## Live Demo

**Web application:** https://twiggy-genie-ai-n2y8.onrender.com

The application is deployed on Render. The frontend, backend API, remote MCP service, and PostgreSQL database are hosted components of the deployed system.

## Deploy

To reproduce the deployment:

1. Create a PostgreSQL database.
2. Configure the backend API and remote MCP service.
3. Configure the frontend to use the deployed API.
4. Set the required database and LLM environment variables.
5. Verify the health endpoint, authentication, restaurant discovery, cart, checkout preview, and MCP connectivity.

For local development, follow the steps in the Run section above.

The application uses persistent PostgreSQL storage in production. Run a single backend instance because chat sessions and order events are held in memory.
## Known limits

- Delivery location is the city centre unless `lat` and `lng` are sent with the profile.
- Prices have no delivery fee or tax.
- ETA assumes 20 km/h in a straight line.
- The eval token endpoint is open (the brief requires it); it is rate limited per IP.
