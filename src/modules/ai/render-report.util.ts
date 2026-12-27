/** Plain-language reasons and notification text for concept renderings. */

export interface AiRunError {
  module?: string;
  code?: string;
  message?: string;
}

export interface RenderOutcome {
  conceptName: string;
  ok: boolean;
  images: number;
  reason: string | null;
}

/** A run still unfinished after this long lost its callback (the AI service restarted, for example). */
export const STALE_RUN_MS = 30 * 60 * 1000;

const REASONS: Record<string, string> = {
  unsafe_url: 'The property photo could not be opened by the AI service.',
  validation_error: 'The property photo could not be used. Please try a JPEG or PNG photo.',
  llm_output_invalid: 'The AI could not describe this concept for the photo.',
  job_failed: 'The rendering took too long and was stopped.',
  timed_out: 'The AI service did not send a result in time.',
  insufficient_credits: 'There were not enough credits to start it.',
  image_quota_exhausted: 'The image generation limit has been reached. Please try again later.',
  image_rate_limited: 'The image generation limit has been reached. Please try again later.',
  image_key_rejected: 'The image service is not set up correctly. Our team needs to fix it.',
};
const DEFAULT_REASON = 'The image service is not available right now.';

/** Provider details such as "HTTP 401" stay in the run's aiErrors; users get a sentence. */
export function failureReason(errors?: AiRunError[] | null): string {
  const code = errors?.find((error) => error?.code)?.code;
  return (code && REASONS[code]) || DEFAULT_REASON;
}

/** The provider's own words, for admins only: billing and key problems are theirs to fix. */
export function failureDetail(errors?: AiRunError[] | null): string | null {
  return errors?.find((error) => error?.code)?.message ?? null;
}

/** "fast_casual_restaurant" -> "Fast Casual Restaurant" */
export const conceptLabel = (conceptId?: string | null) =>
  (conceptId ?? '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase()) || 'your concept';

/** ["A", "B", "C"] -> "A, B and C" */
export const joinNames = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** One message for one or several renderings, naming every concept. */
export function renderingsMessage(outcomes: RenderOutcome[], place = '') {
  const ready = outcomes.filter((item) => item.ok);
  const failed = outcomes.filter((item) => !item.ok);
  const lines: string[] = [];
  if (ready.length) {
    const count = ready.reduce((sum, item) => sum + item.images, 0);
    lines.push(
      `${count} visualization${count === 1 ? ' is' : 's are'} ready${place}: ${joinNames(ready.map((item) => item.conceptName))}.`,
    );
  }
  if (failed.length) {
    const reasons = [...new Set(failed.map((item) => item.reason).filter(Boolean))];
    lines.push(
      `We could not make the rendering${failed.length === 1 ? '' : 's'} of ${joinNames(failed.map((item) => item.conceptName))}${ready.length ? '' : place}.`,
      ...(reasons as string[]),
      'No credits were charged for failed renderings. You can try again from the AI Renderings tab.',
    );
  }
  return {
    ok: ready.length > 0,
    title: !failed.length
      ? 'AI Concept Renderings Generated'
      : ready.length
        ? 'Some AI Concept Renderings Failed'
        : 'AI Concept Renderings Failed',
    message: lines.join(' '),
  };
}
