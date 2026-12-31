import { afterEach, describe, expect, it, vi } from 'vitest';
import { ttStoreDelete, ttStoreGet, ttStoreSet } from './tauritavern';

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as unknown as { window?: unknown }).window;
});

function setupTt(store: Record<string, unknown>): void {
  const fakeStore = {
    getJson: vi.fn(async ({ key }: { namespace: string; key: string }) => store[key] ?? null),
    setJson: vi.fn(async ({ key, value }: { namespace: string; key: string; value: unknown }) => {
      store[key] = value;
    }),
    deleteJson: vi.fn(async ({ key }: { namespace: string; key: string }) => {
      delete store[key];
    }),
    listKeys: vi.fn(async () => Object.keys(store)),
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURITAVERN__: {
      ready: Promise.resolve(),
      api: { chat: { current: { handle: () => ({ store: fakeStore }) } } },
    },
  };
}

describe('TauriTavern 聊天存储封装', () => {
  it('读写删走 chat.current.handle().store', async () => {
    const store: Record<string, unknown> = {};
    setupTt(store);
    expect(await ttStoreSet('baibai-book-chat', 'threads', { free: [1] })).toBe(true);
    expect(await ttStoreGet('baibai-book-chat', 'threads')).toEqual({ free: [1] });
    expect(await ttStoreDelete('baibai-book-chat', 'threads')).toBe(true);
    expect(await ttStoreGet('baibai-book-chat', 'threads')).toBeNull();
  });

  it('键不存在时不调用 getJson(避免 not found 报错)', async () => {
    const store: Record<string, unknown> = {};
    setupTt(store);
    const fake = (globalThis as unknown as { window: { __TAURITAVERN__: { api: { chat: { current: { handle: () => { store: { getJson: ReturnType<typeof vi.fn> } } } } } } } }).window
      .__TAURITAVERN__.api.chat.current.handle().store;
    expect(await ttStoreGet('baibai-book-chat', 'threads')).toBeNull();
    expect(fake.getJson).not.toHaveBeenCalled();
  });

  it('没有 TauriTavern 接口时返回失败/空,不抛错', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {};
    expect(await ttStoreSet('x', 'y', 1)).toBe(false);
    expect(await ttStoreGet('x', 'y')).toBeNull();
    expect(await ttStoreDelete('x', 'y')).toBe(false);
  });
});
