import { fetchMock } from 'cloudflare:test';
import { beforeAll } from 'vitest';

// The ingest route refreshes LiteLLM prices in the background. No test may reach the real
// network: an unmocked request fails, which the refresh records as a failed attempt. This is a
// hook rather than top-level code because the pool resets fetchMock after collecting each file.
beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
