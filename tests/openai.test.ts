import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkIfLinkInAllowedHosts } from 'adminforth';

// the attachment host passes the allowlist, the tests are about what is fetched and sent
vi.mock('adminforth', () => ({ afLogger: { warn: vi.fn() }, checkIfLinkInAllowedHosts: vi.fn() }));

const ImageGenerationAdapterOpenAI = (await import('../index.js')).default;

// a 1x1 PNG, so the edit result is detected as image/png
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let server: http.Server;
let baseUrl: string;
let internalHits = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/internal' }).end();
    } else if (req.url === '/image') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end('picture');
    } else {
      internalHits++;
      res.writeHead(200, { 'Content-Type': 'image/png' }).end('secret');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

// attachments are downloaded for real from the local server, OpenAI answers with the given response
function mockOpenAi(response: () => Response): [string, RequestInit][] {
  const realFetch = globalThis.fetch;
  const calls: [string, RequestInit][] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://api.openai.com/')) {
      return realFetch(input, init);
    }
    calls.push([url, init!]);
    return response();
  });
  return calls;
}

it('does not follow a redirect of an attachment URL, as an allowed host could lead to an internal address', async () => {
  const openAiCalls = mockOpenAi(() => Response.json({}));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key' });

  const result = await adapter.generate({ prompt: 'a cat', inputFiles: [`${baseUrl}/redirect`] });

  expect(result).toEqual({ error: expect.stringMatching(/^Error attaching input files: .*status: 302$/) });
  expect(internalHits).toBe(0);
  expect(openAiCalls).toEqual([]);
});

it('sends attachments to the edits endpoint as multipart files and returns the images as data URLs', async () => {
  const openAiCalls = mockOpenAi(() => Response.json({ data: [{ b64_json: PNG_B64 }] }));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key', extraParams: { quality: 'high' } });

  const result = await adapter.generate({
    prompt: 'a cat',
    inputFiles: [`${baseUrl}/image`, 'data:image/png;base64,AAEC'],
    size: '1024x1024',
  });

  expect(result).toEqual({ imageURLs: [`data:image/png;base64,${PNG_B64}`] });
  const [[url, init]] = openAiCalls;
  expect(url).toBe('https://api.openai.com/v1/images/edits');
  expect(init.headers).toEqual({ Authorization: 'Bearer test-key' });
  const form = init.body as FormData;
  expect([form.get('prompt'), form.get('model'), form.get('n'), form.get('size'), form.get('quality')])
    .toEqual(['a cat', 'gpt-image-2.6-flare', '1', '1024x1024', 'high']);
  const [downloaded, inline] = form.getAll('image[]') as File[];
  expect([downloaded.name, downloaded.type, await downloaded.text()]).toEqual(['image_1.png', 'image/png', 'picture']);
  expect([inline.name, [...new Uint8Array(await inline.arrayBuffer())]]).toEqual(['image_2.png', [0, 1, 2]]);
});

it('generates without attachments through the JSON endpoint', async () => {
  const openAiCalls = mockOpenAi(() => Response.json({ data: [{ url: 'https://cdn.test/1.png' }, { b64_json: 'AAEC' }] }));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key', extraParams: { quality: 'high' } });

  const result = await adapter.generate({ prompt: 'a cat', n: 2, size: '1024x1024' });

  expect(result).toEqual({ imageURLs: ['https://cdn.test/1.png', 'data:image/png;base64,AAEC'] });
  const [[url, init]] = openAiCalls;
  expect(url).toBe('https://api.openai.com/v1/images/generations');
  expect(init.headers).toEqual({ Authorization: 'Bearer test-key', 'Content-Type': 'application/json' });
  expect(JSON.parse(init.body as string)).toEqual({
    prompt: 'a cat', model: 'gpt-image-2.6-flare', n: 2, size: '1024x1024', quality: 'high',
  });
});

it('returns the OpenAI error message when generation is rejected', async () => {
  mockOpenAi(() => Response.json({ error: { message: 'Your prompt was rejected' } }, { status: 400 }));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key' });

  expect(await adapter.generate({ prompt: 'a cat' })).toEqual({ error: 'Your prompt was rejected' });
});

it('checks the allowlist only for downloaded attachments and returns a refused host as an error', async () => {
  // like core: with an allowlist set, a URL without an allowed host (a data: URL has none) is refused
  vi.mocked(checkIfLinkInAllowedHosts).mockImplementation((url, hosts) => {
    if (hosts?.length) throw new Error(`Attachment host of ${url} is not in attachImagesAllowedHosts`);
  });
  const openAiCalls = mockOpenAi(() => Response.json({ data: [{ b64_json: PNG_B64 }] }));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key', attachImagesAllowedHosts: ['cdn.test'] });

  expect(await adapter.generate({ prompt: 'a cat', inputFiles: ['data:image/png;base64,AAEC'] }))
    .toEqual({ imageURLs: [`data:image/png;base64,${PNG_B64}`] });
  expect(await adapter.generate({ prompt: 'a cat', inputFiles: [`${baseUrl}/image`] }))
    .toEqual({ error: expect.stringMatching(/^Error attaching input files: .*not in attachImagesAllowedHosts$/) });
  expect(openAiCalls).toHaveLength(1);
});
