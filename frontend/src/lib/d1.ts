const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '5294ebf66d98c4fb5b5ea11a27e9ce09';
const DB_ID = process.env.CLOUDFLARE_D1_DATABASE_ID || '84e0866f-fbd1-4527-9543-9ed7e727e2ee';
const CF_EMAIL = process.env.CLOUDFLARE_EMAIL || 'arvind.shukla64@gmail.com';
const CF_KEY = process.env.CLOUDFLARE_API_KEY || 'cb322ea2cf9e5c848c5876748c7ed3bf84fcb';

const D1_EDGE_CACHE_TTL_SECONDS = 300; // 5 minutes fresh edge cache
const D1_STALE_MAX_AGE_SECONDS = 604800; // 7 days stale-while-error fallback

interface CachedD1Payload {
  results: any[];
  cachedAt: number;
}

export async function queryD1(sql: string, params: any[] = []): Promise<any[] | null> {
  const isReadQuery = /^\s*SELECT\b/i.test(sql);
  const edgeCache: Cache | null =
    typeof caches !== 'undefined' && (caches as any).default ? (caches as any).default : null;

  let cacheKey: Request | null = null;
  let staleResults: any[] | null = null;

  if (isReadQuery && edgeCache) {
    try {
      const keyHash = Buffer.from(`${sql}::${JSON.stringify(params)}`).toString('base64url');
      cacheKey = new Request(`https://d1-edge-cache.internal/${keyHash}`, { method: 'GET' });
      const cachedRes = await edgeCache.match(cacheKey);
      if (cachedRes) {
        const parsed = await cachedRes.json();
        // Support both legacy array format and timestamped { results, cachedAt } format
        if (Array.isArray(parsed)) {
          return parsed;
        }
        if (parsed && Array.isArray(parsed.results)) {
          const ageMs = Date.now() - (parsed.cachedAt || 0);
          if (ageMs < D1_EDGE_CACHE_TTL_SECONDS * 1000) {
            return parsed.results;
          }
          staleResults = parsed.results;
        }
      }
    } catch {
      // Ignore cache match errors and proceed to D1
    }
  }

  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DB_ID}/query`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Auth-Email': CF_EMAIL,
        'X-Auth-Key': CF_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    });

    if (!res.ok) {
      console.error('[D1 HTTP Error]', res.status, res.statusText);
      return staleResults;
    }

    const json = await res.json();
    if (json.success && json.result && json.result[0]) {
      const results = json.result[0].results || [];
      if (isReadQuery && edgeCache && cacheKey) {
        try {
          const payload: CachedD1Payload = { results, cachedAt: Date.now() };
          await edgeCache.put(
            cacheKey,
            new Response(JSON.stringify(payload), {
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': `public, max-age=${D1_STALE_MAX_AGE_SECONDS}`,
              },
            })
          );
        } catch {
          // Ignore cache write errors
        }
      }
      return results;
    }
    console.error('[D1 Query Error]', json.errors);
    return staleResults;
  } catch (err) {
    console.error('[D1 Network Error]', err);
    return staleResults;
  }
}
