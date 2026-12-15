// Photo re-hosting must not silently keep supplier URLs when Cloudinary
// answers "pending" (asynchronous processing), and must never use a
// URL that is not actually served. No network: fetch is mocked.
const test = require('node:test');
const assert = require('node:assert');
const { uploadRemoteUrlToCloudinary, rehostAll, publicIdFor, deliveryUrl } = require('../mcp/lib/mediaRehost');

const SRC = 'https://cf.supplier.example/a.jpg';
const noSleep = async () => {};

function mockFetch({ upload, headOk = [true] }) {
  const calls = { upload: 0, head: 0, bodies: [] };
  const fn = async (url, init = {}) => {
    if (init.method === 'HEAD') {
      const ok = headOk[Math.min(calls.head, headOk.length - 1)];
      calls.head++;
      return { ok, status: ok ? 200 : 404 };
    }
    calls.upload++;
    calls.bodies.push(String(init.body || ''));
    return { ok: upload.ok !== false, status: upload.status || 200, json: async () => upload.body };
  };
  fn.calls = calls;
  return fn;
}

test('synchronous answer uses secure_url and sends a stable public_id', async () => {
  const f = mockFetch({ upload: { body: { secure_url: 'https://res.cloudinary.com/z4nut80g/image/upload/v1/x.jpg' } } });
  const r = await uploadRemoteUrlToCloudinary(SRC, { fetchImpl: f, sleep: noSleep });
  assert.deepStrictEqual(r, { ok: true, url: 'https://res.cloudinary.com/z4nut80g/image/upload/v1/x.jpg' });
  assert.match(f.calls.bodies[0], new RegExp('public_id=' + publicIdFor(SRC)));
  assert.strictEqual(publicIdFor(SRC), publicIdFor(SRC));
  assert.notStrictEqual(publicIdFor(SRC), publicIdFor(SRC + '?b'));
});

test('pending answer builds the Cloudinary URL once it is served', async () => {
  const f = mockFetch({
    upload: { body: { status: 'pending', public_id: 'nova-products-abc', resource_type: 'image' } },
    headOk: [false, false, true],
  });
  const r = await uploadRemoteUrlToCloudinary(SRC, { fetchImpl: f, sleep: noSleep });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.url, 'https://res.cloudinary.com/z4nut80g/image/upload/nova-products-abc');
  assert.strictEqual(f.calls.head, 3);
});

test('pending answer that never becomes available falls back to the original URL', async () => {
  const f = mockFetch({
    upload: { body: { status: 'pending', public_id: 'nova-products-abc' } },
    headOk: [false],
  });
  const out = await rehostAll([SRC], 2, { fetchImpl: f, sleep: noSleep, tries: 3 });
  assert.deepStrictEqual(out, [SRC]);
  assert.strictEqual(f.calls.head, 3);
});

test('unsafe public_id from the answer is never turned into a URL', async () => {
  assert.strictEqual(deliveryUrl('../../evil?x=1'), '');
  assert.strictEqual(deliveryUrl('a b'), '');
  const f = mockFetch({ upload: { body: { status: 'pending', public_id: 'x"><script>' } } });
  const r = await uploadRemoteUrlToCloudinary(SRC, { fetchImpl: f, sleep: noSleep });
  assert.deepStrictEqual(r, { ok: false, error: 'bad_public_id' });
});

test('re-import of an existing file reuses it; non-https sources are refused', async () => {
  const f = mockFetch({ upload: { ok: false, status: 400, body: { error: { message: 'Resource already exists' } } }, headOk: [true] });
  const r = await uploadRemoteUrlToCloudinary(SRC, { fetchImpl: f, sleep: noSleep });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.url, deliveryUrl(publicIdFor(SRC)));
  const bad = await uploadRemoteUrlToCloudinary('http://plain.example/a.jpg', { fetchImpl: f });
  assert.deepStrictEqual(bad, { ok: false, error: 'not_https' });
});

test('mixed batch keeps order and keeps failures as original URLs', async () => {
  let n = 0;
  const f = async (url, init = {}) => {
    if (init.method === 'HEAD') return { ok: true };
    n++;
    const body = n === 2 ? { error: { message: 'Invalid image' } } : { secure_url: `https://res.cloudinary.com/z4nut80g/image/upload/${n}.jpg` };
    return { ok: n !== 2, status: n === 2 ? 400 : 200, json: async () => body };
  };
  const urls = ['https://s/1.jpg', 'https://s/2.jpg', 'https://s/3.jpg'];
  const out = await rehostAll(urls, 1, { fetchImpl: f, sleep: noSleep });
  assert.strictEqual(out[1], 'https://s/2.jpg');
  assert.match(out[0], /res\.cloudinary\.com/);
  assert.match(out[2], /res\.cloudinary\.com/);
});
