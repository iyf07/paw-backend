// A trip's packing list for one family: the family's template plus what the AI finds missing for this place, forecast and dogs.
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
    if (raw.length > 6144) return reply(400, { error: 'invalid_request' });
    let body: { tripId?: unknown; familyId?: unknown; lang?: unknown; days?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid_request' }); }
    const tripId = typeof body.tripId === 'string' ? body.tripId : '';
    const familyId = typeof body.familyId === 'string' ? body.familyId : '';
    const lang = body.lang === 'en' ? 'en' : 'zh';
    if (!/^[0-9a-f-]{36}$/.test(tripId) || !/^[0-9a-f-]{36}$/.test(familyId)) return reply(400, { error: 'invalid_request' });
    const days = (Array.isArray(body.days) ? body.days : []).slice(0, 21).map((d: { date?: unknown; hi?: unknown; lo?: unknown; rain?: unknown }) => ({
      date: String(d.date ?? '').slice(0, 10), high_f: Math.round(Number(d.hi)), low_f: Math.round(Number(d.lo)), rain_chance_pct: d.rain == null ? null : Math.round(Number(d.rain)),
    })).filter((d: { high_f: number; low_f: number }) => Number.isFinite(d.high_f) && Number.isFinite(d.low_f));

    const opts = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };
    const user = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, serviceKey, opts);
    const { data: who } = await user.auth.getUser();
    if (!who.user) return reply(401, { error: 'unauthorized' });
    const { data: trip } = await user.from('trips').select('id, place, start_date, end_date').eq('id', tripId).maybeSingle();
    if (!trip) return reply(403, { error: 'forbidden' });
    const { data: mine } = await user.from('family_members').select('user_id').eq('family_id', familyId).eq('user_id', who.user.id).eq('status', 'accepted').maybeSingle();
    if (!mine) return reply(403, { error: 'forbidden' });

    const [{ data: template }, { data: current }, { data: members }, { data: tdogs }] = await Promise.all([
      user.from('family_packing').select('category, label, sort').eq('family_id', familyId).order('sort'),
      user.from('trip_packing').select('category, label, sort').eq('trip_id', tripId).eq('family_id', familyId),
      user.from('family_members').select('profiles(interests, diet)').eq('family_id', familyId).eq('status', 'accepted'),
      user.from('trip_dogs').select('dogs(weight_lb, energy, temp, car, interests, owner_id)').eq('trip_id', tripId),
    ]);
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const haveLabels = new Set<string>([...(current ?? []).map((r: { label: string }) => norm(r.label))]);
    let sort = Math.max(0, ...(current ?? []).map((r: { sort: number }) => r.sort)) + 1;
    const rows: { trip_id: string; family_id: string; category: string; label: string; source: string; sort: number }[] = [];
    const seen = new Set<string>();
    const push = (category: string, label: string, source: string) => {
      const k = norm(label);
      if (!category || !label || haveLabels.has(k) || seen.has(k)) return;
      seen.add(k);
      rows.push({ trip_id: tripId, family_id: familyId, category, label, source, sort: sort++ });
    };
    // 1. the family's own template, as it is
    for (const t of template ?? []) push(String(t.category), String(t.label), 'template');

    // 2. what the AI finds missing for THIS trip (the template is the list it must not repeat)
    const people = (members ?? []).map((m: { profiles: Record<string, unknown> | null }) => m.profiles).filter(Boolean).slice(0, 8);
    const dogs = (tdogs ?? []).map((d: { dogs: Record<string, unknown> | null }) => d.dogs).filter(Boolean).slice(0, 6);
    const known = [...(template ?? []), ...(current ?? [])].map((r: { category: string; label: string }) => `${r.category}: ${r.label}`).slice(0, 250);
    const context = { place: String(trip.place).slice(0, 80), dates: [trip.start_date, trip.end_date], forecast_by_day: days, people, dogs_scales_1_to_5: dogs, already_on_the_list: known };
    const system = `You complete a dog-friendly family's packing checklist for one trip and return JSON only, in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. "additions" are ONLY things that are missing from "already_on_the_list" and that this trip needs: think of the place, the dates and the forecast (cold, heat, rain, sun), the dogs' needs (food and water bowls, leash, waste bags, bed, vaccination papers, medicine, boots, cooling or warm gear, towels) and the people's needs (documents, chargers, medicine, clothing for the weather, toiletries). Never repeat or rename anything already on the list. Put each addition in a category: reuse a category name from the list when it fits, otherwise pick a clear name that is as short as possible (one or two words, but never forced). At most 25 additions, each a short plain name (at most 40 characters), no sentences.`;
    const res = await geminiFetch(MODEL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.3, maxOutputTokens: 3000, thinkingConfig: { thinkingBudget: 0 }, responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { additions: { type: 'ARRAY', items: { type: 'OBJECT', properties: { category: { type: 'STRING' }, label: { type: 'STRING' } }, required: ['category', 'label'] } } }, required: ['additions'] },
        },
      }),
    }, 60_000);
    if (res.ok) {
      const out = await res.json();
      try {
        const parsed = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text ?? '') as { additions?: { category?: unknown; label?: unknown }[] };
        for (const a of (parsed.additions ?? []).slice(0, 25)) {
          const category = typeof a?.category === 'string' ? a.category.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
          const label = typeof a?.label === 'string' ? a.label.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
          push(category, label, 'ai');
        }
      } catch { /* the template alone is still a list */ }
    } else {
      console.error('gemini', res.status, (await res.text()).slice(0, 300));
      if (rows.length === 0) return reply(res.status === 429 ? 429 : 502, { error: res.status === 429 ? 'model_rate_limited' : 'model_error' });
    }
    if (rows.length > 0) {
      const { error } = await user.from('trip_packing').upsert(rows, { onConflict: 'trip_id,family_id,category,label', ignoreDuplicates: true });
      if (error) return reply(500, { error: 'save_failed' });
    }
    await admin.from('plan_generations').insert({ trip_id: tripId, requested_by: who.user.id });
    return reply(200, { added: rows.length });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
});
