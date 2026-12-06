/**
 * Vercel Serverless Function - Inngest Scheduled Cron Handler
 * Runs every 15 minutes (free tier) to sync NVIDIA NIM models and run health probes.
 * Endpoint: /api/inngest
 */
import { Inngest } from 'inngest';
import { serve } from 'inngest/express';
import { refreshRegistryAndProbes } from './_lib/healthProbe.js';

export const inngest = new Inngest({
  id: 'linkdok',
  eventKey: process.env.VITE_INNGEST_EVENT_KEY || process.env.INNGEST_EVENT_KEY,
});

const refreshNimModels = inngest.createFunction(
  {
    id: 'refresh-nim-models',
    name: 'Refresh NVIDIA NIM Models & Health',
    triggers: [{ cron: '*/15 * * * *' }],
  },
  async ({ step }) => {
    const result = await step.run('sync-and-probe-models', async () => {
      return refreshRegistryAndProbes({ forceAll: false });
    });
    return result;
  }
);

export default serve({
  client: inngest,
  functions: [refreshNimModels],
});
