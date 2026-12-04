/**
 * Why the map is not drawing.
 *
 * 🔴 THE FAILURE THIS FILE EXISTS FOR. On 2026-10-16 an application built
 * against Mesh showed a blank grey rectangle and the status line
 * "Loaded from Mesh". Every tile request had returned **200**, with the right
 * content type and a plausible number of bytes, and the map library had refused
 * every one of them. The application's error handler surfaced only failures
 * carrying an HTTP status, and a tile that cannot be parsed has none.
 *
 * That is the shape of almost every map failure: the page does not crash, the
 * console stays quiet, and a grey rectangle is indistinguishable from an empty
 * ocean. So this control reports a cause, every time, with a code worth keying
 * on and a sentence worth showing a user.
 */

export type MeshMapErrorCode =
  /** The map key or token was refused. Usually wrong key, wrong environment, or an origin the key is not allowed on. */
  | 'credential_rejected'
  /**
   * The map key is limited to other regions, so this region is not drawn. Not
   * fatal for map squares: the regions it allows keep working. Fatal only when
   * the style document itself was refused, which leaves nothing to draw.
   */
  | 'region_not_allowed'
  /** Authenticated, but the tenant does not have the Maps module enabled. */
  | 'module_not_enabled'
  /** The environment has no published map data at all, so no region can be served. */
  | 'no_map_data'
  /** The service could not be asked what it can serve. Usually a wrong base URL or a network failure. */
  | 'discovery_failed'
  /** A square arrived and could not be read. Answers 200; draws nothing. */
  | 'tile_unreadable'
  /** The tenant is over its allowance for this period. */
  | 'quota_exceeded'
  /** This browser asked for map squares faster than the per-minute limit allows. Clears within a minute. */
  | 'rate_limited'
  /** Minting a short-lived map token failed, so the map cannot keep refreshing. */
  | 'token_refresh_failed'
  /** The theme named is not one the service offers. The default was painted instead. */
  | 'unknown_theme'
  /** A theme file could not be fetched or read. The default was painted instead. */
  | 'theme_unreadable'
  /** Some colours in a theme could not be used — a misspelt name or an unreadable colour. The rest were applied. */
  | 'theme_colours_ignored'
  /** Anything else, with the original attached. */
  | 'unknown';

export interface MeshMapError {
  code: MeshMapErrorCode;
  /** One sentence, written to be shown to a developer, not parsed. */
  message: string;
  /** HTTP status where there was one. A parse failure has none — that is the point. */
  status?: number;
  /** The request that failed, with any credential removed. */
  url?: string;
  /** Whether the map is still usable. A single bad square is not an outage. */
  fatal: boolean;
  cause?: unknown;
}

