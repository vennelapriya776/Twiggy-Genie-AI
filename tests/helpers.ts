import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const post = async (base: string, path: string, body: unknown, token?: string) => {
  const res = await fetch(base + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  return { status: res.status, body: (await res.json()) as any };
};

export async function mcp(base: string, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let data = r.structuredContent;
    if (!data) { try { data = JSON.parse(r.content[0].text); } catch { data = { error: 'BAD_INPUT', message: r.content[0].text }; } }
    return { ok: !r.isError, data };
  };
  return { client, call };
}
