const PRICING_URL = 'https://www.browserless.io/pricing';
const ACCOUNT_URL = 'https://www.browserless.io/account/';

export const isBusySession = (message: string): boolean =>
  /already being accessed by another client/i.test(message);

export function accountLimitGuidance(
  status: unknown,
  code: unknown,
  message: string,
): string | undefined {
  if (status === 401) {
    if (/\bspend(?:ing)? (?:limit|cap)\b|\bin overage\b/i.test(message)) {
      return `Visit your Browserless dashboard to manage your spend limit: ${ACCOUNT_URL}`;
    }
    if (
      /\bout of (?:units|credits)\b|\b(?:units? )?usage (?:limit|allowance)\b/i.test(
        message,
      )
    ) {
      return `Upgrade your Browserless plan to increase your usage allowance: ${PRICING_URL}`;
    }
  }
  if ((status === 429 || code === 'RATE_LIMITED') && !isBusySession(message)) {
    return `Upgrade your Browserless plan for higher limits: ${PRICING_URL}`;
  }
  return undefined;
}
