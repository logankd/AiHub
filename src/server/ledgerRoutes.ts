import type { Express } from 'express';
import type { AiHubConfig } from './config.ts';
import { createLedgerReader, resolveLedgerFolder } from './ledger.ts';

interface LedgerRoutesOptions {
  readConfig: () => Promise<AiHubConfig>;
}

export function registerLedgerRoutes(app: Express, options: LedgerRoutesOptions): void {
  const reader = createLedgerReader();
  app.get('/api/ledger', async (_request, response) => {
    const config = await options.readConfig();
    response.json(await reader.read(resolveLedgerFolder(config)));
  });
}
