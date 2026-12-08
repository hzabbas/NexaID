/**
 * Minimal client for Bale's personal-account web API (the protocol web.bale.ai uses).
 *
 * Every call is a stateless gRPC-Web unary POST to `next-ws.bale.ai/<service>/<Method>` with the
 * session JWT in the `access_token` cookie. Only the RPCs NexaID needs are implemented; the
 * request/response shapes live next to each method instead of in a generic schema engine.
 *
 * This is an independent implementation. The architecture was informed by the public
 * `bale-account-mcp` reference, but no code is shared with it.
 */
import { ProtoReader, ProtoWriter, readText } from './baleProto.js';

export const BALE_SERVICES = {
  AUTH: 'bale.auth.v1.Auth',
  USERS: 'bale.users.v1.Users',
  FILES: 'ai.bale.server.Files',
} as const;

const DEFAULT_API_BASE = 'https://next-ws.bale.ai';
const WEB_ORIGIN = 'https://web.bale.ai';
/** Public identifiers shipped in web.bale.ai's own JavaScript (not secrets). */
const WEB_APP = {
  appId: 4,
  appKey: 'C28D46DC4C3A7A26564BFCC48B929086A95C93C98E789A19847BEE8627DE4E7D',
};
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36 NexaID';
const DEFAULT_TIMEOUT_MS = 20_000;

export class BaleApiError extends Error {
  readonly grpcStatus: number | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: { grpcStatus?: number | undefined; httpStatus?: number | undefined } = {}
  ) {
    super(message);
    this.name = 'BaleApiError';
    this.grpcStatus = options.grpcStatus;
    this.httpStatus = options.httpStatus;
  }
}

export interface BaleApiOptions {
  jwt?: string | undefined;
  userId?: string | undefined;
  apiBase?: string | undefined;
}

export interface BalePeer {
  id: string;
  type?: number | undefined;
}

/** A file handle Bale uses for downloads (FileInfo in the web client). */
export interface BaleFileInfo {
  fileId: string;
  accessHash: string;
  fileStorageVersion?: string | undefined;
}

/** The current profile photo, with the largest available image size. */
export interface BaleAvatar {
  file: BaleFileInfo;
  width?: number | undefined;
  height?: number | undefined;
}

export interface BaleUser {
  id: string;
  accessHash?: string | undefined;
  name?: string | undefined;
  localName?: string | undefined;
  username?: string | undefined;
  isBot?: boolean | undefined;
  isDeleted?: boolean | undefined;
  avatar?: BaleAvatar | undefined;
}

export interface BaleFullUser {
  id: string;
  about?: string | undefined;
  isBlocked?: boolean | undefined;
  isContact?: boolean | undefined;
  avatar?: BaleAvatar | undefined;
}

export interface BaleAuthResult {
  userId?: string | undefined;
  accessHash?: string | undefined;
  name?: string | undefined;
  username?: string | undefined;
  jwt?: string | undefined;
}

/**
 * Avatar is `{ 1 smallImage, 2 largeImage, 3 fullImage, 4 id, 5 date }` and each image is
 * `{ 1 fileLocation (FileInfo), 2 width, 3 height, 4 fileSize }`. The largest image wins.
 */
function parseAvatar(avatar: ProtoReader | undefined): BaleAvatar | undefined {
  if (!avatar) return undefined;
  const image = avatar.message(3) ?? avatar.message(2) ?? avatar.message(1);
  if (!image) return undefined;
  const file = image.message(1);
  const fileId = file?.int(1);
  const accessHash = file?.int(2);
  if (!fileId || !accessHash) return undefined;
  return {
    file: {
      fileId,
      accessHash,
      fileStorageVersion: file?.message(3)?.int(1),
    },
    width: image.number(2),
    height: image.number(3),
  };
}

