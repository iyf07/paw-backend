// One way to call Gemini for every AI feature: if the chosen model is out of quota (429), unknown (404) or down (5xx), the next model
// on the list is tried, so the free-tier daily limit of one model does not stop the app. `GEMINI_FALLBACK_MODELS` (comma separated)
// overrides the list; the chosen model always goes first.
const FALLBACKS = (Deno.env.get('GEMINI_FALLBACK_MODELS') ?? 'gemini-3.1-flash-lite,gemini-3.1-flash-lite-preview,gemini-flash-latest').split(',').map((s) => s.trim()).filter(Boolean);

export async function geminiFetch(model: string, init: RequestInit, timeoutMs = 100_000): Promise<Response> {
  const models = [model, ...FALLBACKS.filter((m) => m !== model)];
  let last: Response | null = null;
  let lastErr: unknown = null;
  for (const m of models) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      last = res;
      if (![404, 429, 500, 502, 503, 504].includes(res.status)) return res; // a bad request will not get better on another model
    } catch (e) {
      lastErr = e;
    }
  }
  if (last) return last;
  throw lastErr ?? new Error('gemini_unreachable');
}
