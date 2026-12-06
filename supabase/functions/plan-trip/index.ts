import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

// A whole-trip draft schedule written by Gemini, for the trip leader to review and then add to the plan. The browser sends
// {tripId, request, lang}; everything the model sees is read here with the caller's own permissions (RLS), so nobody can ask
// about a trip they lead nowhere. No names, addresses or contact details go to the model: the place, dates, weather, the
// group's travel scales / interests / diets, each dog's traits, what is already planned, and the leader's own free-text request.
// Nothing is written to the plan here: the app shows the draft and inserts the entries the leader accepts.
const CATS = ['outdoors', 'food', 'coffee', 'sights', 'shopping', 'fun', 'drinks']; // stays and transit are the group's own business
const MODEL = Deno.env.get('GEMINI_PLAN_MODEL') ?? Deno.env.get('GEMINI_MODEL') ?? 'gemini-flash-latest';
const DAILY_GENERATIONS_PER_USER = 10;
const MAX_DAYS = 14;
const MAX_PER_DAY = 6;
const MIN_START = 6 * 60;   // nothing before 06:00
const MAX_END = 23 * 60;    // nothing after 23:00

type Item = { type: string; title: string; cat: string | null; date: string | null; start_min: number | null; end_min: number | null; confirmed: boolean; stay_from: string | null; stay_to: string | null; deleted_at: string | null };
type Draft = { day?: unknown; title?: unknown; cat?: unknown; start_min?: unknown; end_min?: unknown; why?: unknown; where?: unknown; score?: unknown; score_note?: unknown };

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
    let body: { tripId?: unknown; request?: unknown; lang?: unknown; from?: unknown; to?: unknown; fromDay?: unknown; toDay?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const tripId = typeof body.tripId === 'string' ? body.tripId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    const request = (typeof body.request === 'string' ? body.request : '').replace(/\s+/g, ' ').trim().slice(0, 600);
    // the leader's daily window (minutes after midnight): nothing is planned before "from" or after "to"
    const num = (v: unknown, d: number) => (Number.isInteger(v) ? Math.min(MAX_END, Math.max(MIN_START, v as number)) : d);
    let from = num(body.from, MIN_START), to = num(body.to, MAX_END);
    if (to - from < 120 && body.fromDay == null) { from = MIN_START; to = MAX_END; }
    const dayNo = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
    const fromDay = dayNo(body.fromDay) ?? 0;
    if (!/^[0-9a-f-]{36}$/.test(tripId)) return reply(400, { error: 'invalid_request' });

    const opts = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };
    const user = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, serviceKey, opts);
    const { data: who } = await user.auth.getUser();
    if (!who.user) return reply(401, { error: 'unauthorized' });

    // any member of the trip can ask for a draft (everyone edits the plan), and must be able to see it (RLS)
    const { data: trip } = await user.from('trips').select('id, place, lat, lon, tz, start_date, end_date, creator_id').eq('id', tripId).maybeSingle();
    if (!trip) return reply(403, { error: 'forbidden' });
    const { data: me } = await user.from('trip_members').select('user_id').eq('trip_id', tripId).eq('user_id', who.user.id).maybeSingle();
    if (!me) return reply(403, { error: 'forbidden' });

    const days: string[] = [];
    for (let d = new Date(`${trip.start_date}T00:00:00Z`); d <= new Date(`${trip.end_date}T00:00:00Z`) && days.length < MAX_DAYS; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    if (days.length === 0) return reply(400, { error: 'invalid_request' });
    const toDay = Math.min(days.length - 1, Math.max(fromDay, dayNo(body.toDay) ?? days.length - 1));
    // the planning range: from "fromDay at from" to "toDay at to"; the days in between use a normal day
    const windowOf = (d: number) => (d < fromDay || d > toDay ? null : { lo: d === fromDay ? from : 8 * 60, hi: d === toDay ? to : 22 * 60 });

    // a simple guard against runaway use: generations per person per day
    const { count } = await admin.from('plan_generations').select('id', { count: 'exact', head: true }).eq('requested_by', who.user.id).gte('created_at', new Date(Date.now() - 86_400_000).toISOString());
    if ((count ?? 0) >= DAILY_GENERATIONS_PER_USER) return reply(429, { error: 'rate_limited' });

    // context, all read with the caller's permissions
    const [{ data: items }, { data: members }, { data: tdogs }] = await Promise.all([
      user.from('items').select('type, title, cat, date, start_min, end_min, confirmed, stay_from, stay_to, deleted_at').eq('trip_id', tripId),
      user.from('trip_members').select('profiles(interests, diet, morning, noise, walking, temperature, pace, spending)').eq('trip_id', tripId),
      user.from('trip_dogs').select('dogs(weight_lb, energy, temp, with_dogs, with_people, alone, car, recall_level, interests)').eq('trip_id', tripId),
    ]);
    const people = (members ?? []).map((m: { profiles: Record<string, unknown> | null }) => m.profiles).filter(Boolean).slice(0, 12);
    const dogs = (tdogs ?? []).map((d: { dogs: Record<string, unknown> | null }) => d.dogs).filter(Boolean).slice(0, 6);
    const idx = (iso: string | null) => (iso ? days.indexOf(iso) : -1);
    const existing = ((items ?? []) as Item[]).filter((i) => !i.deleted_at).map((i) => ({
      type: i.type, title: String(i.title).slice(0, 60), cat: i.cat, day: idx(i.date), start_min: i.start_min, end_min: i.end_min, confirmed: i.confirmed,
      stay_days: i.type === 'stay' ? [idx(i.stay_from), idx(i.stay_to)] : null,
    })).slice(0, 60);
    const busy = existing.filter((i) => i.confirmed && i.day >= 0 && i.start_min != null && i.end_min != null && i.type !== 'stay') as { day: number; start_min: number; end_min: number }[];

    let weather: Record<string, unknown> | null = null;
    if (trip.lat != null && trip.lon != null) {
      try {
        const w = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${trip.lat}&longitude=${trip.lon}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&timezone=${encodeURIComponent(trip.tz || 'auto')}&start_date=${days[0]}&end_date=${days[days.length - 1]}`, { signal: AbortSignal.timeout(5000) });
        if (w.ok) {
          const j = await w.json();
          weather = Object.fromEntries((j.daily?.time ?? []).map((d: string, n: number) => [d, { hi_f: j.daily.temperature_2m_max?.[n] ?? null, lo_f: j.daily.temperature_2m_min?.[n] ?? null, rain_pct: j.daily.precipitation_probability_max?.[n] ?? null }]));
        }
      } catch { /* weather is optional (it is also unavailable past the forecast range) */ }
    }

    const context = {
      place: String(trip.place).slice(0, 80),
      days: days.map((date, day) => ({ day, date, weekday: new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }), weather: weather?.[date] ?? null })),
      people_scales_1_to_5: people,
      dogs_scales_1_to_5: dogs,
      already_planned: existing,
      plan_only_these_days: days.map((_, d) => ({ day: d, window: windowOf(d) })).filter((x) => x.window),
      leader_request: request || null,
    };
    const scales = 'People: morning 1=up at dawn..5=night owl; noise 1=quiet..5=lively crowds; walking 1=hates walking..5=hardcore hiker; temperature 1=loves heat..5=loves cold; pace 1=very relaxed..5=packed itinerary; spending 1=frugal..5=lavish. Dogs: energy 1=couch potato..5=very high; temp 1=feels cold easily..5=overheats easily; with_dogs / with_people 1=nervous..5=very social; alone 1=cannot be left alone..5=fine alone; car 1=carsick..5=loves rides; recall_level 1..5 off-leash reliability. A missing value is unknown: assume 3.';
    const system = `You plan a dog-friendly group trip day by day and return a draft schedule as JSON only. Write titles, "why" and "where" in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. ${scales}
Rules, in this order of priority: (1) dog safety and comfort always win: no long walks in heat for dogs with high "temp", no leaving dogs with low "alone" without a dog-friendly option, keep drives short for dogs with low "car", lots of exercise for high "energy"; (2) follow the leader_request when there is one (what to do, what to avoid, pace, budget, must-see places); (3) fit the group's combined scales, interests and diets (compromise, do not plan for one person only); (4) match the weather (indoor or shaded options on hot or rainy days).
Score every entry 0-10 for how well it fits THIS group (the people's interests, diets, pace, walking, spending and the dogs' traits and interests). Preferences are priorities to weigh, not strict rules, and a perfect match may not exist: include a spread of scores (also ideas that fit less well), because the people choose what to keep: an entry can score high while missing one preference. 9-10 = almost a must-go; 6-8 = a must-go when there is time; 3-5 = optional, fine when there is nothing else to do; 0-2 = not recommended, a red flag (unsafe or clearly wrong for the dogs, against a diet, a strong dislike). "score_note" is one short sentence with the main reason (for 0-2: the red flag).
Schedule: 3 to ${MAX_PER_DAY} entries per day (fewer when pace is relaxed), strictly inside the window of its day in plan_only_these_days (the first day starts no earlier and the last day ends no later than its window; days not listed get nothing), with at least 20 minutes of travel or rest between entries, meals at normal meal times, a real rest in the middle of the day for relaxed groups. "day" is the index from the days list. Times are minutes after midnight; end after start. Never overlap or duplicate what is in already_planned (those entries stay). Prefer real, well-known, dog-friendly places in the destination. "title" is only the plain name of the place or of the activity itself (for example "Reading Terminal Market", "Lunch", "Dog park walk"): no adjectives, no slogans, never a name you made up for it; only suggest places you are confident exist; never invent a name or an address. "where" is the full street address of that exact real place (number, street, city, state, ZIP), in the same city or within 30 miles of the trip place (never another city or state, never an area name or a place name alone); if you cannot give a real street address for a place, leave that place out. "why" is one short sentence about why it suits this group and its dogs. cat is one of: ${CATS.join(', ')}.`;

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.6,
          maxOutputTokens: 8000,
          thinkingConfig: { thinkingBudget: 0 }, // no hidden thinking: it only slows the answer and eats the output budget
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
              day: { type: 'INTEGER' }, title: { type: 'STRING' }, cat: { type: 'STRING', enum: CATS },
              start_min: { type: 'INTEGER' }, end_min: { type: 'INTEGER' }, why: { type: 'STRING' }, where: { type: 'STRING' }, score: { type: 'INTEGER' }, score_note: { type: 'STRING' },
            }, required: ['day', 'title', 'cat', 'start_min', 'end_min', 'why', 'where', 'score', 'score_note'] } } },
            required: ['items'],
          },
        },
      }),
      signal: AbortSignal.timeout(100_000),
    });
    if (!res.ok) return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    const out = await res.json();
    const text = out?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    let parsed: { items?: Draft[] };
    try { parsed = JSON.parse(text); } catch { return reply(502, { error: 'bad_model_output' }); }

    // never trust the model: keep only sane entries, no overlaps (with the plan or each other), a cap per day
    const kept: { day: number; title: string; cat: string; start_min: number; end_min: number; why: string; where: string; score: number; score_note: string }[] = [];
    const clash = (day: number, a: number, b: number, list: { day: number; start_min: number; end_min: number }[]) => list.some((o) => o.day === day && o.start_min < b && a < o.end_min);
    const sorted = (parsed.items ?? []).filter((i) => Number.isInteger(i?.day) && Number.isInteger(i?.start_min) && Number.isInteger(i?.end_min) && typeof i?.title === 'string')
      .sort((a, b) => (a.day as number) - (b.day as number) || (a.start_min as number) - (b.start_min as number));
    for (const i of sorted) {
      const day = i.day as number, s = i.start_min as number, e = i.end_min as number, title = String(i.title).replace(/\s+/g, ' ').trim().slice(0, 80);
      const where = typeof i.where === 'string' ? i.where.replace(/\s+/g, ' ').trim() : '';
      const score = Number.isInteger(i.score) ? Math.min(10, Math.max(0, i.score as number)) : -1;
      if (score < 0) continue; // every entry comes with its score; the leader unticks what does not fit
      if (where.length < 10 || !/\d/.test(where)) continue; // a street address, not a place name
      const win = windowOf(day);
      if (!title || !win || s < win.lo || e > win.hi || e <= s) continue;
      if (kept.filter((k) => k.day === day).length >= MAX_PER_DAY) continue;
      if (clash(day, s, e, busy) || clash(day, s, e, kept)) continue;
      kept.push({ day, title, cat: CATS.includes(String(i.cat)) ? String(i.cat) : 'sights', start_min: s, end_min: e, why: typeof i.why === 'string' ? i.why.slice(0, 180) : '', where: where.slice(0, 160), score, score_note: typeof i.score_note === 'string' ? i.score_note.slice(0, 200) : '' });
    }
    if (kept.length === 0) return reply(502, { error: 'bad_model_output' });

    await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    return reply(200, { items: kept, days, model: MODEL });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
