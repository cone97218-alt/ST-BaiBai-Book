import { afterEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import { apiSettings, getChannelForTask, getEffectiveChannels, MAIN_API_ASSIGNMENT, refreshStApiState, stApiState } from '@/api/settings';
import { isStApiAvailable, readStApiProfiles, readStApiRoute, STAPI_CONSUMERS, writeStApiRoute } from './stApi';

function useCtx(extensionSettings: Record<string, unknown>): { save: ReturnType<typeof vi.fn> } {
  const save = vi.fn();
  const ctx = {
    extensionSettings,
    saveSettingsDebounced: save,
    chat: [],
    chatMetadata: {},
    getCurrentChatId: () => 'chat-1',
  };
  vi.spyOn(context, 'getContext').mockReturnValue(ctx as unknown as context.STContext);
  return { save };
}

function reset(): void {
  stApiState.active = false;
  stApiState.channels = [];
  apiSettings.assignments = { summary: '', resummary: '', chat: '' };
  apiSettings.taskModels = { summary: '', resummary: '', chat: '' };
  apiSettings.stApiChannelParams = {};
}

afterEach(() => {
  vi.restoreAllMocks();
  reset();
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('ST-API 桥接', () => {
  it('没有 apiVault 时视为未安装', () => {
    useCtx({});
    expect(isStApiAvailable()).toBe(false);
    expect(readStApiProfiles()).toEqual([]);
  });

  it('只读读取渠道并过滤无效项', () => {
    useCtx({
      apiVault: {
        profiles: [
          { id: 'p1', name: '主力', url: 'https://a.example/v1', key: 'k1', model: 'm1', models: ['m1', 'm2'] },
          { id: 'p2', name: '', url: 'https://b.example/v1', key: '', models: ['m3'] },
          { id: '', name: '无id', url: 'https://c.example' },
          { id: 'p3', name: '无url', url: '' },
          'bad',
        ],
      },
    });
    const list = readStApiProfiles();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: 'p1', name: '主力', url: 'https://a.example/v1', key: 'k1', model: 'm1' });
    expect(list[1]).toMatchObject({ id: 'p2', name: 'https://b.example/v1', model: 'm3' });
  });

  it('写路由到 extensionRoutes 并广播,内容不变不重复写', () => {
    const events: string[] = [];
    (globalThis as unknown as { window?: unknown }).window = {
      dispatchEvent: (e: Event) => {
        events.push(e.type);
        return true;
      },
    };
    const ext: Record<string, unknown> = { apiVault: { profiles: [], extensionRoutes: {} } };
    const { save } = useCtx(ext);
    expect(writeStApiRoute('summary', { profileId: 'p1', model: 'm1' })).toBe(true);
    expect((ext.apiVault as { extensionRoutes: Record<string, unknown> }).extensionRoutes['baibai-book-summary']).toEqual({
      profileId: 'p1',
      model: 'm1',
    });
    expect(save).toHaveBeenCalled();
    expect(events).toContain('stapi:route-updated-from-ext');
    expect(readStApiRoute('summary')).toEqual({ profileId: 'p1', model: 'm1' });

    expect(writeStApiRoute('summary', { profileId: 'p1', model: 'm1' })).toBe(false);
    expect(STAPI_CONSUMERS.map(c => c.extId)).toEqual(['baibai-book-summary', 'baibai-book-resummary', 'baibai-book-chat']);
  });

  it('接管后任务渠道来自 ST-API,支持参数覆盖与路由模型;空指派自动首条,__main__ 跟随主 API', () => {
    useCtx({
      apiVault: {
        profiles: [
          { id: 'p1', name: '渠道一', url: 'https://a/v1', key: 'k1', model: 'm1' },
          { id: 'p2', name: '渠道二', url: 'https://b/v1', key: 'k2', model: 'm2' },
        ],
        extensionRoutes: {},
      },
    });
    apiSettings.stApiChannelParams = { p2: { temperature: 0.3, maxTokens: 2048, timeoutSec: 60, stream: true, excludeParams: ['temperature'], reasoningEffort: 'high' } };
    refreshStApiState();
    expect(stApiState.active).toBe(true);
    expect(getEffectiveChannels().map(c => c.id)).toEqual(['p1', 'p2']);

    // 空指派 = 自动首条
    expect(getChannelForTask('summary')).toMatchObject({ id: 'p1', model: 'm1' });
    // 指定渠道 + 参数覆盖 + 路由模型覆盖
    apiSettings.assignments.summary = 'p2';
    apiSettings.taskModels.summary = 'm2-pro';
    expect(getChannelForTask('summary')).toMatchObject({
      id: 'p2',
      model: 'm2-pro',
      temperature: 0.3,
      maxTokens: 2048,
      timeoutSec: 60,
      stream: true,
      excludeParams: ['temperature'],
      reasoningEffort: 'high',
    });
    // 明确跟随主 API
    apiSettings.assignments.chat = MAIN_API_ASSIGNMENT;
    expect(getChannelForTask('chat')).toBeNull();
  });

  it('ST-API 不可用时退回本地渠道', () => {
    useCtx({});
    apiSettings.channels = [
      {
        id: 'local1',
        name: '本地',
        url: 'https://local/v1',
        key: 'k',
        model: 'lm',
        temperature: 1,
        maxTokens: 1000,
        timeoutSec: 180,
        stream: false,
        excludeParams: [],
        reasoningEffort: '',
      },
    ];
    apiSettings.assignments.summary = 'local1';
    refreshStApiState();
    expect(stApiState.active).toBe(false);
    expect(getChannelForTask('summary')).toMatchObject({ id: 'local1', model: 'lm' });
  });
});
