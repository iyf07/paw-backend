import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { geminiFetch } from '../_shared/gemini.ts';
import { fitContext, scoreEntries } from '../_shared/fit.ts';

// A long list of NEW idea suggestions for a trip, written by Gemini; members pick the ones they like and the app saves them as
// ideas. The browser sends {tripId, request, lang}; everything the model sees is read here with the caller's own permissions (RLS).
// No names or contact details go to the model: the place, the group's interests / diets / scales, the dogs' traits, the titles
// that already exist (so it never repeats them) and the member's own free-text request. Nothing is written to the trip here.
const CATS = ['outdoors', 'food', 'coffee', 'sights', 'shopping', 'fun', 'drinks'];
const MODEL = Deno.env.get('GEMINI_PLAN_MODEL') ?? Deno.env.get('GEMINI_MODEL') ?? 'gemini-flash-latest';
const DAILY_GENERATIONS_PER_USER = 60;
const WANT = 20; // per call at most; the app asks for small batches so the first ones show quickly

// the street part of an address (number + street), lower case, no punctuation
const streetKey = (a: string) => keyOf(a.split(',')[0] ?? '');
const keyOf = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');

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
    if (raw.length > 2048) return reply(400, { error: 'invalid_request' });
    let body: { tripId?: unknown; request?: unknown; lang?: unknown; count?: unknown; more?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const tripId = typeof body.tripId === 'string' ? body.tripId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    const want = Math.min(WANT, Math.max(1, Math.round(Number(body.count)) || WANT));
    const more = body.more === true; // a later batch of the same search: not counted again
    const request = (typeof body.request === 'string' ? body.request : '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!/^[0-9a-f-]{36}$/.test(tripId)) return reply(400, { error: 'invalid_request' });

    const opts = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };
    const user = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, serviceKey, opts);
    const { data: who } = await user.auth.getUser();
    if (!who.user) return reply(401, { error: 'unauthorized' });

    const { data: trip } = await user.from('trips').select('id, place, lat, lon, tz, start_date, end_date').eq('id', tripId).maybeSingle();
    if (!trip) return reply(403, { error: 'forbidden' });
    const { data: me } = await user.from('trip_members').select('user_id').eq('trip_id', tripId).eq('user_id', who.user.id).maybeSingle();
    if (!me) return reply(403, { error: 'forbidden' });

    const { count } = await admin.from('plan_generations').select('id', { count: 'exact', head: true }).eq('requested_by', who.user.id).gte('created_at', new Date(Date.now() - 86_400_000).toISOString());
    if (!more && (count ?? 0) >= DAILY_GENERATIONS_PER_USER) return reply(429, { error: 'rate_limited' });
    if (more) { // a later batch needs the first one of the same search from the last 15 minutes
      const { count: recent } = await admin.from('plan_generations').select('id', { count: 'exact', head: true }).eq('requested_by', who.user.id).eq('trip_id', tripId).gte('created_at', new Date(Date.now() - 900_000).toISOString());
      if ((recent ?? 0) === 0) return reply(429, { error: 'rate_limited' });
    }

    const [{ data: items }, { data: members }, { data: tdogs }, { data: seenRows }] = await Promise.all([
      user.from('items').select('title, addr').eq('trip_id', tripId), // every title and address, deleted ones too: no repeats
      user.from('trip_members').select('profiles(interests, diet, walking, pace, spending)').eq('trip_id', tripId),
      user.from('trip_dogs').select('dogs(weight_lb, energy, temp, with_dogs, with_people, alone, car, recall_level, interests)').eq('trip_id', tripId),
      admin.from('ai_suggested').select('title_key').eq('trip_id', tripId).limit(500),
    ]);
    const have = new Set<string>([...(items ?? []).map((i: { title: string }) => keyOf(String(i.title))), ...(seenRows ?? []).map((r: { title_key: string }) => r.title_key)]);
    // the same place under a slightly different name (one name inside the other) or at the same street address counts as already there
    const haveAddr = new Set<string>((items ?? []).map((i: { addr?: string | null }) => streetKey(String(i.addr ?? ''))).filter((k: string) => k.length >= 6));
    const haveKeys = [...have].filter((k) => k.length >= 4);
    const isDup = (k: string, addr: string) => have.has(k) || haveAddr.has(streetKey(addr)) || (k.length >= 4 && haveKeys.some((h) => h.includes(k) || k.includes(h)));
    const avoid = (items ?? []).map((i: { title: string }) => String(i.title).slice(0, 60)).slice(0, 80);
    const people = (members ?? []).map((m: { profiles: Record<string, unknown> | null }) => m.profiles).filter(Boolean).slice(0, 12);
    const dogs = (tdogs ?? []).map((d: { dogs: Record<string, unknown> | null }) => d.dogs).filter(Boolean).slice(0, 6);

    const context = {
      place: String(trip.place).slice(0, 80),
      trip_dates: [trip.start_date, trip.end_date],
      people_scales_1_to_5: people,
      dogs_scales_1_to_5: dogs,
      already_have_or_suggested_before_do_not_repeat: avoid,
      request: request || null,
    };
    const system = `You suggest MANY different things to do on a dog-friendly group trip, as a pool the group can pick from, and return JSON only. Write "why" in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. Give ${want} varied ideas (food, coffee, outdoors, sights, shopping, fun, drinks) that suit the people's interests, diets and pace and the dogs (dog safety and comfort first). Rules: "title" is only the plain name of the real place or of the activity itself, no adjectives, never invented; "where" is the full street address of that exact real place (number, street, city, state, ZIP) in the same city or within 30 miles of the trip place, otherwise leave the idea out; "why" is one short sentence. Anything with a specific time (an event, a market day, a class, a show, tide or sunset timing, a reservation window, opening hours that matter) MUST put that time in "time_note" (for example "Saturdays 8:00-14:00" or "Dec 6, 18:00"), in the reply language; leave "time_note" empty when the idea can be done any time.  Do not repeat or rename anything in already_have_or_suggested_before_do_not_repeat, and do not repeat yourself. Respect the member's "request" when there is one.`;

    const res = await geminiFetch(MODEL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.9,
          maxOutputTokens: 8000,
          thinkingConfig: { thinkingBudget: 0 }, // no hidden thinking: it only slows the answer and eats the output budget
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
              title: { type: 'STRING' }, cat: { type: 'STRING', enum: CATS }, where: { type: 'STRING' }, why: { type: 'STRING' }, time_note: { type: 'STRING' },
            }, required: ['title', 'cat', 'where', 'why'] } } },
            required: ['items'],
          },
        },
      }),
      signal: AbortSignal.timeout(100_000),
    });
    if (!res.ok) return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    const out = await res.json();
    const text = out?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    let parsed: { items?: { title?: unknown; cat?: unknown; where?: unknown; why?: unknown; time_note?: unknown }[] };
    try { parsed = JSON.parse(text); } catch { return reply(502, { error: 'bad_model_output' }); }

    const kept: { title: string; cat: string; where: string; why: string; time_note: string; score?: number; score_note?: string }[] = [];
    for (const i of parsed.items ?? []) {
      if (typeof i?.title !== 'string' || typeof i?.where !== 'string') continue;
      const title = i.title.replace(/\s+/g, ' ').trim().slice(0, 80);
      const where = i.where.replace(/\s+/g, ' ').trim().slice(0, 160);
      const k = keyOf(title);
      if (!title || !k || isDup(k, where) || where.length < 10 || !/\d/.test(where)) continue; // new, and a street address
      have.add(k);
      kept.push({ title, cat: CATS.includes(String(i.cat)) ? String(i.cat) : 'sights', where, why: typeof i.why === 'string' ? i.why.slice(0, 180) : '', time_note: typeof i.time_note === 'string' ? i.time_note.trim().slice(0, 120) : '' });
    }
    if (kept.length === 0) return reply(502, { error: 'bad_model_output' });
    // the same scorer as the audit of existing entries, so the same entry always gets the same score
    const { people: ppl, dogs: dgs } = await fitContext(user, tripId);
    const fits = await scoreEntries({ geminiKey, model: MODEL, lang, place: String(trip.place), people: ppl, dogs: dgs, entries: kept.map((k) => ({ title: k.title, cat: k.cat, address: k.where, note: [k.time_note, k.why].filter(Boolean).join('\n') })) });
    kept.forEach((k, n) => { k.score = fits?.[n].score ?? 5; k.score_note = fits?.[n].note ?? ''; });
    kept.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    if (!more) await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    await admin.from('ai_suggested').upsert(kept.map((k) => ({ trip_id: tripId, title_key: keyOf(k.title) })), { onConflict: 'trip_id,title_key', ignoreDuplicates: true });
    return reply(200, { items: kept, model: MODEL });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
