import { describe, expect, it } from 'vitest';
import { classify, redact, withServiceCode } from '../src/errors';

/**
 * 🔴 THE BUG THIS PACKAGE WAS BUILT AROUND.
 *
 * On 2026-10-16 an application built against Mesh displayed a blank grey
 * rectangle and the status line "Loaded from Mesh". Every tile request had
 * answered **200** with a plausible body, and the map library had refused all
 * of them. The application's handler surfaced only errors carrying an HTTP
 * status, and a tile that cannot be parsed has none — so the most confusing
 * failure the platform can produce was the one failure it could not report.
 */
describe('classify', () => {
  it('recognises an unreadable tile, which carries no status at all', () => {
    const e = classify({
      message:
        'Unable to parse the tile at https://tiles-api.test-mesh.locate2u.app/v1/australia/' +
        '20261015/tiles/14/15156/9495.mvt?key=mk_test_secret, please make sure the data is not gzipped',
    });
    expect(e.code).toBe('tile_unreadable');
    // ⚠️ Not fatal. One bad square is not an outage, and reporting it as one
    // would be its own kind of wrong.
    expect(e.fatal).toBe(false);
    expect(e.message).toContain('could not be read');
  });

  it('never repeats a credential back into an error', () => {
    const e = classify({
      message: 'Unable to parse the tile at https://x/t.mvt?key=mk_test_secret',
      url: 'https://x/t.mvt?key=mk_test_secret',
    });
    expect(e.url).not.toContain('mk_test_secret');
    expect(e.url).toContain('key=');
  });

  // ⚠️ 403 means two different things and they have different fixes: one is a
  // typo, the other is a conversation about entitlement.
  it('separates a refused credential from a module that is not enabled', () => {
    expect(classify({ status: 403, message: 'forbidden' }).code).toBe('credential_rejected');
    expect(classify({ status: 403, message: 'module_not_enabled' }).code).toBe('module_not_enabled');
    expect(classify({ status: 401, message: 'unauthorized' }).code).toBe('credential_rejected');
  });

  // 🔴 A KEY LIMITED TO SOME REGIONS, ON THE WORLD MAP. The squares of the
  // other regions answer 403 region_not_allowed; until 1.5.0 that read as a
  // refused key and was fatal, so one pan across a border took the map down.
  it('reports a refused region as its own code, not a refused key, and not fatal for a square', () => {
    const e = classify({
      status: 403,
      message: '403 Forbidden (region_not_allowed)',
      url: 'https://tiles.example/v1/japan/20261201-abcdef12/tiles/9/454/201.mvt?key=mk_secret',
    });
    expect(e.code).toBe('region_not_allowed');
    expect(e.fatal).toBe(false);
    expect(e.url).not.toContain('mk_secret');
  });

  it('is fatal when the style document itself was refused, because nothing can draw', () => {
    const e = classify({
      status: 403,
      message: 'Forbidden (region_not_allowed)',
      url: 'https://tiles.example/v1/japan/20261201-abcdef12/style.json?key=mk_secret',
    });
    expect(e.code).toBe('region_not_allowed');
    expect(e.fatal).toBe(true);
  });

  it('still reports every other 403 as a refused key, fatally', () => {
    const e = classify({ status: 403, message: '403 Forbidden (origin_not_allowed)' });
    expect(e.code).toBe('credential_rejected');
    expect(e.fatal).toBe(true);
  });

  it('knows an environment with no map published from one that is over quota', () => {
    expect(classify({ status: 503, message: 'no data' }).code).toBe('no_map_data');
    expect(classify({ status: 503, message: 'no data' }).fatal).toBe(true);
    expect(classify({ status: 429, message: 'slow down' }).code).toBe('rate_limited');
    expect(classify({ status: 429, message: 'quota_exceeded' }).code).toBe('quota_exceeded');
    expect(classify({ status: 429, message: 'slow down' }).fatal).toBe(false);
  });

  it('still answers for something it has never seen, rather than throwing', () => {
    const e = classify(undefined);
    expect(e.code).toBe('unknown');
    expect(e.message.length).toBeGreaterThan(0);
  });
});

describe('redact', () => {
  it('removes every credential-shaped parameter', () => {
    const out = redact(
      'https://x/a?key=SECRETKEY&token=SECRETTOKEN&access_token=SECRETACCESS&zoom=11',
    );
    for (const secret of ['SECRETKEY', 'SECRETTOKEN', 'SECRETACCESS']) {
      expect(out, `${secret} survived redaction`).not.toContain(secret);
    }
    // The parameter names stay, so a reader can still see what was presented.
    expect(out).toContain('key=');
    expect(out).toContain('zoom=11');
  });

  it('returns something unbroken when handed a string that is not a URL', () => {
    expect(redact('not a url')).toBe('not a url');
  });
});

/**
 * The style document is fetched by the map library, not by `fetchTile`, and
 * its error carries the response body unread. Without reading it, a region
 * refusal on the style reads as a refused key and a spent allowance as the
 * per-minute limit.
 */
describe('withServiceCode', () => {
  const ajax = (status: number, body: unknown, message = 'Forbidden (403): https://tiles.example/v1/japan/v/style.json') =>
    Object.assign(new Error(message), {
      name: 'AJAXError',
      status,
      url: 'https://tiles.example/v1/japan/v/style.json?key=mk_secret',
      body: new Blob([typeof body === 'string' ? body : JSON.stringify(body)]),
    });

  it('reads region_not_allowed out of the body, so classify sees it', async () => {
    const e = classify(await withServiceCode(ajax(403, { error: { code: 'region_not_allowed', message: 'x' } })));
    expect(e.code).toBe('region_not_allowed');
  });

  it('reads quota_exceeded out of a 429 on the style, which is a spent allowance, not the brake', async () => {
    const e = classify(await withServiceCode(ajax(429, { error: { code: 'quota_exceeded', message: 'x' } }, 'Too Many Requests')));
    expect(e.code).toBe('quota_exceeded');
  });

  it('leaves the error as it was when the body is not the envelope', async () => {
    const raw = ajax(403, '<html>forbidden</html>');
    expect(await withServiceCode(raw)).toBe(raw);
    expect(classify(raw).code).toBe('credential_rejected');
  });

  it('does not add the code twice when the message already carries it', async () => {
    const raw = ajax(403, { error: { code: 'region_not_allowed' } }, '403 Forbidden (region_not_allowed)');
    expect(((await withServiceCode(raw)) as Error).message).toBe('403 Forbidden (region_not_allowed)');
  });

  it('touches nothing without a status or a body, and never throws', async () => {
    expect(await withServiceCode(undefined)).toBeUndefined();
    const parse = { message: 'Unable to parse the tile' };
    expect(await withServiceCode(parse)).toBe(parse);
    const noBody = { status: 403, message: 'forbidden' };
    expect(await withServiceCode(noBody)).toBe(noBody);
  });
});
