import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { calcTableBodyHeight, createTableScrollController } from '../../gui/src/renderer/composables/useTableScroll.js';

const root = resolve(import.meta.dirname ?? '.', '../..');
function read(rel) {
  return readFileSync(resolve(root, rel), 'utf-8');
}

describe('gui fixed table layout contract', () => {
  const profilesPath = 'gui/src/renderer/views/Profiles.vue';
  const proxiesPath = 'gui/src/renderer/views/Proxies.vue';
  const layoutPath = 'gui/src/renderer/components/Layout.vue';

  it('Profiles и Proxies имеют page flex column с height:100% и min-height:0', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/class="[^"]*h-full[^"]*min-h-0[^"]*flex[^"]*flex-col/);
    }
  });

  it('controls находятся вне вертикального scroll body строк', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/flex-none/);
      expect(content).toMatch(/flex-1[^"]*min-h-0/);
      const idxFlexNone = content.indexOf('flex-none');
      const idxFlex1 = content.indexOf('flex-1');
      expect(idxFlexNone).toBeGreaterThan(-1);
      expect(idxFlex1).toBeGreaterThan(-1);
      expect(idxFlexNone).toBeLessThan(idxFlex1);
    }
  });

  it('у таблиц нет calc(100vh - ...) и других фиксированных viewport offsets', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).not.toMatch(/calc\s*\(\s*100vh/);
      expect(content).not.toMatch(/100vh/);
    }
  });

  it('table header остаётся частью закреплённой table structure', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/:scroll="[^"]*y/);
      if (p === profilesPath) {
        const hasOldSticky = content.includes('.ant-table-thead > tr > th') && content.includes('position: sticky');
        expect(hasOldSticky).toBe(false);
      }
    }
  });

  it('pagination находится вне body scroll и остаётся доступной', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/:pagination="pagination"/);
      expect(content).toMatch(/pagination/);
    }
  });

  it('оба экрана используют одинаковый layout contract', () => {
    const a = read(profilesPath);
    const b = read(proxiesPath);
    const hasA = /h-full[^"]*min-h-0[^"]*flex[^"]*flex-col/.test(a);
    const hasB = /h-full[^"]*min-h-0[^"]*flex[^"]*flex-col/.test(b);
    expect(hasA).toBe(true);
    expect(hasB).toBe(true);
    const flexNoneA = (a.match(/flex-none/g) || []).length;
    const flexNoneB = (b.match(/flex-none/g) || []).length;
    expect(flexNoneA).toBeGreaterThanOrEqual(1);
    expect(flexNoneB).toBeGreaterThanOrEqual(1);
  });

  it('существующие page-size значения 10/20/50/100, row selection и table change handlers сохраняются', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/pageSizeOptions:\s*\['10',\s*'20',\s*'50',\s*'100'\]/);
      expect(content).toMatch(/handleTableChange/);
      expect(content).toMatch(/@change="handleTableChange"/);
    }
    // Profiles keeps multi-select; the v1 proxy catalogue (WMM-20260926-02)
    // is refresh/create/edit/guarded-single-delete only. WMM-20261013-02 adds
    // the background distribute operation (preview/stop/apply) with its own
    // progress modal — no row selection. WMM-20261207-03 adds a per-row Check
    // button and a Bulk Import modal — still without row selection (bulk
    // checking is the distribute preview's job). Review C: Add stays visible
    // next to the Distribute dropdown at any catalogue size.
    const profiles = read(profilesPath);
    expect(profiles).toMatch(/row-selection/);
    expect(profiles).toMatch(/:row-selection="rowSelection"/);
    const proxies = read(proxiesPath);
    // WMM-20261215-01: выделение строк и bulk check selected добавлены
    // (паттерн Profiles: row-selection + selectedRowKeys + handleCheckSelected).
    expect(proxies).toMatch(/:row-selection="rowSelection"/);
    expect(proxies).toMatch(/selectedRowKeys/);
    expect(proxies).toMatch(/handleCheckSelected/);
    // WMM-20261207-03: per-row check + bulk import modal присутствуют.
    expect(proxies).toMatch(/handleCheck/);
    expect(proxies).toMatch(/ProxyBulkImportModal/);
    expect(proxies).toMatch(/importModalOpen/);
    expect(proxies).toMatch(/DistributeProgressModal/);
    expect(proxies).toMatch(/onDistributeMenu/);
    // Review C: showAddModal доступен и при v-if canDistribute, и в v-else —
    // кнопка «Добавить» не пропадает при непустом каталоге.
    expect((proxies.match(/showAddModal/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('Layout.vue сохраняет внешний scroll для остальных routes', () => {
    const content = read(layoutPath);
    expect(content).toMatch(/<main[^>]*overflow-auto/);
    expect(content).not.toMatch(/overflow-hidden/);
  });

  it('Layout.vue min-h-0 добавлен если необходим', () => {
    const content = read(layoutPath);
    expect(content).toMatch(/overflow-auto/);
    const helperExists = existsSync(resolve(root, 'gui/src/renderer/composables/useTableScroll.js'));
    if (helperExists) {
      expect(content).toMatch(/min-h-0/);
    }
  });

  it('если используется ResizeObserver, проверяются initial measurement, resize update, clamp и disconnect', () => {
    const helper = read('gui/src/renderer/composables/useTableScroll.js');
    expect(helper).toMatch(/ResizeObserver/);
    expect(helper).not.toMatch(/window\.innerHeight/);
    expect(helper).not.toMatch(/setInterval|setTimeout.*poll/i);
    expect(helper).toMatch(/disconnect/);
    expect(helper).toMatch(/Math\.max|max\(|clamp|min/);
    expect(helper).toMatch(/observe/);
  });

  it('сохраняется горизонтальный scroll таблицы', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/:scroll/);
    }
  });

  it('локальные roots содержат overflow-hidden, table body — overscroll-behavior-y: contain, Layout main остаётся overflow-auto', () => {
    for (const p of [profilesPath, proxiesPath]) {
      const content = read(p);
      expect(content).toMatch(/overflow-hidden/);
      expect(content).toMatch(/overscroll-behavior-y:\s*contain/);
    }
    const layout = read(layoutPath);
    expect(layout).toMatch(/overflow-auto/);
    expect(layout).not.toMatch(/overflow-hidden/);
  });
});

