export const STOCK_DOWNLOAD_ERROR = 'Stock asset download failed.';
export const STOCK_LIBRARY_STORAGE_ERROR =
  'Failed to save the stock media asset to the local Asset Library.';
export const STOCK_CREDENTIAL_STORAGE_ERROR = 'Stock provider credential storage failed.';

const SAFE_STOCK_MESSAGES = new Set([
  STOCK_DOWNLOAD_ERROR,
  STOCK_LIBRARY_STORAGE_ERROR,
  STOCK_CREDENTIAL_STORAGE_ERROR,
  'Invalid or unauthorized API key.',
  'Rate limit reached. Try again shortly.',
  'Stock provider returned malformed JSON.',
  'Stock request timed out.',
  'Stock request was canceled.',
  'Stock search expired. Search again to see more results.',
  'Stock search is already loading.',
  'Too many stock searches.',
  'Invalid stock provider search response.',
  'Network request failed.',
  'Stock response exceeded maximum allowed size.',
  'Unexpected redirect from stock API.',
  'Redirect response missing Location header.',
  'Too many redirects while fetching stock media.',
  'Blocked stock request to disallowed destination.',
  'Blocked stock request resolving to a private or reserved network address.',
  'Storage is busy; retry shortly.',
  'Stock provider settings file is corrupted.',
  'Stock provider settings file has an invalid format.',
  'Stock provider settings were encrypted with an incompatible protector.',
  'API key contains invalid control characters.',
  'Invalid stock asset ID. Expected <provider>:<image|video>:<id>.',
  'Unsupported stock provider in stock asset ID.',
  'Unsupported media kind in stock asset ID.',
  'Invalid provider asset ID.',
  'Requested stock asset could not be found.',
  'Either stockId or item is required to download a stock asset.',
  'Downloaded stock file was empty.',
  'Downloaded stock payload is not a recognized image or video container.',
  'Downloaded stock payload content type did not match its media bytes.',
  'Existing content-addressed asset has unexpected checksum.',
  'Asset library destination escapes library root.',
  'Refusing to use non-regular file or symlink in asset library.',
  'Asset catalog path is not a regular file.',
  'Asset catalog does not contain a valid assets array.',
]);

/** Projects errors onto public messages. Callers must supply a fixed fallback. */
export function toSafeStockErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : error;
  if (typeof raw !== 'string') return fallback;
  const message = raw.trim();
  return SAFE_STOCK_MESSAGES.has(message) ||
    /^API key for (?:Pexels|Pixabay|Unsplash|Coverr) must not be empty\.$/.test(message) ||
    /^No API key configured for (?:Pexels|Pixabay|Unsplash|Coverr)\.$/.test(message) ||
    /^Stock provider returned HTTP \d{3}\.$/.test(message) ||
    /^Failed to download stock asset \(HTTP \d{3}\)\.$/.test(message)
    ? message
    : fallback;
}
