import { facebookTarget, reserveFacebookCall, FacebookBudgetError } from './facebook-budget';
import axios from 'axios';
import https from 'https';
import dns from 'dns';
import { facebookKeyPool, FacebookApiError } from './facebook-keys';

const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY || '';

const dnsCache: Record<string, string> = {};

const customLookup = (hostname: string, options: any, callback: any) => {
  const isAll = typeof options === 'object' && options !== null && options.all;
  
  if (dnsCache[hostname]) {
    const ip = dnsCache[hostname];
    return isAll ? callback(null, [{ address: ip, family: 4 }]) : callback(null, ip, 4);
  }

  https.get(`https://dns.google/resolve?name=${hostname}&type=A`, (res) => {
    let data = '';
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (json.Answer && json.Answer.length > 0) {
          const aRecord = json.Answer.find((a: any) => a.type === 1);
          if (aRecord) {
            dnsCache[hostname] = aRecord.data;
            return isAll ? callback(null, [{ address: aRecord.data, family: 4 }]) : callback(null, aRecord.data, 4);
          }
        }
        dns.lookup(hostname, options, callback);
      } catch (e) {
        dns.lookup(hostname, options, callback);
      }
    });
  }).on('error', () => {
    dns.lookup(hostname, options, callback);
  });
};

const httpsAgent = new https.Agent({ lookup: customLookup });

export const rapidApiClient = axios.create({
  headers: {
    'X-RapidAPI-Key': RAPIDAPI_KEY,
  },
  httpsAgent,
});

// A dedicated Facebook pool takes precedence over the legacy single key.
const primary = facebookKeyPool(
  process.env.FACEBOOK_RAPIDAPI_KEYS?.trim() || RAPIDAPI_KEY,
  process.env.FACEBOOK_RAPIDAPI_STATE_DIR
);

const api4Keys = process.env.FACEBOOK_API4_USE_FACEBOOK_KEYS === 'true'
  ? process.env.FACEBOOK_RAPIDAPI_KEYS?.trim() : undefined;
const backup = api4Keys && facebookKeyPool(api4Keys, process.env.FACEBOOK_RAPIDAPI_STATE_DIR, 'api4');

async function facebook(...args: Parameters<typeof primary>) {
  const cursor = args[2].cursor;
  if (backup && cursor?.startsWith('api4:')) return backup(...args);
  try {
    return await primary(...args);
  } catch (error) {
    // Never cross providers mid-pagination, on a local budget error or for access denials.
    if (!backup || cursor || !(error instanceof FacebookApiError)
      || (error.status !== 429 && error.status < 500)) throw error;
    try {
      return await backup(...args);
    } catch (fallbackError) {
      if (error.retryAt && fallbackError instanceof FacebookApiError && fallbackError.retryAt
        && error.retryAt < fallbackError.retryAt) throw error;
      throw fallbackError;
    }
  }
}

// Keep successful public lookups in this process and coalesce simultaneous scans.
// Private browser results never enter this cache.
const entries = new Map<string, { expires: number; pending: Promise<any> }>();
function cached(key: string, ttl: number, fetch: () => Promise<any>, usable: (value: any) => boolean) {
  const hit = entries.get(key);
  if (hit && hit.expires > Date.now()) return hit.pending;
  if (hit) entries.delete(key);
  if (entries.size >= 100) entries.delete(entries.keys().next().value!);
  const pending = fetch();
  const entry = { expires: Infinity, pending };
  entries.set(key, entry);
  const discard = () => { if (entries.get(key) === entry) entries.delete(key); };
  pending.then(value => {
    if (usable(value)) entry.expires = Date.now() + ttl;
    else discard();
  }, discard);
  return pending;
}

const pageId = (info: any) => info?.results?.page_id || info?.results?.id;
const groupId = (info: any) => info?.group_details?.id;
const itemsOf = (data: any) => data?.results || data?.posts || data?.data || [];

type Workspace = string | null | undefined;
function details(url: string, group: boolean, workspace?: Workspace) {
  const path = group ? '/group/details' : '/page/details';
  return cached(JSON.stringify([workspace, path, facebookTarget(url)]), 86400000,
    () => facebook(rapidApiClient, path, { url }, () => reserveFacebookCall(url, workspace)),
    info => Boolean(group ? groupId(info) : pageId(info)));
}

export const getFacebookPageInfo = (url: string, workspace?: Workspace) => details(url, false, workspace);
export const getFacebookGroupDetails = (url: string, workspace?: Workspace) => details(url, true, workspace);

