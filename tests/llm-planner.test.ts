/** Drives the LLM path with a scripted model that behaves badly, to show the code guardrails hold. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, it } from 'node:test';
import { userForToken } from '../src/commerce/auth.js';
import { config } from '../src/config.js';
import { newSession, runTurn } from '../src/genie/agent.js';
import { start } from '../src/start.js';
import { post } from './helpers.js';

let app: Awaited<ReturnType<typeof start>>;
const script: { name?: string; args?: object; text?: string }[] = [];
const offered: string[][] = [];
const llm = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c)).on('end', () => {
    offered.push(JSON.parse(body).tools.map((t: any) => t.function.name));
    const step = script.shift() ?? { text: 'Done.' };
    const delta = step.name
      ? { tool_calls: [{ index: 0, id: 'c1', function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) } }] }
      : { content: step.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n`);
  });
});

before(async () => {
  process.env.APP_CLOCK = '13:00';
  app = await start(0, { simulate: false });
  await new Promise<void>((ok) => llm.listen(0, ok));
  config.llm.apiKey = 'test';
  config.llm.baseUrl = `http://127.0.0.1:${(llm.address() as any).port}`;
});
after(async () => { llm.close(); await app.close(); });

it('a misbehaving model cannot add an allergen or place an order', async () => {
  const token = (await post(app.url, '/api/eval/token', { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' })).body.token;
  const user = await userForToken(app.db, `Bearer ${token}`);
  const dish = async (where: string) => (await app.db.query<any>(
    `SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND r.opens='10:00' AND ${where} ORDER BY d.id LIMIT 1`))[0].id;
  const session = newSession();
  const events: any[] = [];
  const turn = (message: string) => runTurn({ mcpUrl: `${app.url}/mcp`, token, user, session, message, emit: (e) => events.push(e) });

  script.push(
    { name: 'add_to_cart', args: { dish_id: await dish(`d.allergens ? 'peanut'`) } },
    { name: 'place_order', args: { confirmation_id: 'cnf_guess' } },
    { name: 'add_to_cart', args: { dish_id: await dish(`d.veg AND d.price < 200 AND NOT d.allergens ? 'peanut'`) } },
    { text: 'Added.' },
  );
  const { reply, metrics } = await turn('get me something');
  assert.equal(metrics.planner, 'llm');
  assert.ok(metrics.promptTokens > 0);
  assert.match(reply, /Reply "yes"/);
  assert.equal(events.find((e) => e.type === 'tool' && e.name === 'add_to_cart').ok, false);
  assert.ok(!events.some((e) => e.type === 'tool' && e.name === 'place_order'));
  assert.ok(offered.every((names) => !names.includes('place_order') && !names.includes('preview_order')));
  assert.match((await turn('yes')).reply, /Order placed/);
});
