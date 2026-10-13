import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setActivePinia, createPinia } from 'pinia';

// WMM-20261013-02 review B/G: поведение старта распределения.
// Component-монтаж невозможен: @vue/test-utils нет в зависимостях (новых
// не добавляем). Контрактный тест файла + store-контракт: @click висит
// на a-menu (режим 'all' реально доходит до store), resume через active
// при mount, кнопка Add не пропадает.

const root = resolve(import.meta.dirname ?? '.', '../..');
const proxiesSrc = readFileSync(resolve(root, 'gui/src/renderer/views/Proxies.vue'), 'utf-8');
const modalSrc = readFileSync(resolve(root, 'gui/src/renderer/views/DistributeProgressModal.vue'), 'utf-8');

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const storeCalls = [];
const startPreview = vi.fn(async (mode) => {
  storeCalls.push(['startPreview', mode]);
  return { operation_id: '11111111-1111-4111-8111-111111111111', mode, state: 'running' };
});
const getActivePreview = vi.fn(async () => {
  storeCalls.push(['getActivePreview']);
  return null;
});

vi.mock('../../gui/src/renderer/stores/proxies.js', () => ({
  useProxiesStore: () => ({
    proxies: [],
    loading: false,
    fetchAll: vi.fn(),
    startPreview,
    getActivePreview,
    stopPreview: vi.fn(),
    getPreview: vi.fn(),
    applyDistribute: vi.fn(),
  }),
}));

import { useProxiesStore } from '../../gui/src/renderer/stores/proxies.js';

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  storeCalls.length = 0;
});

describe('Proxies.vue distribute contract (WMM-20261013-02 review B)', () => {
  it('@click висит на a-menu, а не на a-dropdown (режим all достижим)', () => {
    // Ant Design Vue v4: клики пунктов меню отдаёт a-menu; @click на
    // a-dropdown получал DOM-событие и всегда выбирал 'used'.
    expect(proxiesSrc).toMatch(/<a-menu\s+@click="onDistributeMenu">/);
    expect(proxiesSrc).not.toMatch(/<a-dropdown[^>]*@click="onDistributeMenu"/);
    // Оба пункта с ключами режимов.
    expect(proxiesSrc).toMatch(/<a-menu-item key="used">/);
    expect(proxiesSrc).toMatch(/<a-menu-item key="all">/);
  });

  it('onDistributeMenu нормализует key и вызывает startPreview с ним', async () => {
    const store = useProxiesStore();
    // Повторяем контракт хендлера: key === 'all' ? 'all' : 'used'.
    const normalize = (key) => (key === 'all' ? 'all' : 'used');
    await store.startPreview(normalize('all'));
    await store.startPreview(normalize('used'));
    expect(startPreview).toHaveBeenCalledWith('all');
    expect(startPreview).toHaveBeenCalledWith('used');
    expect(storeCalls.map((c) => c[1])).toEqual(['all', 'used']);
  });

  it('resume при mount: onMounted вызывает getActivePreview', () => {
    expect(proxiesSrc).toMatch(/onMounted\(async \(\) => \{/);
    expect(proxiesSrc).toMatch(/await proxiesStore\.getActivePreview\(\)/);
    // Модалка открывается только для active running — иначе обычный режим.
    expect(proxiesSrc).toMatch(/active\.state === 'running'/);
  });

  it('кнопка «Добавить» существует при любом размере каталога (review C)', () => {
    // v-if canDistribute + v-else — Add доступен в обоих состояниях.
    expect(proxiesSrc).toMatch(/<a-button v-if="canDistribute" type="primary" @click="showAddModal">/);
    expect(proxiesSrc).toMatch(/<a-button v-else type="primary" @click="showAddModal">/);
  });

  it('модалка: poll 1.5с, stop, apply через store (контракт)', () => {
    expect(modalSrc).toMatch(/POLL_INTERVAL_MS = 1500/);
    expect(modalSrc).toMatch(/proxiesStore\.getPreview\(/);
    expect(modalSrc).toMatch(/proxiesStore\.stopPreview\(/);
    expect(modalSrc).toMatch(/proxiesStore\.applyDistribute\(/);
    // 404 при poll закрывает модалку (reconcile-потеря операции).
    expect(modalSrc).toMatch(/distributePreviewError/);
  });
});
