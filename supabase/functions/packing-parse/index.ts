// Turns an uploaded or pasted packing checklist (text, photo or PDF) into categorised items of a family's template.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { geminiFetch } from '../_shared/gemini.ts';
import { fitContext } from '../_shared/fit.ts';

const MODEL = Deno.env.get('GEMINI_PLAN_MODEL') ?? Deno.env.get('GEMINI_MODEL') ?? 'gemini-flash-latest';
const DAILY_GENERATIONS_PER_USER = 15;

Deno.serve(async (req: Request) => {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const geminiKey = Deno.env.get('GEMINI_API_KEY') ?? '';
  const local = url.startsWith('http://');
  const allowed = new Set(['https://pawtrip.expo.app', ...(local ? ['http://localhost:8081', 'http://localhost:8082', 'http://127.0.0.1:8081'] : [])]);
  const origin = req.headers.get('origin');
  const headers = {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Vary': 'Origin',
    'Access-Control-Allow-Origin': origin && allowed.has(origin) ? origin : 'https://pawtrip.expo.app',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (origin && !allowed.has(origin)) return reply(403, { error: 'invalid_origin' });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  if (!url || !anonKey || !serviceKey) return reply(503, { error: 'unavailable' });
  if (!geminiKey) return reply(503, { error: 'not_configured' });
  const auth = req.headers.get('authorization') ?? '';
  if (!auth) return reply(401, { error: 'unauthorized' });

  try {
    const raw = await req.text();
    if (raw.length > 4_500_000) return reply(413, { error: 'too_large' });
    let body: { familyId?: unknown; tripId?: unknown; toTemplate?: unknown; text?: unknown; file?: { mime?: unknown; data?: unknown }; lang?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const familyId = typeof body.familyId === 'string' ? body.familyId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    const tripId = typeof body.tripId === 'string' && /^[0-9a-f-]{36}$/.test(body.tripId) ? body.tripId : null; // with a trip, the items go onto that trip's list instead of the template
    const text = typeof body.text === 'string' ? body.text.slice(0, 12000) : '';
    const mime = typeof body.file?.mime === 'string' ? body.file.mime : '';
    const data = typeof body.file?.data === 'string' ? body.file.data : '';
    const okMime = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain'].includes(mime);
    if (!/^[0-9a-f-]{36}$/.test(familyId) || (!text.trim() && !(okMime && data))) return reply(400, { error: 'invalid_request' });

    const opts = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };
    const user = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, serviceKey, opts);
    const { data: who } = await user.auth.getUser();
    if (!who.user) return reply(401, { error: 'unauthorized' });
    const { data: mine } = await user.from('family_members').select('user_id').eq('family_id', familyId).eq('user_id', who.user.id).eq('status', 'accepted').maybeSingle();
    if (!mine) return reply(403, { error: 'forbidden' });

    const { count } = await admin.from('plan_generations').select('id', { count: 'exact', head: true }).eq('requested_by', who.user.id).gte('created_at', new Date(Date.now() - 86_400_000).toISOString());
    if ((count ?? 0) >= DAILY_GENERATIONS_PER_USER) return reply(429, { error: 'rate_limited' });

    const [{ data: tplCats }, { data: tripCats }] = await Promise.all([
      user.from('family_packing').select('category').eq('family_id', familyId),
      tripId ? user.from('trip_packing').select('category').eq('trip_id', tripId).eq('family_id', familyId) : Promise.resolve({ data: [] as { category: string }[] }),
    ]);
    const existing = [...new Set([...(tplCats ?? []), ...(tripCats ?? [])].map((r: { category: string }) => r.category))].slice(0, 30);
    const system = `You turn a packing checklist (pasted text, a photo or a PDF) into clean JSON, in ${lang === 'en' ? 'English' : 'Simplified Chinese'} unless the list itself is in another language (then keep its language). Group every item into a few clear categories (for example documents, clothing, toiletries, health and medicine, electronics, dog gear, dog food, food and drinks, outdoors, car) and use the list's own headings when it has them. One item per entry: a short plain name (at most 40 characters), no quantities unless they matter, no duplicates. Ignore anything that is not something to pack. Keep the original order inside a category. Categories already in use: ${JSON.stringify(existing)}; put an item in one of them whenever it fits (for a single item, choose by what the item is), and only make a new category when none fits; keep category names as short as possible (one or two words, such as 证件, 衣物, 洗护, 药品, 电子, 狗狗, 食物, 户外, or Docs, Clothes, Health), but never force a name that would be unclear; new category names are always in ${lang === 'en' ? 'English' : 'Simplified Chinese'}.`;
    const parts: unknown[] = [];
    if (okMime && data && mime !== 'text/plain') parts.push({ inlineData: { mimeType: mime, data } });
    const fromFile = mime === 'text/plain' && data ? atob(data).slice(0, 12000) : '';
    parts.push({ text: (text || fromFile || 'Read the attached file.').trim() });
    const res = await geminiFetch(MODEL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0, maxOutputTokens: 6000, thinkingConfig: { thinkingBudget: 0 }, responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { categories: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, items: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['name', 'items'] } } }, required: ['categories'] },
        },
      }),
    }, 60_000);
    if (!res.ok) {
      console.error('gemini', res.status, (await res.text()).slice(0, 400));
      return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    }
    const out = await res.json();
    let parsed: { categories?: { name?: unknown; items?: unknown }[] };
    try { parsed = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''); } catch { return reply(502, { error: 'bad_model_output' }); }
    const both = !!tripId && body.toTemplate === true; // a typed item for the trip AND the family's template
    const { data: have } = tripId
      ? await user.from('trip_packing').select('sort').eq('trip_id', tripId).eq('family_id', familyId)
      : await user.from('family_packing').select('sort').eq('family_id', familyId);
    let sort = Math.max(0, ...(have ?? []).map((r: { sort: number }) => r.sort)) + 1;
    const rows: Record<string, unknown>[] = [];
    const tplRows: Record<string, unknown>[] = [];
    for (const c of parsed.categories ?? []) {
      const category = typeof c?.name === 'string' ? c.name.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
      if (!category || !Array.isArray(c.items)) continue;
      for (const it of c.items) {
        const label = typeof it === 'string' ? it.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
        if (!label || rows.length >= 300) continue;
        rows.push(tripId ? { trip_id: tripId, family_id: familyId, category, label, source: both ? 'template' : 'manual', sort: sort } : { family_id: familyId, category, label, sort });
        if (both) tplRows.push({ family_id: familyId, category, label, sort });
        sort++;
      }
    }
    if (rows.length === 0) return reply(502, { error: 'bad_model_output' });
    const { error } = tripId
      ? await user.from('trip_packing').upsert(rows, { onConflict: 'trip_id,family_id,category,label', ignoreDuplicates: true })
      : await user.from('family_packing').upsert(rows, { onConflict: 'family_id,category,label', ignoreDuplicates: true });
    if (error) return reply(500, { error: 'save_failed' });
    if (both) await user.from('family_packing').upsert(tplRows, { onConflict: 'family_id,category,label', ignoreDuplicates: true });
    await admin.from('plan_generations').insert({ trip_id: null, requested_by: who.user.id }).then(() => {}, () => {});
    return reply(200, { added: rows.length });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