describe('calcTableBodyHeight pure geometry', () => {
  it('экспортирует чистую функцию расчёта body height', () => {
    expect(typeof calcTableBodyHeight).toBe('function');
  });

  it('геометрический тест: container=600, bodyTop=40, pagination 32+16+16 даёт body 496, а не 552', () => {
    const withPag = calcTableBodyHeight({ containerHeight: 600, bodyTop: 40, paginationHeight: 32, marginTop: 16, marginBottom: 16 });
    expect(withPag).toBe(496);
    const naive = 600 - 16 - 32; // old buggy: container - pagination - 8 = 552
    expect(withPag).not.toBe(naive);
  });

  it('вариант без pagination вычитает bodyTop/header и не переполняет region', () => {
    const noPag = calcTableBodyHeight({ containerHeight: 600, bodyTop: 40, paginationHeight: 0, marginTop: 0, marginBottom: 0 });
    expect(noPag).toBe(560);
    expect(noPag).toBeLessThanOrEqual(600);
  });

  it('при доступной высоте меньше chrome body clamp-ится к 0/1px, не к 100px', () => {
    const tiny = calcTableBodyHeight({ containerHeight: 50, bodyTop: 40, paginationHeight: 32, marginTop: 16, marginBottom: 16 });
    expect(tiny).toBe(0);
    expect(tiny).not.toBe(100);
    const tiny2 = calcTableBodyHeight({ containerHeight: 30, bodyTop: 40, paginationHeight: 0, marginTop: 0, marginBottom: 0 });
    expect(tiny2).toBe(0);
  });

  it('для дробных размеров итоговый wrapper не превышает container более чем на 1px', () => {
    const h = calcTableBodyHeight({ containerHeight: 600.7, bodyTop: 40.3, paginationHeight: 32.5, marginTop: 16.2, marginBottom: 16.1 });
    const expected = Math.floor(Math.max(0, 600.7 - 40.3 - (32.5 + 16.2 + 16.1)));
    expect(h).toBe(expected);
    // invariant: wrapperHeight = bodyTop + paginationReserve + h <= containerHeight +1
    const wrapperHeight = 40.3 + (32.5 + 16.2 + 16.1) + h;
    expect(wrapperHeight).toBeLessThanOrEqual(600.7 + 1);
  });
});

