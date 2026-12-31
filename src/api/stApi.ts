import { getContext } from '@/st/context';

/**
 * ST-API(apiVault)桥接:百宝书只读使用 ST-API 的渠道,增删改在 ST-API 面板里做。
 * 并向 ST-API 注册三个消费方(摘要/总结/对话),通过 extensionRoutes 双向同步路由。
 */

export type StApiTask = 'summary' | 'resummary' | 'chat';

export interface StApiProfile {
  id: string;
  name: string;
  url: string;
  key: string;
  model: string;
  models: string[];
}

export interface StApiRoute {
  profileId: string;
  model: string;
}

export interface StApiConsumerDef {
  task: StApiTask;
  extId: string;
  name: string;
  desc: string;
  order: number;
}

export const STAPI_CONSUMERS: StApiConsumerDef[] = [
  { task: 'summary', extId: 'baibai-book-summary', name: '柏宝书 · 摘要', desc: '楼层摘要与摘要模块', order: 60 },
  { task: 'resummary', extId: 'baibai-book-resummary', name: '柏宝书 · 总结', desc: '压缩总结与二次总结', order: 61 },
  { task: 'chat', extId: 'baibai-book-chat', name: '柏宝书 · 对话', desc: '对话页的自由对话、纠正变量、初始化', order: 62 },
];

interface VaultLike {
  profiles?: unknown;
  extensionRoutes?: Record<string, unknown>;
}

function readVault(): VaultLike | null {
  try {
    const ctx = getContext() as { extensionSettings?: Record<string, unknown> } | null;
    const v = ctx?.extensionSettings?.apiVault;
    return v && typeof v === 'object' ? (v as VaultLike) : null;
  } catch {
    return null;
  }
}

/** ST-API 是否存在且已初始化(有 apiVault.profiles 数组;空数组也算,表示已安装但没渠道) */
export function isStApiAvailable(): boolean {
  const v = readVault();
  return !!v && Array.isArray(v.profiles);
}

/** 只读读取 ST-API 已保存的渠道列表 */
export function readStApiProfiles(): StApiProfile[] {
  const v = readVault();
  const raw = Array.isArray(v?.profiles) ? (v!.profiles as unknown[]) : [];
  const out: StApiProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    const url = typeof p.url === 'string' ? p.url.trim() : '';
    if (!id || !url || seen.has(id)) continue;
    seen.add(id);
    const models = Array.isArray(p.models)
      ? [...new Set(p.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).map(m => m.trim()))]
      : [];
    const model = (typeof p.model === 'string' && p.model.trim()) || models[0] || '';
    out.push({
      id,
      name: (typeof p.name === 'string' && p.name.trim()) || url,
      url,
      key: typeof p.key === 'string' ? p.key.trim() : '',
      model,
      models,
    });
  }
  return out;
}

function routeOf(v: VaultLike | null, extId: string): StApiRoute {
  const routes = v?.extensionRoutes;
  const r = routes && typeof routes === 'object' ? routes[extId] : undefined;
  if (!r || typeof r !== 'object') return { profileId: '', model: '' };
  const rr = r as Record<string, unknown>;
  return {
    profileId: typeof rr.profileId === 'string' ? rr.profileId.trim() : '',
    model: typeof rr.model === 'string' ? rr.model.trim() : '',
  };
}

/** 读某任务在 ST-API 里的路由 */
export function readStApiRoute(task: StApiTask): StApiRoute {
  const def = STAPI_CONSUMERS.find(d => d.task === task);
  if (!def) return { profileId: '', model: '' };
  return routeOf(readVault(), def.extId);
}

/** 写某任务的路由到 ST-API;内容没变返回 false */
export function writeStApiRoute(task: StApiTask, route: StApiRoute): boolean {
  const def = STAPI_CONSUMERS.find(d => d.task === task);
  const v = readVault();
  if (!def || !v || !Array.isArray(v.profiles)) return false;
  if (!v.extensionRoutes || typeof v.extensionRoutes !== 'object') v.extensionRoutes = {};
  const next = { profileId: route.profileId.trim(), model: route.model.trim() };
  const prev = routeOf(v, def.extId);
  if (prev.profileId === next.profileId && prev.model === next.model) return false;
  v.extensionRoutes[def.extId] = next;
  try {
    getContext()?.saveSettingsDebounced?.();
  } catch {
    /* ignore */
  }
  try {
    const target = (typeof window !== 'undefined' ? window : globalThis) as unknown as {
      dispatchEvent?: (e: Event) => boolean;
    };
    target.dispatchEvent?.(
      new CustomEvent('stapi:route-updated-from-ext', { detail: { extId: def.extId, ...next } }),
    );
  } catch {
    /* ignore */
  }
  return true;
}

/** 向 ST-API 注册三个消费方(摘要/总结/对话),让 ST-API 的「拓展路由」页能快捷切换 */
export function registerStApiConsumers(
  getRoute: (task: StApiTask) => StApiRoute,
  onRouteChange: (task: StApiTask, route: StApiRoute) => void,
): void {
  if (typeof window === 'undefined') return;
  const g = window as unknown as { __STAPI_CONSUMERS__?: Record<string, unknown> };
  const reg = (g.__STAPI_CONSUMERS__ ||= {});
  for (const def of STAPI_CONSUMERS) {
    reg[def.extId] = {
      id: def.extId,
      name: def.name,
      desc: def.desc,
      icon: 'fa-book',
      order: def.order,
      getRoute: () => getRoute(def.task),
      onRouteChange: (next: { profileId?: string; model?: string }) => {
        onRouteChange(def.task, {
          profileId: typeof next?.profileId === 'string' ? next.profileId.trim() : '',
          model: typeof next?.model === 'string' ? next.model.trim() : '',
        });
      },
    };
  }
  try {
    window.dispatchEvent(new CustomEvent('stapi:consumers-changed'));
  } catch {
    /* ignore */
  }
}