function frame(payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = 0;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function unframe(body: Buffer): { messages: Buffer[]; trailers: Record<string, string> } {
  const messages: Buffer[] = [];
  const trailers: Record<string, string> = {};
  let pos = 0;
  while (pos + 5 <= body.length) {
    const flag = body[pos];
    const length = body.readUInt32BE(pos + 1);
    const end = pos + 5 + length;
    if (end > body.length) throw new BaleApiError('Bale returned a truncated gRPC-Web frame.');
    const chunk = body.subarray(pos + 5, end);
    pos = end;
    if (flag & 0x80) {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          trailers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
    } else {
      messages.push(chunk);
    }
  }
  return { messages, trailers };
}

/** AbortSignal.any is unavailable on the Node 18 embedded Android engine. */
function combineSignals(
  external: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

export class BaleApi {
  jwt: string | undefined;
  userId: string | undefined;
  readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly meta: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(
    { jwt, userId, apiBase = DEFAULT_API_BASE }: BaleApiOptions = {},
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
  ) {
    this.jwt = jwt;
    this.userId = userId;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sessionId = String(Date.now());
    this.meta = {
      app_version: '113466',
      browser_type: '1',
      browser_version: '138.0.0.0',
      os_type: '3',
      session_id: sessionId,
      mt_app_version: '113466',
      mt_browser_type: '1',
      mt_browser_version: '138.0.0.0',
      mt_os_type: '3',
      mt_session_id: sessionId,
    };
  }

  /** Removes the session token from anything that may be shown or logged. */
  private scrub(value: unknown): string {
    const text = String(value ?? '');
    return this.jwt ? text.split(this.jwt).join('<session>') : text;
  }

  private headers(auth: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      origin: WEB_ORIGIN,
      'user-agent': USER_AGENT,
      ...this.meta,
    };
    if (auth && this.jwt) headers.cookie = `access_token=${this.jwt}`;
    return headers;
  }

  async call(
    service: string,
    method: string,
    payload: Buffer,
    { auth = true, signal }: { auth?: boolean; signal?: AbortSignal | undefined } = {}
  ): Promise<Buffer> {
    if (auth && !this.jwt) {
      throw new BaleApiError('Bale account is not linked yet.', { grpcStatus: 16 });
    }

    const { signal: combined, dispose } = combineSignals(signal, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.apiBase}/${service}/${method}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/grpc-web+proto',
            accept: 'application/grpc-web+proto',
            'x-grpc-web': '1',
            ...this.headers(auth),
          },
          // Buffer is a Uint8Array at runtime; the DOM typings just do not model it as BodyInit.
          body: frame(payload) as unknown as BodyInit,
          signal: combined,
        });
      } catch (err) {
        const reason =
          err instanceof Error && err.name === 'AbortError' ? 'request aborted or timed out' : err instanceof Error ? err.message : String(err);
        throw new BaleApiError(this.scrub(`${method}: network error: ${reason}`));
      }

      const body = Buffer.from(await response.arrayBuffer());
      const { messages, trailers } = unframe(body);
      const status = Number(
        trailers['grpc-status'] ?? response.headers.get('grpc-status') ?? (response.ok ? 0 : 2)
      );
      const message = decodeURIComponent(
        trailers['grpc-message'] ?? response.headers.get('grpc-message') ?? ''
      );

      if (status !== 0) {
        throw new BaleApiError(
          this.scrub(`${method}: ${message || `gRPC status ${status}`}`),
          { grpcStatus: status, httpStatus: response.status }
        );
      }
      if (!response.ok) {
        throw new BaleApiError(this.scrub(`${method}: HTTP ${response.status}`), {
          grpcStatus: status,
          httpStatus: response.status,
        });
      }
      return messages[0] ?? Buffer.alloc(0);
    } finally {
      dispose();
    }
  }

  // ---- auth -------------------------------------------------------------------

  async startPhoneAuth(
    phoneDigits: string,
    { deviceHash, deviceTitle }: { deviceHash: string; deviceTitle: string },
    signal?: AbortSignal
  ): Promise<{ transactionHash?: string | undefined; isRegistered?: boolean | undefined }> {
    const request = new ProtoWriter()
      .int(1, phoneDigits)
      .int(2, WEB_APP.appId)
      .string(3, WEB_APP.appKey)
      .string(4, deviceHash)
      .string(5, deviceTitle)
      .int(9, 1)
      .finish();
    const response = await this.call(BALE_SERVICES.AUTH, 'StartPhoneAuth', request, {
      auth: false,
      signal,
    });
    const reader = new ProtoReader(response);
    return { transactionHash: reader.string(1), isRegistered: reader.bool(2) };
  }

  async validateCode(transactionHash: string, code: string, signal?: AbortSignal): Promise<BaleAuthResult> {
    const request = new ProtoWriter()
      .string(1, transactionHash)
      .string(2, code)
      .message(3, new ProtoWriter().bool(1, true))
      .finish();
    return this.parseAuthResult(await this.call(BALE_SERVICES.AUTH, 'ValidateCode', request, { auth: false, signal }));
  }

  async validatePassword(
    transactionHash: string,
    password: string,
    signal?: AbortSignal
  ): Promise<BaleAuthResult> {
    const request = new ProtoWriter()
      .string(1, transactionHash)
      .string(2, password)
      .message(3, new ProtoWriter().bool(1, true))
      .finish();
    return this.parseAuthResult(
      await this.call(BALE_SERVICES.AUTH, 'ValidatePassword', request, { auth: false, signal })
    );
  }

  private parseAuthResult(response: Buffer): BaleAuthResult {
    const reader = new ProtoReader(response);
    const user = reader.message(2);
    return {
      userId: user?.int(1),
      accessHash: user?.int(2),
      name: user ? readText(user, 3) : undefined,
      username: user ? readText(user, 9) : undefined,
      jwt: readText(reader, 4),
    };
  }

  // ---- users ------------------------------------------------------------------

  async searchContacts(
    phoneDigits: string,
    signal?: AbortSignal
  ): Promise<{ user?: BalePeer | undefined; group?: BalePeer | undefined }> {
    const request = new ProtoWriter().string(1, phoneDigits).finish();
    const response = await this.call(BALE_SERVICES.USERS, 'SearchContacts', request, { signal });
    const reader = new ProtoReader(response);
    const user = reader.message(2);
    const group = reader.message(5);
    return {
      user: user ? { id: user.int(1) ?? '', type: user.number(2) } : undefined,
      group: group ? { id: group.int(1) ?? '', type: group.number(2) } : undefined,
    };
  }

  async loadUsers(ids: readonly string[], signal?: AbortSignal): Promise<BaleUser[]> {
    if (!ids.length) return [];
    const request = new ProtoWriter();
    for (const id of ids) request.message(1, new ProtoWriter().int(1, id).int(2, 1));
    const response = await this.call(BALE_SERVICES.USERS, 'LoadUsers', request.finish(), { signal });
    return new ProtoReader(response)
      .messages(1)
      .map((user) => ({
        id: user.int(1) ?? '',
        accessHash: user.int(2),
        name: readText(user, 3),
        localName: readText(user, 4),
        isBot: user.bool(7),
        username: readText(user, 9),
        isDeleted: user.bool(16),
        avatar: parseAvatar(user.message(6)),
      }));
  }

  async loadFullUsers(ids: readonly string[], signal?: AbortSignal): Promise<BaleFullUser[]> {
    if (!ids.length) return [];
    const request = new ProtoWriter();
    for (const id of ids) request.message(1, new ProtoWriter().int(1, id).int(2, 1));
    const response = await this.call(BALE_SERVICES.USERS, 'LoadFullUsers', request.finish(), {
      signal,
    });
    return new ProtoReader(response)
      .messages(1)
      .map((user) => ({
        id: user.int(1) ?? '',
        about: readText(user, 3),
        isBlocked: user.bool(8),
        isContact: user.bool(13),
        avatar: parseAvatar(user.message(6)),
      }));
  }

  /** Resolves a Bale file handle to a signed download URL on the file gateway. */
  async getFileUrl(file: BaleFileInfo, signal?: AbortSignal): Promise<string> {
    const fileInfo = new ProtoWriter().int(1, file.fileId).int(2, file.accessHash);
    if (file.fileStorageVersion) {
      fileInfo.message(3, new ProtoWriter().int(1, file.fileStorageVersion));
    }
    const response = await this.call(
      BALE_SERVICES.FILES,
      'GetNasimFileUrl',
      new ProtoWriter().message(1, fileInfo).finish(),
      { signal }
    );
    const url = new ProtoReader(response).message(1)?.string(2);
    if (!url) throw new BaleApiError('Bale returned no download URL for the profile photo.');
    return url;
  }
}
