import { expect, it, vi } from 'vitest';
import { createAgentStockTools } from './stock-tools.js';
import {
  downloadStockAssetToLibrary,
  searchStockAssets,
} from '@joy-media/project-persistence/stock-providers';

vi.mock('@joy-media/project-persistence/stock-providers', () => ({
  searchStockAssets: vi.fn(),
  downloadStockAssetToLibrary: vi.fn(),
  toPublicStockAssetItem: (item: unknown) => item,
  toSafeStockErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

it('imports only a stock result obtained in the current run and returns public attribution', async () => {
  const stockId = 'unsplash:image:fixture';
  const tools = createAgentStockTools('scratch-library', () => 'folder-proposal-id');
  const signal = new AbortController().signal;
  expect(await tools.importStock!({ stockId }, signal)).toMatchObject({ ok: false });
  expect(downloadStockAssetToLibrary).not.toHaveBeenCalled();
  vi.mocked(searchStockAssets).mockResolvedValue({
    query: 'beach',
    kind: 'image',
    page: 1,
    items: [{ id: stockId }] as never[],
    configuredProviders: ['unsplash'],
    providerErrors: [],
  });
  vi.mocked(downloadStockAssetToLibrary).mockResolvedValue({
    stockId,
    provider: 'unsplash',
    assetId: 'sha256-fixture',
    sha256: 'fixture',
    bytes: 42,
    kind: 'image',
    displayName: 'Beach',
    mimeType: 'image/jpeg',
    relativePath: 'images/fixture.jpg',
    absolutePath: 'private-library-path',
    width: 640,
    height: 360,
    alreadyInLibrary: false,
    attributionTracked: true,
    attribution: { provider: 'unsplash', author: 'Fixture Artist' },
  });
  expect(
    await tools.searchStock!({ query: 'beach', kind: 'image', limit: 48 }, signal),
  ).toMatchObject({ ok: true, items: [{ id: stockId }] });
  expect(searchStockAssets).toHaveBeenCalledWith(
    { query: 'beach', kind: 'image', provider: 'all', limit: 12 },
    { signal },
  );
  expect(await tools.importStock!({ stockId }, signal)).toMatchObject({
    ok: true,
    stockId,
    assetId: 'folder-proposal-id',
    libraryAssetId: 'sha256-fixture',
    attributionTracked: true,
    attribution: { provider: 'unsplash', author: 'Fixture Artist' },
  });
  expect(downloadStockAssetToLibrary).toHaveBeenCalledWith(
    { stockId, libraryDirectory: 'scratch-library' },
    { signal },
  );
  expect(await createAgentStockTools().importStock!({ stockId })).toMatchObject({ ok: false });
});