async function posts(target: string, group: boolean, cursor?: string, workspace?: Workspace) {
  const path = group ? '/group/posts' : '/page/posts';
  const slug = facebookTarget(target).replace(/^groups\//, '');
  let id = slug;
  if (!/^\d+$/.test(slug) && /facebook\.com|fb\.com|fb\.watch|^http/i.test(target)) {
    const info = await details(target, group, workspace);
    id = String((group ? groupId(info) : pageId(info)) || '');
    if (!id) throw new FacebookApiError(502);
  }
  const params: Record<string, string> = { [group ? 'group_id' : 'page_id']: id };
  if (cursor) params.cursor = cursor;
  return cached(JSON.stringify([workspace, path, id, cursor]), 10 * 60000,
    () => facebook(rapidApiClient, path, params, () => reserveFacebookCall(target, workspace)),
    data => Array.isArray(itemsOf(data)) && itemsOf(data).length > 0);
}

export const getFacebookPagePosts = (target: string, cursor?: string, workspace?: Workspace) =>
  posts(target, false, cursor, workspace);
export const getFacebookGroupPosts = (target: string, cursor?: string, workspace?: Workspace) =>
  posts(target, true, cursor, workspace);

export interface DeepScanOptions {
  maxPages?: number;
  minPosts?: number;
  stopBeforeDate?: Date;
  workspaceId?: Workspace;
}

export const getFacebookDeepPosts = async (targetUrlOrId: string, options: DeepScanOptions = {}) => {
  const { maxPages = 12, minPosts = 20, stopBeforeDate, workspaceId } = options;
  const group = targetUrlOrId.includes('/groups/');
  const allPosts: any[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pagesScanned = 0;
  while (pagesScanned < maxPages) {
    try {
      const data = await posts(targetUrlOrId, group, cursor, workspaceId);
      pagesScanned++;
      const items = itemsOf(data);
      if (!Array.isArray(items) || !items.length) break;
      allPosts.push(...items);
      cursor = data?.cursor || undefined;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
      if (allPosts.length >= minPosts) {
        if (!stopBeforeDate) break;
        const last = items[items.length - 1];
        const ts = last?.timestamp || last?.created_time || last?.time;
        const date = /^\d+$/.test(String(ts)) ? new Date(Number(ts) * 1000) : new Date(ts);
        if (date < stopBeforeDate) break;
      }
    } catch (err) {
      if (err instanceof FacebookBudgetError) {
        return { posts: allPosts, pagesScanned, budgetError: err.reason, retryAt: err.retryAt };
      }
      if (err instanceof FacebookApiError && err.status === 209) {
        return { posts: allPosts, pagesScanned, accessConflict: true, retryAt: err.retryAt };
      }
      if (err instanceof FacebookApiError && err.status === 429) {
        return { posts: allPosts, pagesScanned, rateLimited: true, retryAt: err.retryAt };
      }
      console.warn('[getFacebookDeepPosts]', err instanceof FacebookApiError ? err.status : 'request failed');
      break;
    }
  }
  return { posts: allPosts, pagesScanned };
};

// 2. Tiktok Scraper
export const getTiktokUserInfo = async (username: string) => {
  try {
    const response = await rapidApiClient.get('https://tiktok-api23.p.rapidapi.com/api/user/info', {
      headers: { 'X-RapidAPI-Host': 'tiktok-api23.p.rapidapi.com' },
      params: { uniqueId: username },
    });
    return response.data;
  } catch (error) {
    console.error('Error fetching Tiktok user info:', axios.isAxiosError(error) ? error.response?.status : 'request failed');
    throw error;
  }
};

export const getTiktokUserPosts = async (username: string) => {
  try {
    const response = await rapidApiClient.get('https://tiktok-api23.p.rapidapi.com/api/user/posts', {
      headers: { 'X-RapidAPI-Host': 'tiktok-api23.p.rapidapi.com' },
      params: { uniqueId: username },
    });
    return response.data;
  } catch (error) {
    console.error('Error fetching Tiktok posts:', axios.isAxiosError(error) ? error.response?.status : 'request failed');
    throw error;
  }
};

// 3. Từ khóa (Google Keyword Insight)
export const getKeywordInsights = async (keyword: string) => {
  try {
    const response = await rapidApiClient.get('https://google-keyword-insight1.p.rapidapi.com/keysuggest/', {
      headers: { 'X-RapidAPI-Host': 'google-keyword-insight1.p.rapidapi.com' },
      params: { keyword, location: 'VN', lang: 'vi' },
    });
    return response.data;
  } catch (error) {
    console.error('Error fetching Keyword Insights:', axios.isAxiosError(error) ? error.response?.status : 'request failed');
    throw error;
  }
};

// 4. Cảnh báo (Real-Time News Data)
export const getRealTimeNews = async (query: string) => {
  try {
    const response = await rapidApiClient.get('https://real-time-news-data.p.rapidapi.com/search', {
      headers: { 'X-RapidAPI-Host': 'real-time-news-data.p.rapidapi.com' },
      params: { query, country: 'VN', lang: 'vi' },
    });
    return response.data;
  } catch (error) {
    console.error('Error fetching Real-Time News:', axios.isAxiosError(error) ? error.response?.status : 'request failed');
    throw error;
  }
};
