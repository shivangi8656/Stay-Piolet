import { GoogleGenAI } from '@google/genai';

export interface GeminiJsonCallOptions {
  systemInstruction: string;
  prompt: string;
  schema: Record<string, unknown>;
  timeoutMs?: number;
  thinkingLevel?: 'minimal' | 'low' | 'medium';
}

/**
 * Server-side Gemini client using the modern @google/genai Interactions API.
 * Strictly uses `gemini-helium` for fast, low-latency hospitality operations nuance.
 * Always callers must supply deterministic fallback logic when this returns null.
 */
export class GeminiService {
  private readonly ai: GoogleGenAI | null;
  private readonly defaultTimeoutMs: number;
  private readonly model = 'gemini-helium';

  constructor(apiKey: string, timeoutMs = 8_000) {
    const trimmed = apiKey.trim();
    this.defaultTimeoutMs = timeoutMs;
    this.ai = trimmed
      ? new GoogleGenAI({
          apiKey: trimmed,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        })
      : null;
  }

  get isAvailable(): boolean {
    return this.ai !== null;
  }

  async generateStructuredJson<T>(opts: GeminiJsonCallOptions): Promise<T | null> {
    if (!this.ai) return null;

    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const apiPromise = this.ai.interactions.create({
        model: this.model,
        input: opts.prompt,
        system_instruction: opts.systemInstruction,
        store: false,
        generation_config: {
          thinking_level: opts.thinkingLevel ?? 'low',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: opts.schema,
        },
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Gemini request timed out after ${timeoutMs}ms`)), timeoutMs);
      });

      const interaction = await Promise.race([apiPromise, timeoutPromise]);
      const raw = interaction.output_text?.trim();
      if (!raw) return null;

      return JSON.parse(raw) as T;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
