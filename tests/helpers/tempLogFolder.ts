import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TempLogFolder {
  path: string;
  restore: () => Promise<void>;
}

export async function useTempLogFolder(prefix: string): Promise<TempLogFolder> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  const savedLogDir = process.env.AIHUB_LOG_DIR;
  process.env.AIHUB_LOG_DIR = path;
  return {
    path,
    restore: async () => {
      if (savedLogDir === undefined) {
        delete process.env.AIHUB_LOG_DIR;
      } else {
        process.env.AIHUB_LOG_DIR = savedLogDir;
      }

      await rm(path, { recursive: true, force: true });
    },
  };
}