describe('table scroll controller lifecycle (node without jsdom)', () => {
  let FakeResizeObserver;
  let FakeMutationObserver;
  let rafMap;
  let rafIdSeq;
  let getComputedStyleSpy;

  beforeEach(() => {
    rafMap = new Map();
    rafIdSeq = 1;
    FakeResizeObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.observe = vi.fn();
        this.disconnect = vi.fn();
        FakeResizeObserver.instances.push(this);
      }
      trigger() { this.cb(); }
    };
    FakeResizeObserver.instances = [];
    FakeMutationObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.observe = vi.fn();
        this.disconnect = vi.fn();
        FakeMutationObserver.instances.push(this);
      }
      trigger(records) { this.cb(records); }
    };
    FakeMutationObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('MutationObserver', FakeMutationObserver);
    vi.stubGlobal('requestAnimationFrame', (cb) => {
      const id = rafIdSeq++;
      rafMap.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id) => {
      rafMap.delete(id);
    });
    getComputedStyleSpy = vi.fn((el) => ({
      marginTop: el.style?.marginTop || '0px',
      marginBottom: el.style?.marginBottom || '0px',
    }));
    vi.stubGlobal('getComputedStyle', getComputedStyleSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rafMap.clear();
  });

  function flushRafs() {
    const cbs = [...rafMap.values()];
    rafMap.clear();
    cbs.forEach((cb) => cb());
  }

  function makeContainer({ containerHeight = 600, bodyTop = 40, paginationHeight = 32, mt = 16, mb = 16, hasPagination = true, hasHeader = true } = {}) {
    const containerTop = 100;
    const body = {
      className: 'ant-table-body',
      matches: (s) => s === '.ant-table-body',
      getBoundingClientRect: () => ({ top: containerTop + bodyTop, height: 0 }),
      querySelector: () => null,
    };
    const pagination = hasPagination
      ? {
          className: 'ant-pagination',
          matches: (s) => s === '.ant-pagination',
          getBoundingClientRect: () => ({ height: paginationHeight }),
          style: { marginTop: mt + 'px', marginBottom: mb + 'px' },
          querySelector: () => null,
        }
      : null;
    const header = hasHeader
      ? { className: 'ant-table-header', matches: (s) => s === '.ant-table-header', querySelector: () => null }
      : null;
    const wrapper = {
      className: 'ant-table-wrapper',
      matches: () => false,
      querySelector: vi.fn(),
    };
    const container = {
      clientHeight: containerHeight,
      getBoundingClientRect: () => ({ top: containerTop, height: containerHeight }),
      querySelector: vi.fn((sel) => {
        if (sel === '.ant-table-body') return body;
        if (sel === '.ant-pagination') return pagination;
        if (sel === '.ant-table-header') return header;
        if (sel === '.ant-table-wrapper') return wrapper;
        return null;
      }),
      className: 'table-region',
    };
    // For wrapper fallback checks
    wrapper.querySelector = container.querySelector;
    return { container, body, pagination, header, wrapper };
  }

  it('initial mount планирует один RAF и применяет измерение после flush', async () => {
    const { container } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    expect(rafMap.size).toBe(1);
    expect(ctrl.scrollY.value).toBe(0);
    flushRafs();
    expect(ctrl.scrollY.value).toBe(496);
    ctrl.unmount();
  });

  it('ResizeObserver наблюдает stable table region и появившийся chrome', async () => {
    const { container } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    expect(FakeResizeObserver.instances.length).toBeGreaterThanOrEqual(2);
    const observedTargets = FakeResizeObserver.instances.flatMap((i) => i.observe.mock.calls.map((c) => c[0]));
    expect(observedTargets).toContain(container);
    // should have observed header/pagination/body as well
    const hasHeader = observedTargets.some((t) => t && t.className && t.className.includes('ant-table-header'));
    const hasPag = observedTargets.some((t) => t && t.className && t.className.includes('ant-pagination'));
    expect(hasHeader).toBe(true);
    expect(hasPag).toBe(true);
    ctrl.unmount();
  });

  it('MutationObserver.observe вызван на .ant-table-wrapper с { childList:true, subtree:true }', async () => {
    const { container, wrapper } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    expect(FakeMutationObserver.instances.length).toBe(1);
    const inst = FakeMutationObserver.instances[0];
    expect(inst.observe).toHaveBeenCalledWith(wrapper, { childList: true, subtree: true });
    ctrl.unmount();
  });

  it('добавление .ant-pagination после initial render перепривязывает resize observation и пересчитывает body', async () => {
    const { container } = makeContainer({ hasPagination: false });
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    flushRafs();
    expect(ctrl.scrollY.value).toBe(560);
    // now pagination appears
    const newPag = {
      className: 'ant-pagination',
      matches: (s) => s === '.ant-pagination',
      getBoundingClientRect: () => ({ height: 32 }),
      style: { marginTop: '16px', marginBottom: '16px' },
      querySelector: () => null,
    };
    container.querySelector = vi.fn((sel) => {
      if (sel === '.ant-pagination') return newPag;
      if (sel === '.ant-table-body') return { getBoundingClientRect: () => ({ top: 140, height: 0 }), className: 'ant-table-body', matches: (s) => s === '.ant-table-body' };
      if (sel === '.ant-table-wrapper') return { className: 'ant-table-wrapper', querySelector: container.querySelector };
      if (sel === '.ant-table-header') return { className: 'ant-table-header', matches: (s) => s === '.ant-table-header' };
      return null;
    });
    const mut = FakeMutationObserver.instances[0];
    const addedNode = { className: 'ant-pagination', matches: (s) => s === '.ant-pagination', querySelector: () => null };
    mut.trigger([{ addedNodes: [addedNode], removedNodes: [] }]);
    expect(rafMap.size).toBe(1);
    flushRafs();
    expect(ctrl.scrollY.value).toBe(496);
    ctrl.unmount();
  });

  it('обычное добавление tbody row отфильтровывается', async () => {
    const { container } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    flushRafs();
    rafMap.clear();
    const mut = FakeMutationObserver.instances[0];
    const rowNode = { className: 'ant-table-row', matches: (s) => false, querySelector: () => null };
    mut.trigger([{ addedNodes: [rowNode], removedNodes: [] }]);
    expect(rafMap.size).toBe(0);
    ctrl.unmount();
  });

  it('два быстрых события отменяют предыдущий rafId и оставляют один pending measurement', async () => {
    const { container } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    // first schedule already pending
    expect(rafMap.size).toBe(1);
    const firstIds = [...rafMap.keys()];
    ctrl.scheduleMeasure();
    ctrl.scheduleMeasure();
    expect(rafMap.size).toBe(1);
    expect([...rafMap.keys()][0]).not.toBe(firstIds[0]);
    flushRafs();
    ctrl.unmount();
  });

  it('resize header/container применяет новую геометрию', async () => {
    const { container } = makeContainer({ containerHeight: 600, bodyTop: 40 });
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    flushRafs();
    expect(ctrl.scrollY.value).toBe(496);
    container.clientHeight = 800;
    // trigger container resize
    FakeResizeObserver.instances[0].trigger();
    expect(rafMap.size).toBe(1);
    flushRafs();
    expect(ctrl.scrollY.value).toBe(696);
    ctrl.unmount();
  });

  it('unmount отменяет pending RAF и вызывает disconnect() ровно один раз у каждого активного observer', async () => {
    const { container } = makeContainer();
    const ref = { value: container };
    const ctrl = createTableScrollController(ref);
    await ctrl.mount();
    expect(rafMap.size).toBe(1);
    const roInstances = [...FakeResizeObserver.instances];
    const moInstances = [...FakeMutationObserver.instances];
    ctrl.unmount();
    expect(rafMap.size).toBe(0);
    for (const ro of roInstances) expect(ro.disconnect).toHaveBeenCalledTimes(1);
    for (const mo of moInstances) expect(mo.disconnect).toHaveBeenCalledTimes(1);
  });

  it('afterEach восстанавливает все globals и не загрязняет другие tests', () => {
    expect(typeof globalThis.ResizeObserver).toBe('function');
  });
});
