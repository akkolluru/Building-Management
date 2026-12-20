import 'server-only';

import type {
  GeminiParseContext,
  GeminiParseOptions,
  GeminiParseSuccessResult,
} from '@/lib/ai/gemini-parser-types';

/**
 * Placeholder stub replaced by API-05 (Gemini Flash Multimodal Multi-Entry Parser & Sanitizer).
 */
export async function parseWithGeminiFlash(
  _ctx: GeminiParseContext,
  _options?: GeminiParseOptions,
): Promise<GeminiParseSuccessResult> {
  throw new Error('parseWithGeminiFlash is not yet implemented (pending API-05)');
}
