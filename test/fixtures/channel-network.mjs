// Worker-only network fixture. Every remote request is intercepted in-process;
// this preload is passed explicitly by the test and is never enabled by production.
const original = globalThis.fetch;
globalThis.fetch = (input, options = {}) => {
  const target = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const local = new URL(process.env.BFY_TEST_UPSTREAM);
  if (local.hostname !== '127.0.0.1') throw new Error('Fixture must be loopback');
  const headers = new Headers(options.headers);
  headers.set('x-fixture-host', target.hostname);
  const { dispatcher, ...rest } = options;
  return original(local.origin + target.pathname + target.search, { ...rest, headers });
};
