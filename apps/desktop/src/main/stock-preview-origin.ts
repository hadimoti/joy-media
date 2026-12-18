export function stockPreviewCorsOrigin(
  origin: string | null,
  isDev: boolean,
  devRendererUrl: string,
): string | undefined {
  if (origin === 'joy-media-app://renderer') return origin;
  if (isDev && devRendererUrl === 'http://localhost:5173' && origin === devRendererUrl)
    return origin;
  return undefined;
}

export function stockPreviewCorsHeaders(
  origin: string | null,
  isDev: boolean,
  devRendererUrl: string,
): Record<string, string> {
  const allowed = stockPreviewCorsOrigin(origin, isDev, devRendererUrl);
  return { vary: 'Origin', ...(allowed ? { 'access-control-allow-origin': allowed } : {}) };
}

export function stockPreviewErrorResponse(
  status: 403 | 405 | 502,
  corsHeaders: Record<string, string>,
): Response {
  const body =
    status === 403
      ? 'Forbidden'
      : status === 405
        ? 'Method Not Allowed'
        : 'Upstream Preview Failed';
  return new Response(body, {
    status,
    headers: {
      ...corsHeaders,
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'no-store',
    },
  });
}
