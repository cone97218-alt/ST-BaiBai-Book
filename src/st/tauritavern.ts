/**
 * TauriTavern 聊天专用存储(每聊天独立 KV JSON)。
 * 对话记录等大 JSON 存在这里,不塞进聊天文件,避免聊天膨胀。
 * 非 TauriTavern 环境(拿不到接口)返回 null,由调用方降级到 localStorage。
 */

export interface TtStore {
  getJson: (arg: { namespace: string; key: string }) => Promise<unknown>;
  setJson: (arg: { namespace: string; key: string; value: unknown }) => Promise<void>;
  deleteJson: (arg: { namespace: string; key: string }) => Promise<void>;
  listKeys: (arg: { namespace: string }) => Promise<string[]>;
}

interface TtHandle {
  store?: Partial<TtStore>;
}

interface TtWindow {
  __TAURITAVERN__?: {
    ready?: Promise<unknown>;
    api?: {
      chat?: {
        current?: {
          handle?: () => TtHandle | null | undefined;
        };
      };
    };
  };
  __TAURITAVERN_MAIN_READY__?: Promise<unknown>;
}

async function getTtHandle(): Promise<TtHandle | null> {
  try {
    const w = window as unknown as TtWindow;
    const ready = w.__TAURITAVERN__?.ready ?? w.__TAURITAVERN_MAIN_READY__;
    if (ready && typeof (ready as Promise<unknown>).then === 'function') await ready;
    const api = w.__TAURITAVERN__?.api?.chat;
    const handle = api?.current?.handle?.();
    return handle ?? null;
  } catch {
    return null;
  }
}

/** 是否具备 TauriTavern 聊天存储 */
export async function hasTtChatStore(): Promise<boolean> {
  const h = await getTtHandle();
  return !!(h?.store && typeof h.store.getJson === 'function' && typeof h.store.setJson === 'function');
}

/**
 * 读当前聊天的扩展 JSON;没有/失败返回 null。
 * 注意:TauriTavern 的 getJson 对不存在的键会报 "not found" 错误(会弹错误提示),
 * 所以先 listKeys 确认键存在,不存在直接返回 null,不调用 getJson。
 */
export async function ttStoreGet(namespace: string, key: string): Promise<unknown> {
  try {
    const h = await getTtHandle();
    const store = h?.store;
    if (!store || typeof store.getJson !== 'function') return null;
    if (typeof store.listKeys === 'function') {
      try {
        const keys = await store.listKeys({ namespace });
        if (!Array.isArray(keys) || !keys.includes(key)) return null;
      } catch {
        // 命名空间不存在或列表失败:当作没有数据
        return null;
      }
    }
    return await store.getJson({ namespace, key });
  } catch {
    return null;
  }
}

/** 写当前聊天的扩展 JSON;成功返回 true */
export async function ttStoreSet(namespace: string, key: string, value: unknown): Promise<boolean> {
  try {
    const h = await getTtHandle();
    if (!h?.store || typeof h.store.setJson !== 'function') return false;
    await h.store.setJson({ namespace, key, value });
    return true;
  } catch {
    return false;
  }
}

/** 删除当前聊天的扩展 JSON */
export async function ttStoreDelete(namespace: string, key: string): Promise<boolean> {
  try {
    const h = await getTtHandle();
    if (!h?.store || typeof h.store.deleteJson !== 'function') return false;
    await h.store.deleteJson({ namespace, key });
    return true;
  } catch {
    return false;
  }
}
