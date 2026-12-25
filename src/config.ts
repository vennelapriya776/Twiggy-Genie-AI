export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  dataDir: process.env.DATA_DIR ?? 'data',
  timezone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata',
  // Opening hours are checked in APP_TIMEZONE. APP_CLOCK="13:00" freezes the time of day for tests and evals.
  clock: () => process.env.APP_CLOCK,
  enforceOpenHours: () => process.env.ENFORCE_OPEN_HOURS !== 'false',
  simStepSeconds: Number(process.env.SIM_STEP_SECONDS ?? 20),
  confirmationTtlSeconds: Number(process.env.CONFIRMATION_TTL_SECONDS ?? 300),
  highValueThreshold: 2000,
  travelSpeedKmph: 20,
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1',
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL ?? 'google/gemini-2.5-flash',
    // USD per million tokens, used only for the cost column in evals
    inputPrice: Number(process.env.LLM_INPUT_PRICE ?? 0),
    outputPrice: Number(process.env.LLM_OUTPUT_PRICE ?? 0),
  },
};
