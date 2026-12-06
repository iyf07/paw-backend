// One scoring routine for every AI feature (AI ideas, AI plan, home picks, the audit of existing entries), so the same entry always
// gets the same score. Generating and scoring are separate steps: the model that writes ideas does not grade its own work.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0';

export type Entry = { title: string; cat?: string | null; address?: string; note?: string };
export type Fit = { score: number; note: string };

export async function fitContext(user: SupabaseClient, tripId: string) {
  const [{ data: members }, { data: tdogs }] = await Promise.all([
    user.from('trip_members').select('profiles(interests, diet, morning, noise, walking, temperature, pace, spending)').eq('trip_id', tripId),
    user.from('trip_dogs').select('dogs(weight_lb, energy, temp, with_dogs, with_people, alone, car, recall_level, interests)').eq('trip_id', tripId),
  ]);
  const people = (members ?? []).map((m: { profiles: Record<string, unknown> | null }) => m.profiles).filter(Boolean).slice(0, 12);
  const dogs = (tdogs ?? []).map((d: { dogs: Record<string, unknown> | null }) => d.dogs).filter(Boolean).slice(0, 6);
  return { people, dogs };
}

/** Score entries 0-10 against the group. Returns one result per entry (same order), or null when the model fails. */
export async function scoreEntries(opts: { geminiKey: string; model: string; lang: 'zh' | 'en'; place: string; people: unknown[]; dogs: unknown[]; entries: Entry[] }): Promise<Fit[] | null> {
  const { geminiKey, model, lang, place, people, dogs, entries } = opts;
  if (entries.length === 0) return [];
  const context = {
    place: place.slice(0, 80),
    people_scales_1_to_5: people,
    dogs_scales_1_to_5: dogs,
    entries: entries.map((e, n) => ({ n, title: e.title.slice(0, 80), cat: e.cat ?? null, address: (e.address ?? '').slice(0, 120), note: (e.note ?? '').slice(0, 160) })),
  };
  const system = `You audit entries of a dog-friendly group trip against the group's preferences and return JSON only. Write "note" in ${lang === 'en' ? 'English' : 'Simplified Chinese'}. People: morning 1=up at dawn..5=night owl; noise 1=quiet..5=lively; walking 1=hates..5=hardcore hiker; temperature 1=loves heat..5=loves cold; pace 1=relaxed..5=packed; spending 1=frugal..5=lavish. Dogs: energy 1=couch potato..5=very high; temp 1=feels cold..5=overheats easily; with_dogs / with_people 1=nervous..5=very social; alone 1=cannot be left alone..5=fine; car 1=carsick..5=loves rides. Missing = unknown, assume 3. Score every entry 0-10 for how well it fits THIS group. Preferences are priorities to weigh, not strict rules, and no entry has to match everything: weigh interests and diets, walking and pace, and the dogs' energy, heat/cold and social comfort. 9-10 = almost a must-go; 6-8 = a must-go when there is time; 3-5 = optional, fine when there is nothing else to do; 0-2 = not recommended, a red flag (unsafe or clearly wrong for the dogs, against a diet, a strong dislike). Judge only the entry itself, not who suggested it. "note" is one short sentence with the main reason (for 0-2: the red flag). Return one result per entry, keyed by its "n".`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 6000,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { results: { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, score: { type: 'INTEGER' }, note: { type: 'STRING' } }, required: ['n', 'score', 'note'] } } }, required: ['results'] },
        },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return null;
    const out = await res.json();
    const parsed = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text ?? '') as { results?: { n?: unknown; score?: unknown; note?: unknown }[] };
    const fits: (Fit | null)[] = entries.map(() => null);
    for (const r of parsed.results ?? []) {
      if (Number.isInteger(r?.n) && Number.isInteger(r?.score) && fits[r.n as number] === null) fits[r.n as number] = { score: Math.min(10, Math.max(0, r.score as number)), note: typeof r.note === 'string' ? r.note.slice(0, 200) : '' };
    }
    return fits.map((f) => f ?? { score: 5, note: '' });
  } catch {
    return null;
  }
}