/** Never put a credential in an error, a log line or an event. */
export function redact(url: string): string {
  try {
    const u = new URL(url);
    for (const p of ['key', 'token', 'access_token']) if (u.searchParams.has(p)) u.searchParams.set(p, '…');
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Put the service's error code into the message of an error the map library
 * raised itself, so `classify` can read it.
 *
 * Map squares come through `fetchTile`, which already does this. The style
 * document is fetched by the map library, whose error carries the response
 * body unread: without this, a region refusal on the style reads as a refused
 * key, and a spent allowance as the per-minute limit. Only a 4xx is read.
 * Never throws; an unreadable body leaves the error as it was.
 */
export async function withServiceCode(raw: unknown): Promise<unknown> {
  const err = raw as { status?: unknown; message?: unknown; body?: unknown } | null | undefined;
  if (!err || typeof err.status !== 'number' || err.status < 400 || err.status >= 500) return raw;
  const body = err.body as { text?: () => Promise<string> } | undefined;
  if (typeof body?.text !== 'function') return raw;
  try {
    const parsed = JSON.parse(await body.text()) as { error?: { code?: unknown } } | null;
    const code = parsed?.error?.code;
    const message = String(err.message ?? '');
    if (typeof code === 'string' && code !== '' && !message.includes(code)) {
      (err as { message: string }).message = `${message} (${code})`;
    }
  } catch {
    // Not JSON, or not readable: classify what we have.
  }
  return raw;
}

/**
 * Turn whatever the map library threw into something with a cause.
 *
 * ⚠️ The ordering matters. A tile parse failure carries no status, so checking
 * status first and giving up classifies the most confusing failure mode as
 * "unknown" — which is where this started.
 */
export function classify(raw: unknown): MeshMapError {
  const err = raw as { message?: string; status?: number; url?: string } | undefined;
  const message = String(err?.message ?? raw ?? 'the map failed for a reason it did not state');
  const status = typeof err?.status === 'number' ? err.status : undefined;
  const url = err?.url ? redact(err.url) : undefined;

  if (/unable to parse the tile|unimplemented type|not a gzip|invalid/i.test(message) && !status) {
    return {
      code: 'tile_unreadable',
      message:
        'A map square arrived but could not be read, so nothing from it is drawn. The request ' +
        'succeeded — this is a problem with the bytes, not the connection.',
      url,
      fatal: false,
      cause: raw,
    };
  }

  // 🔴 A REGION REFUSAL IS NOT A REFUSED KEY. A map key can be limited to some
  // regions, and the service answers 403 region_not_allowed for the others.
  // On the world map that is only the part of the planet the key does not
  // cover: everything else still draws. Reported as credential_rejected, it
  // was fatal, and told the page the key itself was wrong.
  //
  // ⚠️ FATAL ONLY WHEN THE STYLE DOCUMENT ITSELF WAS REFUSED. A refused map
  // square leaves the rest of the map drawing; a refused style (a map pinned
  // to a region the key does not allow) leaves nothing to draw.
  if (status === 403 && /region_not_allowed/.test(message)) {
    const wholeMap = /\/style\.json(\?|$)/.test(url ?? '');
    return {
      code: 'region_not_allowed',
      message:
        (wholeMap
          ? 'This map key is limited to other regions, so this region cannot be drawn. '
          : 'This map key is limited to other regions, so this region is not drawn. The regions ' +
            'the key allows keep working. ') +
        'To draw it, add the region to the key in the management portal, or use a key with no ' +
        'region limit.',
      status,
      url,
      fatal: wholeMap,
      cause: raw,
    };
  }

  if (status === 401 || status === 403) {
    // 403 with a module code is a different fix from a bad key: one is a
    // support conversation about entitlement, the other is a typo.
    const moduleGated = /module/i.test(message);
    return {
      code: moduleGated ? 'module_not_enabled' : 'credential_rejected',
      message: moduleGated
        ? 'The credential is valid but this tenant does not have the Maps module enabled.'
        : 'The map key or token was refused. Check the key, the environment it belongs to, and ' +
          'whether this page\'s origin is one the key allows.',
      status,
      url,
      fatal: true,
      cause: raw,
    };
  }

  if (status === 429) {
    // ⚠️ 429 has two causes with opposite fixes: the per-minute brake (wait a
    // minute) and the monthly allowance (talk to Locate2u). The map library
    // usually hides the response body, so only claim the allowance when the
    // service said so; the brake is by far the commoner cause.
    const quota = /quota_exceeded|allowance/i.test(message);
    return {
      code: quota ? 'quota_exceeded' : 'rate_limited',
      message: quota
        ? 'This tenant is over its map allowance for the current period.'
        : 'Map squares were requested faster than the per-minute limit allows. Loading resumes within a minute.',
      status,
      url,
      fatal: false,
      cause: raw,
    };
  }

  if (status === 503) {
    return {
      code: 'no_map_data',
      message:
        'The service is reachable but has no map data published for this environment, so there ' +
        'is nothing to draw.',
      status,
      url,
      fatal: true,
      cause: raw,
    };
  }

  return { code: 'unknown', message, status, url, fatal: false, cause: raw };
}
