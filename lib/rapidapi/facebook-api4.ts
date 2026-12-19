import type { Endpoint } from './facebook-keys';

// API4 uses a separate ID lookup and opaque pagination tokens that API3 cannot read.
export function api4Request(path: Endpoint, params: Record<string, string>) {
  const group = path.startsWith('/group/');
  const kind = group ? 'group' : 'page';
  if (path.endsWith('/details')) {
    return { path: '/get_facebook_' + kind + '_id', params: { link: params.url } };
  }
  const query: Record<string, string> = group ? { group_id: params.group_id } : { profile_id: params.page_id };
  if (params.cursor) query.end_cursor = params.cursor.slice('api4:'.length);
  return { path: '/get_facebook_' + kind + '_posts_details_from_id', params: query };
}

// API4 can put post metadata in details and the publication date in values.
// Only consider the post itself. A comment or an attached post may be much newer.
function publicationTime(post: any): string | number | undefined {
  const sources = [post.values, post.details, post].filter(Boolean);
  for (const key of ['publish_time', 'published_at', 'timestamp', 'post_timestamp', 'creation_time', 'created_time', 'created_at', 'post_time', 'post_date', 'time']) {
    for (const source of sources) {
      const value = source[key];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const raw = String(value).trim();
      if (/^(?:\d{10}|\d{13})$/.test(raw) && Number(raw) > 0) return typeof value === 'number' ? value : raw;
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw) && Number.isFinite(Date.parse(raw))) return raw;
    }
  }
}

export function api4Result(path: Endpoint, body: any) {
  const data = body?.data ?? body;
  if (path.endsWith('/details')) {
    const id = data?.facebook_id ?? data?.profile_id ?? data?.group_id ?? data?.page_id ?? data?.id;
    if (!/^\d+$/.test(String(id))) return null;
    return path === '/group/details' ? { group_details: { id: String(id) } } : { results: { page_id: String(id) } };
  }
  if (!Array.isArray(data?.posts)) return null;
  const results = data.posts.flatMap((post: any) => {
    const meta = post?.details || post;
    const id = String(meta?.post_id ?? meta?.id ?? '');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) return [];
    const link = meta.post_link || meta.url;
    const url = typeof link === 'string' && /^https:\/\/(?:[a-z0-9-]+\.)*facebook\.com\//i.test(link) ? link : undefined;
    const timestamp = publicationTime(post);
    const content = post.content;
    const image = content?.images?.[0];
    const text = content?.text ?? post.values?.text ?? post.message ?? post.text;
    return [{
      id, post_id: id, url, timestamp,
      message: typeof text === 'string' ? text : '',
      image: typeof image === 'string' ? image : image?.url,
      likes_count: Number(meta.likes_count ?? meta.reactions_count) || 0,
      comments_count: Number(meta.comments_count) || 0,
      shares_count: Number(meta.share_count ?? meta.shares_count) || 0,
    }];
  });
  const next = data.page_info?.end_cursor;
  const cursor = data.page_info?.has_next !== false && typeof next === 'string' && next ? 'api4:' + next : undefined;
  return { results, cursor };
}
