# How to test

Commands are for macOS, Linux or Git Bash on Windows. Needs Node 22 or later.

## 1. Install and run the automated checks

```bash
npm ci
npm run typecheck   # no output means it passed
npm test            # 15 tests
npm run evals       # 40 official intents, writes evals/results.md
```

With a real model (put your key in place of YOUR_KEY; this example is Groq):

```bash
LLM_BASE_URL=https://api.groq.com/openai/v1 LLM_API_KEY=YOUR_KEY LLM_MODEL=llama-3.3-70b-versatile npm run evals
```

Check the provider's model list if that model name is rejected.

## 2. Start the app

```bash
APP_CLOCK=13:00 npm start  # macOS/Linux/Git Bash; on PowerShell use: $env:APP_CLOCK="13:00"; npm start
```

`APP_CLOCK` makes the app behave as if it is 1 pm, so restaurants are open whenever you test. Leave it out in production. Open http://localhost:3000.

## 3. Try it in the browser

Sign up with city **Bengaluru**, diet **Vegetarian**, allergen **peanut**, then type:

| Type | Expect |
|---|---|
| `something spicy under 300` | Cart preview, no order yet |
| `make it two, budget 700` | Quantity 2, new preview |
| `yes` | Order placed, status updates appear in chat |
| `get my usual` | Same dish again, preview |
| `paneer butter masala`, after changing the allergy to `dairy` in Profile | Refused, nothing added |
| `something nice` (after New chat) | One clarifying question |
| `order 10 masala dosa`, then `yes` | Asks a second time above ₹2,000 |

The data is regional: Pune, Delhi and Bengaluru have no biryani. Use Hyderabad, Chennai or Mumbai for biryani.

## 4. Test the MCP server (second terminal)

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

mcp() { npx -y @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --header "Authorization: Bearer $TOKEN" "$@"; }

mcp --method tools/list
mcp --method tools/call --tool-name search_restaurants --tool-arg max_price=300 --tool-arg min_spice=3
mcp --method tools/call --tool-name add_to_cart --tool-arg dish_id=D0001
mcp --method tools/call --tool-name preview_order
```

Copy the `confirmation_id` from the last output:

```bash
mcp --method tools/call --tool-name place_order --tool-arg confirmation_id=PASTE_ID
mcp --method tools/call --tool-name track_order
```

Running `place_order` with the same id again must fail with `CONFIRMATION_USED`.

For a visual tester, run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter `http://localhost:3000/mcp` and add the header `Authorization: Bearer <token>`.


## Windows PowerShell quick start

```powershell
node --version       # must be v22 or newer
npm ci
npm run typecheck
npm test
npm run evals
Copy-Item .env.example .env   # optional; edit .env only if using an LLM/hosted DB
$env:APP_CLOCK = "13:00"      # optional deterministic demo time
npm start
```

Open `http://localhost:3000`. Keep this terminal running. In a second PowerShell window, create a test token:

```powershell
$body = @{ diet = "veg"; allergens = @("peanut"); city = "Bengaluru"; budget = 500 } | ConvertTo-Json
$token = (Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType "application/json" -Body $body).token
$headers = @{ Authorization = "Bearer $token" }
Invoke-RestMethod -Uri http://localhost:3000/api/profile -Headers $headers
```

If `npm ci` fails with `ETIMEDOUT`, `ECONNRESET` or a registry error, it is a network/registry access issue rather than an application error: retry on a stable connection, or configure your npm registry/proxy. Do not delete `package-lock.json` as a first fix; `npm ci` is intended to install the exact locked dependency tree.
