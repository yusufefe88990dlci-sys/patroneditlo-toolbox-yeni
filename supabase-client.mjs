// Sıfır bağımlılıklı Supabase REST API istemcisi (sadece sunucu tarafında çalışır).
// SUPABASE_URL ve SUPABASE_SERVICE_ROLE_KEY ortam değişkenleri tanımlı olduğunda aktif olur.

export function isSupabaseConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function getConfig() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) {
    throw new Error('SUPABASE_URL veya SUPABASE_SERVICE_ROLE_KEY tanımlı değil.');
  }
  return { url, key };
}

export async function supabaseRequest(path, { method = 'GET', body, headers = {}, query = '' } = {}) {
  const { url, key } = getConfig();
  const fullUrl = `${url}/rest/v1/${path}${query ? `?${query}` : ''}`;
  const reqHeaders = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    ...headers,
  };
  let payload;
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(fullUrl, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `Supabase hatası (${res.status})`);
    err.status = res.status;
    err.details = data;
    throw err;
  }
  return data;
}
