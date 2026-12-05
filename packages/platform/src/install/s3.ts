import { createHash, createHmac } from 'node:crypto';

/**
 * A minimal S3-compatible client (ADR 0019): PUT, GET and ListObjectsV2,
 * signed with AWS Signature Version 4. Works with Amazon S3, Cloudflare R2,
 * Backblaze B2, Wasabi and MinIO. No SDK, so the image has no extra
 * dependency. Error messages carry the HTTP status and the S3 error code only,
 * never a header, credential, or signature.
 */

export interface S3Target {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** `https://endpoint/bucket/key` (true) or `https://bucket.endpoint/key`. */
  readonly pathStyle: boolean;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** RFC 3986 encoding as SigV4 requires; `/` is kept in object keys. */
export function uriEncode(value: string, keepSlash: boolean): string {
  let out = '';
  for (const char of value) {
    if (/[A-Za-z0-9\-._~]/u.test(char) || (keepSlash && char === '/')) {
      out += char;
    } else {
      for (const byte of Buffer.from(char, 'utf8')) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      }
    }
  }
  return out;
}

export function amzDate(at: Date): { dateTime: string; date: string } {
  const dateTime = at
    .toISOString()
    .replace(/[-:]/gu, '')
    .replace(/\.\d{3}/u, '');
  return { dateTime, date: dateTime.slice(0, 8) };
}

export interface SignInput {
  readonly method: string;
  /** Already URI-encoded absolute path, e.g. `/bucket/a%20b.txt`. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  /** Lower-case names. Must include `host`; `x-amz-date` and `x-amz-content-sha256` are added. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly now: Date;
}

/** Signs a request; returns every header to send, including `authorization`. */
export function signRequest(input: SignInput): Record<string, string> {
  const { dateTime, date } = amzDate(input.now);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/gu, ' ');
  }
  headers['x-amz-date'] = dateTime;
  headers['x-amz-content-sha256'] = input.payloadSha256;
  const names = Object.keys(headers).sort();
  const canonicalQuery = Object.keys(input.query)
    .sort()
    .map((key) => `${uriEncode(key, false)}=${uriEncode(input.query[key] ?? '', false)}`)
    .join('&');
  const canonicalRequest = [
    input.method,
    input.path,
    canonicalQuery,
    names.map((name) => `${name}:${headers[name] ?? ''}\n`).join(''),
    names.join(';'),
    input.payloadSha256,
  ].join('\n');
  const scope = `${date}/${input.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', dateTime, scope, sha256Hex(canonicalRequest)].join(
    '\n',
  );
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, date), input.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
  headers['authorization'] =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return headers;
}

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    operation: string,
  ) {
    super(`${operation} failed: HTTP ${String(status)} ${code}`);
    this.name = 'S3Error';
  }
}

function s3ErrorCode(body: string): string {
  const match = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/u.exec(body);
  return match?.[1] ?? 'UnknownError';
}

function xmlValues(body: string, tag: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'gu');
  for (const match of body.matchAll(pattern)) {
    out.push(
      (match[1] ?? '')
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>')
        .replace(/&quot;/gu, '"')
        .replace(/&apos;/gu, "'")
        .replace(/&amp;/gu, '&'),
    );
  }
  return out;
}

export interface ListedObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
}

export interface S3Client {
  /**
   * Uploads an object. With `ifNoneMatch`, the request asks the target to
   * refuse an existing key (HTTP 412), so a backup is never replaced.
   */
  put(
    key: string,
    body: Buffer,
    options?: { contentType?: string; ifNoneMatch?: boolean },
  ): Promise<void>;
  get(key: string): Promise<Buffer>;
  list(prefix: string): Promise<ListedObject[]>;
  delete(key: string): Promise<void>;
}

export function createS3Client(
  target: S3Target,
  deps: { fetch: FetchFn; now: () => Date },
): S3Client {
  const endpoint = new URL(target.endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/u, '');
  const host = target.pathStyle ? endpoint.host : `${target.bucket}.${endpoint.host}`;

  const objectPath = (key: string): string =>
    target.pathStyle
      ? `${basePath}/${uriEncode(target.bucket, false)}/${uriEncode(key, true)}`
      : `${basePath}/${uriEncode(key, true)}`;
  const bucketPath = (): string =>
    target.pathStyle ? `${basePath}/${uriEncode(target.bucket, false)}` : `${basePath}/`;

  async function send(
    operation: string,
    method: string,
    path: string,
    query: Record<string, string>,
    extra: Record<string, string>,
    body?: Buffer,
  ): Promise<Response> {
    const payloadSha256 = body === undefined ? EMPTY_SHA256 : sha256Hex(body);
    const headers = signRequest({
      method,
      path,
      query,
      headers: { host, ...extra },
      payloadSha256,
      region: target.region,
      accessKeyId: target.accessKeyId,
      secretAccessKey: target.secretAccessKey,
      now: deps.now(),
    });
    delete headers['host'];
    const search = Object.keys(query)
      .sort()
      .map((key) => `${uriEncode(key, false)}=${uriEncode(query[key] ?? '', false)}`)
      .join('&');
    const url = `${endpoint.protocol}//${host}${path}${search === '' ? '' : `?${search}`}`;
    const response = await deps.fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: new Uint8Array(body) }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new S3Error(response.status, s3ErrorCode(text), operation);
    }
    return response;
  }

  return {
    async put(key, body, options = {}) {
      const extra: Record<string, string> = {
        'content-type': options.contentType ?? 'application/octet-stream',
        'content-length': String(body.length),
        // Required by buckets with object lock; also lets the target reject a
        // body damaged in transit.
        'content-md5': createHash('md5').update(body).digest('base64'),
      };
      if (options.ifNoneMatch === true) extra['if-none-match'] = '*';
      await send('PutObject', 'PUT', objectPath(key), {}, extra, body);
    },
    async get(key) {
      const response = await send('GetObject', 'GET', objectPath(key), {}, {});
      return Buffer.from(await response.arrayBuffer());
    },
    async list(prefix) {
      const objects: ListedObject[] = [];
      let token: string | undefined;
      do {
        const query: Record<string, string> = { 'list-type': '2', prefix };
        if (token !== undefined) query['continuation-token'] = token;
        const response = await send('ListObjectsV2', 'GET', bucketPath(), query, {});
        const text = await response.text();
        for (const block of text.split('<Contents>').slice(1)) {
          const key = xmlValues(block, 'Key')[0];
          if (key === undefined) continue;
          objects.push({
            key,
            size: Number(xmlValues(block, 'Size')[0] ?? 0),
            lastModified: xmlValues(block, 'LastModified')[0] ?? '',
          });
        }
        const truncated = xmlValues(text, 'IsTruncated')[0] === 'true';
        token = truncated ? xmlValues(text, 'NextContinuationToken')[0] : undefined;
      } while (token !== undefined);
      return objects;
    },
    async delete(key) {
      await send('DeleteObject', 'DELETE', objectPath(key), {}, {});
    },
  };
}
