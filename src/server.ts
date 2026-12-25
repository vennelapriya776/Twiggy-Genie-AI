import { config } from './config.js';
import { start } from './start.js';

const { url } = await start();
console.log(`Twiggy running at ${url} (MCP at ${url}/mcp, agent: ${config.llm.apiKey ? config.llm.model : 'rules planner, set LLM_API_KEY for an LLM'})`);
