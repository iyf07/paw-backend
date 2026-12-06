// A short dress guide for a trip (people and dogs), from the forecast, the place and the group's temperature preferences; stored for every member.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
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
    if (raw.length > 4096) return reply(400, { error: 'invalid_request' });
    let body: { tripId?: unknown; lang?: unknown; days?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const tripId = typeof body.tripId === 'string' ? body.tripId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    if (!/^[0-9a-f-]{36}$/.test(tripId) || !Array.isArray(body.days)) return reply(400, { error: 'invalid_request' });
    const days = (body.days as { date?: unknown; hi?: unknown; lo?: unknown; rain?: unknown; sky?: unknown }[]).slice(0, 21).map((d) => ({
      date: String(d.date ?? '').slice(0, 10), high_f: Math.round(Number(d.hi)), low_f: Math.round(Number(d.lo)),
      rain_chance_pct: d.rain == null ? null : Math.round(Number(d.rain)), sky: String(d.sky ?? '').slice(0, 20),
    })).filter((d) => Number.isFinite(d.high_f) && Number.isFinite(d.low_f));
    if (days.length === 0) return reply(400, { error: 'invalid_request' });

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

    const { people, dogs } = await fitContext(user, tripId);
    const context = { place: String(trip.place).slice(0, 80), forecast_by_day: days, people_scales_1_to_5: people, dogs_scales_1_to_5: dogs };
    const system = `You write a short dress guide for a dog-friendly group trip from its forecast, and return JSON only, in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. "people": what the people should wear and bring (layers, shoes, rain gear, sun protection), judged from the real range of highs, lows and rain over all the days and the place; use the people's "temperature" scale (1=loves heat, feels the cold more; 5=loves cold, runs hot). "dogs": what the dogs need (coat or jacket when cold or wet, booties, cooling or shade and water when hot, rain gear), using their weight and "temp" scale 1=feels cold..5=overheats easily. Each is ONE short line of at most 60 characters: plain items separated by commas, no sentences, no day-by-day list.`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.4, maxOutputTokens: 600, thinkingConfig: { thinkingBudget: 0 }, responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { people: { type: 'STRING' }, dogs: { type: 'STRING' } }, required: ['people', 'dogs'] },
        },
      }),
      signal: AbortSignal.timeout(40_000),
    });
    if (!res.ok) {
      console.error('gemini', res.status, (await res.text()).slice(0, 400)); // visible in the function logs
      return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    }
    const out = await res.json();
    let parsed: { people?: unknown; dogs?: unknown };
    try { parsed = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''); } catch { return reply(502, { error: 'bad_model_output' }); }
    const peopleLine = typeof parsed.people === 'string' ? parsed.people.trim().slice(0, 300) : '';
    const dogsLine = typeof parsed.dogs === 'string' ? parsed.dogs.trim().slice(0, 300) : '';
    if (!peopleLine && !dogsLine) return reply(502, { error: 'bad_model_output' });
    await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    await admin.from('trip_dress').upsert({ trip_id: tripId, people: peopleLine, dogs: dogsLine, updated_at: new Date().toISOString() });
    return reply(200, { people: peopleLine, dogs: dogsLine });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
