import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
} from '@whiskeysockets/baileys';

let tempFileCounter = 0;

/** One queue per file, so an older write can never land after a newer one. */
const writeQueues = new Map<string, Promise<void>>();

function enqueueWrite(filePath: string, write: () => Promise<void>): Promise<void> {
  const queued = (writeQueues.get(filePath) ?? Promise.resolve()).then(write);
  writeQueues.set(filePath, queued.catch(() => undefined));
  return queued;
}

/**
 * Writes a file so that a reader only ever sees the complete old or the complete new content.
 *
 * The Android engine is stopped with SIGKILL (watchdog restart, process reclaim, app update),
 * which can interrupt `writeFile` half way and leave a truncated `creds.json`. Baileys then reads
 * no credentials at all and the user has to pair again. Writing to a temporary file and renaming
 * it into place is atomic on the same filesystem, so a kill can only ever leave the previous
 * good file behind.
 */
async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${(tempFileCounter += 1)}.tmp`;
  try {
    await fs.writeFile(tempPath, data, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const fixFileName = (file: string): string => file?.replace(/\//g, '__')?.replace(/:/g, '-');

/**
 * Drop-in replacement for Baileys' `useMultiFileAuthState` with the same on-disk layout
 * (`creds.json` plus one `session-<type>-<id>.json` per key), so existing sessions keep
 * working. It differs in two ways: every write goes through `writeFileAtomic`, and writes to
 * the same file are serialised in call order.
 */
export async function useDurableFileAuthState(
  folder: string
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const folderInfo = await fs.stat(folder).catch(() => undefined);
  if (folderInfo) {
    if (!folderInfo.isDirectory()) {
      throw new Error(
        `found something that is not a directory at ${folder}, either delete it or specify a different location`
      );
    }
  } else {
    await fs.mkdir(folder, { recursive: true });
  }

  // Temporary files left behind by a kill mid-write are never read; remove them so they do not pile up.
  try {
    const leftovers = (await fs.readdir(folder)).filter((name) => name.endsWith('.tmp'));
    await Promise.all(leftovers.map((name) => fs.rm(path.join(folder, name), { force: true })));
  } catch {
    // Best-effort cleanup
  }

  const readData = async (file: string): Promise<unknown> => {
    try {
      const data = await fs.readFile(path.join(folder, fixFileName(file)), { encoding: 'utf-8' });
      return JSON.parse(data, BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const writeData = async (data: unknown, file: string): Promise<void> => {
    const filePath = path.join(folder, fixFileName(file));
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await enqueueWrite(filePath, () => writeFileAtomic(filePath, serialized));
  };

  const removeData = async (file: string): Promise<void> => {
    const filePath = path.join(folder, fixFileName(file));
    await enqueueWrite(filePath, () => fs.rm(filePath, { force: true }));
  };

  const creds = ((await readData('creds.json')) as AuthenticationCreds) || initAuthCreds();

  const keys = {
    get: async (type: string, ids: string[]) => {
      const data: Record<string, unknown> = {};
      await Promise.all(
        ids.map(async (id) => {
          let value = await readData(`${type}-${id}.json`);
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>);
          }
          data[id] = value;
        })
      );
      return data;
    },
    set: async (data: Record<string, Record<string, unknown>>) => {
      const tasks: Promise<void>[] = [];
      for (const category of Object.keys(data)) {
        for (const id of Object.keys(data[category])) {
          const value = data[category][id];
          const file = `${category}-${id}.json`;
          tasks.push(value ? writeData(value, file) : removeData(file));
        }
      }
      await Promise.all(tasks);
    },
  };

  return {
    // `readData` is untyped on purpose (JSON.parse), so the key store is cast to the shape
    // Baileys expects; runtime values are exactly what was written with BufferJSON.
    state: { creds, keys } as unknown as AuthenticationState,
    saveCreds: () => writeData(creds, 'creds.json'),
  };
}
