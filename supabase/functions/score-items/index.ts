import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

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

    const [{ data: items }, { data: members }, { data: tdogs }] = await Promise.all([
      user.from('items').select('id, title, cat, addr, notes, type').eq('trip_id', tripId).is('deleted_at', null).not('type', 'in', '(stay,transit)').limit(60),
      user.from('trip_members').select('profiles(interests, diet, walking, pace, spending, noise, morning)').eq('trip_id', tripId),
      user.from('trip_dogs').select('dogs(weight_lb, energy, temp, with_dogs, with_people, alone, car, recall_level, interests)').eq('trip_id', tripId),
    ]);
    const list = (items ?? []) as { id: string; title: string; cat: string | null; addr: string; notes: string }[];
    if (list.length === 0) return reply(200, { scored: 0 });
    const people = (members ?? []).map((m: { profiles: Record<string, unknown> | null }) => m.profiles).filter(Boolean).slice(0, 12);
    const dogs = (tdogs ?? []).map((d: { dogs: Record<string, unknown> | null }) => d.dogs).filter(Boolean).slice(0, 6);
    const context = {
      place: String(trip.place).slice(0, 80),
      people_scales_1_to_5: people,
      dogs_scales_1_to_5: dogs,
      entries: list.map((i, n) => ({ n, title: String(i.title).slice(0, 80), cat: i.cat, address: String(i.addr ?? '').slice(0, 120), note: String(i.notes ?? '').slice(0, 160) })),
    };
    const system = `You audit the entries of a dog-friendly group trip against the group's preferences and return JSON only. Write "note" in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. People: morning 1=up at dawn..5=night owl; noise 1=quiet..5=lively; walking 1=hates..5=hardcore hiker; pace 1=relaxed..5=packed; spending 1=frugal..5=lavish. Dogs: energy 1=couch potato..5=very high; temp 1=feels cold..5=overheats easily; with_dogs / with_people 1=nervous..5=very social; alone 1=cannot be left alone..5=fine; car 1=carsick..5=loves rides. Missing = unknown, assume 3. Score every entry 0-10 for how well it fits THIS group. Preferences are priorities to weigh, not strict rules: an entry can score high while missing one preference. 9-10 = almost a must-go; 6-8 = a must-go when there is time; 3-5 = optional, fine when there is nothing else to do; 0-2 = not recommended, a red flag (unsafe or clearly wrong for the dogs, against a diet, a strong dislike). "note" is one short sentence with the main reason (for 0-2: the red flag). Return one result per entry, keyed by its "n".`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 6000,
          thinkingConfig: { thinkingBudget: 0 }, // no hidden thinking: it only slows the answer and eats the output budget
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { results: { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, score: { type: 'INTEGER' }, note: { type: 'STRING' } }, required: ['n', 'score', 'note'] } } }, required: ['results'] },
        },
      }),
      signal: AbortSignal.timeout(100_000),
    });
    if (!res.ok) return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    const out = await res.json();
    let parsed: { results?: { n?: unknown; score?: unknown; note?: unknown }[] };
    try { parsed = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''); } catch { return reply(502, { error: 'bad_model_output' }); }

    let scored = 0;
    for (const r of parsed.results ?? []) {
      if (!Number.isInteger(r?.n) || !Number.isInteger(r?.score)) continue;
      const it = list[r.n as number];
      if (!it) continue;
      const { error } = await admin.from('items').update({ fit_score: Math.min(10, Math.max(0, r.score as number)), fit_note: typeof r.note === 'string' ? r.note.slice(0, 200) : null }).eq('id', it.id).eq('trip_id', tripId);
      if (!error) scored += 1;
    }
    if (scored === 0) return reply(502, { error: 'bad_model_output' });
    await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    return reply(200, { scored });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
