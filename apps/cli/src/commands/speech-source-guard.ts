/** Surround a speech worker call with checks of its saved-project source binding. */
export async function runWithSpeechSourceGuards<T>(
  binding: { revalidate(): void } | undefined,
  run: () => Promise<T>,
): Promise<T> {
  binding?.revalidate();
  const result = await run();
  binding?.revalidate();
  return result;
}
