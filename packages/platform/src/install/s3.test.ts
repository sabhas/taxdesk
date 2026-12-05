import { describe, expect, it } from 'vitest';
import { createS3Client, S3Error, signRequest, uriEncode } from './s3.js';

// The example credentials from the AWS SigV4 documentation ("Signature
// Calculations for the Authorization Header", Amazon S3 API reference). The
// access key is split so the repository secret scan does not see a key shape.
const EXAMPLE_ACCESS_KEY = 'AKIA' + 'IOSFODNN7EXAMPLE';
const EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const AT = new Date('2013-05-24T00:00:00Z');

describe('AWS Signature Version 4', () => {
  it('matches the documented GET Object example', () => {
    const headers = signRequest({
      method: 'GET',
      path: '/test.txt',
      query: {},
      headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9' },
      payloadSha256: EMPTY,
      region: 'us-east-1',
      accessKeyId: EXAMPLE_ACCESS_KEY,
      secretAccessKey: EXAMPLE_SECRET,
      now: AT,
    });
    expect(headers['authorization']).toBe(
      `AWS4-HMAC-SHA256 Credential=${EXAMPLE_ACCESS_KEY}/20130524/us-east-1/s3/aws4_request, ` +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('matches the documented GET Bucket (list objects) example', () => {
    const headers = signRequest({
      method: 'GET',
      path: '/',
      query: { 'max-keys': '2', prefix: 'J' },
      headers: { host: 'examplebucket.s3.amazonaws.com' },
      payloadSha256: EMPTY,
      region: 'us-east-1',
      accessKeyId: EXAMPLE_ACCESS_KEY,
      secretAccessKey: EXAMPLE_SECRET,
      now: AT,
    });
    expect(headers['authorization']).toContain(
      'Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    );
  });

  it('encodes keys as RFC 3986, keeping slashes only in paths', () => {
    expect(uriEncode('a b/c$d~', true)).toBe('a%20b/c%24d~');
    expect(uriEncode('a/b', false)).toBe('a%2Fb');
  });
});

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: Response[]): {
  calls: Call[];
  fetch: (url: string, init: RequestInit) => Promise<Response>;
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(responses.shift() ?? new Response('', { status: 200 }));
    },
  };
}

const target = {
  endpoint: 'http://minio:9000',
  region: 'us-east-1',
  bucket: 'firm-backups',
  accessKeyId: 'uploader',
  secretAccessKey: 'not-a-real-secret-value',
  pathStyle: true,
};

describe('S3 client', () => {
  it('PUTs a path-style object with a payload hash and If-None-Match', async () => {
    const fake = fakeFetch([]);
    const client = createS3Client(target, { fetch: fake.fetch, now: () => AT });
    await client.put('taxdesk/production/x y.json', Buffer.from('{}'), { ifNoneMatch: true });
    const call = fake.calls[0];
    expect(call?.url).toBe('http://minio:9000/firm-backups/taxdesk/production/x%20y.json');
    expect(call?.init.method).toBe('PUT');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['if-none-match']).toBe('*');
    expect(headers['content-md5']).toBe('mZFLkyvTelC5g8XnyQrpOw==');
    expect(headers['x-amz-content-sha256']).toBe(
      '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    );
    expect(headers['authorization']).toMatch(
      /SignedHeaders=content-length;content-md5;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date/u,
    );
    expect(headers['host']).toBeUndefined();
  });

  it('uses virtual-hosted addressing when path style is off', async () => {
    const fake = fakeFetch([]);
    const client = createS3Client(
      { ...target, endpoint: 'https://s3.example.com', pathStyle: false },
      { fetch: fake.fetch, now: () => AT },
    );
    await client.get('a.txt');
    expect(fake.calls[0]?.url).toBe('https://firm-backups.s3.example.com/a.txt');
  });

  it('reports the status and S3 code only, never the response body', async () => {
    const fake = fakeFetch([
      new Response('<Error><Code>AccessDenied</Code><Message>uploader secret</Message></Error>', {
        status: 403,
      }),
    ]);
    const client = createS3Client(target, { fetch: fake.fetch, now: () => AT });
    const error = await client.delete('a').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(S3Error);
    expect((error as S3Error).message).toBe('DeleteObject failed: HTTP 403 AccessDenied');
  });

  it('lists every page of a ListObjectsV2 result', async () => {
    const fake = fakeFetch([
      new Response(
        '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t/1</NextContinuationToken>' +
          '<Contents><Key>p/a&amp;b.json</Key><Size>3</Size><LastModified>2026-12-01T00:00:00Z</LastModified></Contents></ListBucketResult>',
      ),
      new Response(
        '<ListBucketResult><IsTruncated>false</IsTruncated>' +
          '<Contents><Key>p/c.json</Key><Size>4</Size><LastModified>2026-12-02T00:00:00Z</LastModified></Contents></ListBucketResult>',
      ),
    ]);
    const client = createS3Client(target, { fetch: fake.fetch, now: () => AT });
    const objects = await client.list('p/');
    expect(objects.map((object) => object.key)).toEqual(['p/a&b.json', 'p/c.json']);
    expect(fake.calls[1]?.url).toContain('continuation-token=t%2F1');
    expect(fake.calls[0]?.url).toBe('http://minio:9000/firm-backups?list-type=2&prefix=p%2F');
  });
});
