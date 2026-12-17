import Anthropic from '@anthropic-ai/sdk';

import { env } from '../../utils/env';

let client: Anthropic | null = null;

/**
 * Shared Anthropic client, created on first use so importing this module never fails when the key is unset.
 *
 * Callers should check `IS_AI_SUMMARY_CONFIGURED()` before using it.
 */
export const getAnthropicClient = (): Anthropic => {
  client ??= new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') });

  return client;
};
