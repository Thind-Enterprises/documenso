import { createHash } from 'node:crypto';

import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaContentBlockParam, BetaImageBlockParam } from '@anthropic-ai/sdk/resources/beta/messages';
import { prisma } from '@documenso/prisma';

import { AppError, AppErrorCode } from '../../../../errors/app-error';
import { type TEnvelopeAiSummaryContent, ZEnvelopeAiSummaryContentSchema } from '../../../../types/envelope-ai-summary';
import { getFileServerSide } from '../../../../universal/upload/get-file.server';
import { getAnthropicClient } from '../../anthropic';
import { pdfToImages } from '../../pdf-to-images';
import { pdfToText } from '../../pdf-to-text';
import { buildSummaryUserPrompt, SYSTEM_PROMPT } from './prompt';

/**
 * Claude Opus 5.5. Signers rely on this summary to spot risky clauses, so accuracy matters more than cost.
 * Each summary is cached per envelope, so a document is only sent to the model once.
 */
const SUMMARY_MODEL = 'claude-opus-5-5';

/**
 * Covers the model's reasoning plus the JSON summary, which is usually a few thousand tokens.
 */
const SUMMARY_MAX_TOKENS = 16_000;

/**
 * Upper bound on the document text sent to the model, roughly 30k tokens.
 */
const MAX_DOCUMENT_CHARACTERS = 120_000;

/**
 * Pages to read per envelope item. Longer documents are summarised from their first pages.
 */
const MAX_PAGES_PER_ITEM = 60;

/**
 * Below this many characters of extracted text we treat the PDF as scanned and send page images instead.
 */
const MIN_TEXT_CHARACTERS = 200;

/**
 * Scanned documents are sent as images, which is far more expensive, so cap them tighter.
 */
const MAX_SCANNED_PAGES = 15;

export type EnvelopeAiSummaryResult = {
  summary: TEnvelopeAiSummaryContent;
  generatedAt: Date;
  isCached: boolean;
};

export type GetOrCreateEnvelopeAiSummaryOptions = {
  envelopeId: string;
};

/**
 * Return the cached AI summary for an envelope, generating and storing a new one when there is none
 * or the envelope's documents have changed since it was generated.
 *
 * Callers are responsible for checking the requester may read the envelope and that AI features are enabled.
 */
export const getOrCreateEnvelopeAiSummary = async ({
  envelopeId,
}: GetOrCreateEnvelopeAiSummaryOptions): Promise<EnvelopeAiSummaryResult> => {
  const envelope = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    include: {
      documentMeta: { select: { language: true } },
      envelopeItems: {
        orderBy: { order: 'asc' },
        include: { documentData: true },
      },
      aiSummary: true,
    },
  });

  if (!envelope) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Envelope not found',
    });
  }

  const language = envelope.documentMeta.language || 'en';

  const sourceHash = createHash('sha256')
    .update(JSON.stringify({ language, items: envelope.envelopeItems.map((item) => item.documentDataId) }))
    .digest('hex');

  if (envelope.aiSummary && envelope.aiSummary.sourceHash === sourceHash) {
    const cached = ZEnvelopeAiSummaryContentSchema.safeParse(envelope.aiSummary.summary);

    if (cached.success) {
      return {
        summary: cached.data,
        generatedAt: envelope.aiSummary.updatedAt,
        isCached: true,
      };
    }
  }

  const documentContent = await buildDocumentContent({
    title: envelope.title,
    language,
    items: envelope.envelopeItems,
  });

  const response = await getAnthropicClient().beta.messages.parse({
    model: SUMMARY_MODEL,
    max_tokens: SUMMARY_MAX_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: documentContent }],
    output_config: {
      effort: 'medium',
      format: betaZodOutputFormat(ZEnvelopeAiSummaryContentSchema),
    },
    // If a safety classifier declines the request, the API retries it on another Claude model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });

  if (response.stop_reason === 'refusal') {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'This document could not be summarised.',
    });
  }

  if (response.stop_reason === 'max_tokens' || !response.parsed_output) {
    throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
      message: 'The AI summary could not be generated. Please try again.',
    });
  }

  const summary = response.parsed_output;

  // Record the model that actually answered, which differs from SUMMARY_MODEL when a fallback ran.
  const model = response.model;

  const stored = await prisma.envelopeAiSummary.upsert({
    where: { envelopeId },
    create: {
      envelopeId,
      sourceHash,
      language,
      model,
      summary,
    },
    update: {
      sourceHash,
      language,
      model,
      summary,
    },
  });

  return {
    summary,
    generatedAt: stored.updatedAt,
    isCached: false,
  };
};

type BuildDocumentContentOptions = {
  title: string;
  language: string;
  items: {
    title: string;
    documentData: Parameters<typeof getFileServerSide>[0];
  }[];
};

const buildDocumentContent = async ({
  title,
  language,
  items,
}: BuildDocumentContentOptions): Promise<BetaContentBlockParam[]> => {
  const languageName = getLanguageName(language);

  const files = await Promise.all(
    items.map(async (item) => ({
      title: item.title,
      bytes: await getFileServerSide(item.documentData),
    })),
  );

  const extracted = await Promise.all(
    files.map(async (file) => ({
      title: file.title,
      bytes: file.bytes,
      ...(await pdfToText(file.bytes, { maxPages: MAX_PAGES_PER_ITEM })),
    })),
  );

  const sections = extracted.map((file) => {
    const pagesText = file.pages
      .filter((page) => page.text.length > 0)
      .map((page) => `--- Page ${page.pageNumber} ---\n${page.text}`)
      .join('\n\n');

    return `=== ${file.title} ===\n${pagesText}`;
  });

  const fullText = sections.join('\n\n');
  const textCharacterCount = extracted.reduce(
    (total, file) => total + file.pages.reduce((sum, page) => sum + page.text.length, 0),
    0,
  );

  const hasTextLayer = textCharacterCount >= MIN_TEXT_CHARACTERS;

  if (hasTextLayer) {
    const isTruncated =
      fullText.length > MAX_DOCUMENT_CHARACTERS || extracted.some((file) => file.totalPages > MAX_PAGES_PER_ITEM);

    return [
      {
        type: 'text',
        text: buildSummaryUserPrompt({
          title,
          languageName,
          documentText: fullText.slice(0, MAX_DOCUMENT_CHARACTERS),
          isTruncated,
        }),
      },
    ];
  }

  // Scanned document: fall back to page images.
  const totalPages = extracted.reduce((total, file) => total + file.totalPages, 0);

  if (totalPages > MAX_SCANNED_PAGES) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: `This document appears to be scanned and is too long to summarise (more than ${MAX_SCANNED_PAGES} pages).`,
    });
  }

  const pageImages = (await Promise.all(extracted.map(async (file) => pdfToImages(file.bytes, { scale: 1.5 })))).flat();

  // Images go before the instructions, which is the order Claude handles best.
  return [
    ...pageImages.map<BetaImageBlockParam>((page) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/jpeg',
        data: Buffer.from(page.image).toString('base64'),
      },
    })),
    {
      type: 'text',
      text: buildSummaryUserPrompt({
        title,
        languageName,
        documentText: 'The document is scanned. Its pages are the images above this message, in order.',
        isTruncated: false,
      }),
    },
  ];
};

const getLanguageName = (languageCode: string) => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(languageCode) ?? 'English';
  } catch {
    return 'English';
  }
};
