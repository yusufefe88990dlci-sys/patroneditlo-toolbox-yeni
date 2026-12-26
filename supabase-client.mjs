
export function isSupabaseConfigured() {
  return Boolean(
    process.env.SUPABASE_URL &&
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

function getConfig() {
  const rawUrl = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!rawUrl || !key) {
    throw new Error('SUPABASE_URL veya SUPABASE_SERVICE_ROLE_KEY tanımlı değil.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('SUPABASE_URL geçersiz.');
  }

  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('SUPABASE_URL protokolü geçersiz.');
  }

  return {
    url: parsed.origin,
    key
  };
}

export async function supabaseRequest(
  path,
  { method = 'GET', body, headers = {}, query = '' } = {}
) {
  const { url, key } = getConfig();
  const cleanPath = String(path).replace(/^\/+/, '');

  const fullUrl = `${url}/rest/v1/${cleanPath}${query ? `?${query}` : ''}`;

  const reqHeaders = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    ...headers
  };

  let payload;

  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(fullUrl, {
    method,
    headers: reqHeaders,
    body: payload
  });

  const responseText = await res.text();
  let data = null;

  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    data = responseText;
  }

  if (!res.ok) {
    const err = new Error(
      (data && (data.message || data.error)) ||
      `Supabase hatası (${res.status})`
    );
    err.status = res.status;
    err.details = data;
    throw err;
  }

  return data;
}
