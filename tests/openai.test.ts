import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';

// the attachment host passes the allowlist, the test is about where it redirects
vi.mock('adminforth', () => ({ afLogger: { warn: vi.fn() }, checkIfLinkInAllowedHosts: vi.fn() }));

const ImageGenerationAdapterOpenAI = (await import('../index.js')).default;

let server: http.Server;
let baseUrl: string;
let internalHits = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/internal' }).end();
    } else {
      internalHits++;
      res.writeHead(200, { 'Content-Type': 'image/png' }).end('secret');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

it('does not follow a redirect of an attachment URL, as an allowed host could lead to an internal address', async () => {
  const openAiCall = vi.spyOn(axios, 'post').mockRejectedValue(new Error('OpenAI is not called in tests'));
  const adapter = new ImageGenerationAdapterOpenAI({ openAiApiKey: 'test-key' });

  const result = await adapter.generate({ prompt: 'a cat', inputFiles: [`${baseUrl}/redirect`] });

  expect(result).toEqual({ error: 'Error attaching input files' });
  expect(internalHits).toBe(0);
  expect(openAiCall).not.toHaveBeenCalled();
});
