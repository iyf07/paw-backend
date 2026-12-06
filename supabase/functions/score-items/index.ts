import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { fitContext, scoreEntries } from '../_shared/fit.ts';

// Scores the entries a trip already has (0-10) against the group's and the dogs' preferences, with Gemini, and stores the score
// and a one-line reason on each entry. Nothing is removed: the members decide what to keep. The browser sends {tripId, request, lang}; everything the model sees is read here with the caller's own permissions (RLS).
// No names or contact details go to the model: the place, the group's interests / diets / scales, the dogs' traits, the titles
// that already exist (so it never repeats them) and the member's own free-text request. Nothing is written to the trip here.
const CATS = ['outdoors', 'food', 'coffee', 'sights', 'shopping', 'fun', 'drinks'];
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
    if (raw.length > 1024) return reply(400, { error: 'invalid_request' });
    let body: { tripId?: unknown; lang?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const tripId = typeof body.tripId === 'string' ? body.tripId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    if (!/^[0-9a-f-]{36}$/.test(tripId)) return reply(400, { error: 'invalid_request' });

    const opts = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };
    const user = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, serviceKey, opts);
    const { data: who } = await user.auth.getUser();
    if (!who.user) return reply(401, { error: 'unauthorized' });
    const { data: trip } = await user.from('trips').select('id, place').eq('id', tripId).maybeSingle();
    if (!trip) return reply(403, { error: 'forbidden' });
    const { data: me } = await user.from('trip_members').select('user_id').eq('trip_id', tripId).eq('user_id', who.user.id).maybeSingle();
    if (!me) return reply(403, { error: 'forbidden' });

    const { count } = await admin.from('plan_generations').select('id', { count: 'exact', head: true }).eq('requested_by', who.user.id).gte('created_at', new Date(Date.now() - 86_400_000).toISOString());
    if ((count ?? 0) >= DAILY_GENERATIONS_PER_USER) return reply(429, { error: 'rate_limited' });

    const { data: items } = await user.from('items').select('id, title, cat, addr, notes, type').eq('trip_id', tripId).is('deleted_at', null).not('type', 'in', '(stay,transit)').limit(60);
    const list = (items ?? []) as { id: string; title: string; cat: string | null; addr: string; notes: string }[];
    if (list.length === 0) return reply(200, { scored: 0 });
    const { people, dogs } = await fitContext(user, tripId);
    const fits = await scoreEntries({ geminiKey, model: MODEL, lang, place: String(trip.place), people, dogs, entries: list.map((i) => ({ title: String(i.title), cat: i.cat, address: String(i.addr ?? ''), note: String(i.notes ?? '') })) });
    if (!fits) return reply(502, { error: 'model_error' });
    let scored = 0;
    for (let n = 0; n < list.length; n++) {
      const { error } = await admin.from('items').update({ fit_score: fits[n].score, fit_note: fits[n].note || null }).eq('id', list[n].id).eq('trip_id', tripId);
      if (!error) scored += 1;
    }
    if (scored === 0) return reply(502, { error: 'bad_model_output' });
    await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    return reply(200, { scored });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
