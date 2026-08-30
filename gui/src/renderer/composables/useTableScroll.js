import { ref, onMounted, onUnmounted, nextTick } from 'vue';

/**
 * Pure geometry helper — testable without DOM.
 * containerHeight = tableRegion.clientHeight
 * bodyTop = bodyRect.top - containerRect.top (includes header height)
 * paginationReserve = paginationRect.height + marginTop + marginBottom
 * bodyHeight = floor(max(0, containerHeight - bodyTop - paginationReserve))
 */
export function calcTableBodyHeight({ containerHeight, bodyTop, paginationHeight = 0, marginTop = 0, marginBottom = 0 }) {
  const ch = Number(containerHeight) || 0;
  const bt = Number(bodyTop) || 0;
  const ph = Number(paginationHeight) || 0;
  const mt = Number(marginTop) || 0;
  const mb = Number(marginBottom) || 0;
  const reserve = ph + mt + mb;
  const raw = ch - bt - reserve;
  return Math.floor(Math.max(0, raw));
}

// Alternative alias for tests that expect calc(...) signature
export function calcBodyHeight(containerHeight, bodyTop, paginationHeight, marginTop, marginBottom) {
  return calcTableBodyHeight({ containerHeight, bodyTop, paginationHeight, marginTop, marginBottom });
}

function getPaginationReserve(paginationEl) {
  if (!paginationEl) return 0;
  const rect = paginationEl.getBoundingClientRect();
  const h = rect ? rect.height : 0;
  let mt = 0;
  let mb = 0;
  try {
    const style = typeof getComputedStyle !== 'undefined' ? getComputedStyle(paginationEl) : null;
    if (style) {
      mt = parseFloat(style.marginTop) || 0;
      mb = parseFloat(style.marginBottom) || 0;
    } else if (paginationEl.style) {
      mt = parseFloat(paginationEl.style.marginTop) || 0;
      mb = parseFloat(paginationEl.style.marginBottom) || 0;
    }
  } catch (_) {
    mt = 0;
    mb = 0;
  }
  return h + mt + mb;
}

export function useTableScroll(containerRef) {
  const scrollY = ref(0);
  let rafId = null;
  let containerRO = null;
  let chromeRO = null;
  let mutationObs = null;

  function isRelevantNode(node) {
    if (!node || typeof node.matches !== 'function') {
      // For plain mock elements without matches, check by className string
      const cls = node && node.className ? String(node.className) : '';
      if (cls.includes('ant-pagination') || cls.includes('ant-table-header') || cls.includes('ant-table-body')) return true;
      // also check querySelector if available
      if (node && typeof node.querySelector === 'function') {
        try {
          if (node.querySelector('.ant-pagination') || node.querySelector('.ant-table-header') || node.querySelector('.ant-table-body')) return true;
        } catch (_) {}
      }
      return false;
    }
    if (node.matches('.ant-pagination') || node.matches('.ant-table-header') || node.matches('.ant-table-body')) return true;
    if (node.querySelector) {
      try {
        if (node.querySelector('.ant-pagination') || node.querySelector('.ant-table-header') || node.querySelector('.ant-table-body')) return true;
      } catch (_) {}
    }
    return false;
  }

  function scheduleMeasure() {
    if (typeof requestAnimationFrame === 'undefined') {
      measureAndApply();
      return;
    }
    if (rafId != null) {
      cancelAnimationFrame(rafId);
    }
    rafId = requestAnimationFrame(() => {
      rafId = null;
      measureAndApply();
    });
  }

  function measureAndApply() {
    const container = containerRef.value;
    if (!container) return;
    const containerHeight = container.clientHeight;
    const containerRect = container.getBoundingClientRect ? container.getBoundingClientRect() : { top: 0 };
    const bodyEl = container.querySelector ? container.querySelector('.ant-table-body') : null;
    if (!bodyEl) return;
    const bodyRect = bodyEl.getBoundingClientRect ? bodyEl.getBoundingClientRect() : { top: 0 };
    const bodyTop = bodyRect.top - containerRect.top;
    const paginationEl = container.querySelector ? container.querySelector('.ant-pagination') : null;
    const paginationHeight = paginationEl ? (paginationEl.getBoundingClientRect ? paginationEl.getBoundingClientRect().height : 0) : 0;
    let mt = 0;
    let mb = 0;
    if (paginationEl) {
      try {
        const style = typeof getComputedStyle !== 'undefined' ? getComputedStyle(paginationEl) : null;
        if (style) {
          mt = parseFloat(style.marginTop) || 0;
          mb = parseFloat(style.marginBottom) || 0;
        }
      } catch (_) {}
    }
    const next = calcTableBodyHeight({
      containerHeight,
      bodyTop,
      paginationHeight,
      marginTop: mt,
      marginBottom: mb,
    });
    if (next !== scrollY.value) {
      scrollY.value = next;
    }
  }

  function bindChromeObservers() {
    const container = containerRef.value;
    if (!container) return;
    if (chromeRO) {
      try { chromeRO.disconnect(); } catch (_) {}
      chromeRO = null;
    }
    if (typeof ResizeObserver === 'undefined') return;
    chromeRO = new ResizeObserver(() => scheduleMeasure());
    const header = container.querySelector ? container.querySelector('.ant-table-header') : null;
    const pagination = container.querySelector ? container.querySelector('.ant-pagination') : null;
    const body = container.querySelector ? container.querySelector('.ant-table-body') : null;
    if (header) chromeRO.observe(header);
    if (pagination) chromeRO.observe(pagination);
    if (body) chromeRO.observe(body);
  }

  function ensureMutationObserver() {
    const container = containerRef.value;
    if (!container) return;
    const wrapper = container.querySelector ? container.querySelector('.ant-table-wrapper') : null;
    if (!wrapper) return;
    if (mutationObs) return;
    if (typeof MutationObserver === 'undefined') return;
    mutationObs = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        for (const n of nodes) {
          if (isRelevantNode(n)) {
            relevant = true;
            break;
          }
        }
        if (relevant) break;
      }
      if (relevant) {
        bindChromeObservers();
        scheduleMeasure();
      }
    });
    mutationObs.observe(wrapper, { childList: true, subtree: true });
  }

  onMounted(async () => {
    await nextTick();
    scheduleMeasure();
    if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
      containerRO = new ResizeObserver(() => scheduleMeasure());
      containerRO.observe(containerRef.value);
    }
    // Try to bind chrome observers and mutation observer after initial render
    await nextTick();
    bindChromeObservers();
    ensureMutationObserver();
    // If wrapper not yet found (data not loaded), schedule another check after next tick
    if (!mutationObs) {
      await nextTick();
      ensureMutationObserver();
      bindChromeObservers();
    }
  });

  onUnmounted(() => {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (containerRO) {
      try { containerRO.disconnect(); } catch (_) {}
      containerRO = null;
    }
    if (chromeRO) {
      try { chromeRO.disconnect(); } catch (_) {}
      chromeRO = null;
    }
    if (mutationObs) {
      try { mutationObs.disconnect(); } catch (_) {}
      mutationObs = null;
    }
  });

  return { scrollY, scheduleMeasure, measureAndApply, calcTableBodyHeight };
}

// Plain controller for node-environment unit tests without Vue mount.
// Allows test to control lifecycle via mount()/unmount() and inject mocks via globals.
export function createTableScrollController(containerRef) {
  const scrollY = { value: 0 };
  let rafId = null;
  let containerRO = null;
  let chromeRO = null;
  let mutationObs = null;

  function isRelevantNode(node) {
    if (!node || typeof node.matches !== 'function') {
      const cls = node && node.className ? String(node.className) : '';
      if (cls.includes('ant-pagination') || cls.includes('ant-table-header') || cls.includes('ant-table-body')) return true;
      if (node && typeof node.querySelector === 'function') {
        try {
          if (node.querySelector('.ant-pagination') || node.querySelector('.ant-table-header') || node.querySelector('.ant-table-body')) return true;
        } catch (_) {}
      }
      return false;
    }
    if (node.matches('.ant-pagination') || node.matches('.ant-table-header') || node.matches('.ant-table-body')) return true;
    if (node.querySelector) {
      try {
        if (node.querySelector('.ant-pagination') || node.querySelector('.ant-table-header') || node.querySelector('.ant-table-body')) return true;
      } catch (_) {}
    }
    return false;
  }

  function scheduleMeasure() {
    if (typeof requestAnimationFrame === 'undefined') {
      measureAndApply();
      return;
    }
    if (rafId != null) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = null;
      measureAndApply();
    });
  }

  function measureAndApply() {
    const container = containerRef.value;
    if (!container) return;
    const containerHeight = container.clientHeight;
    const containerRect = container.getBoundingClientRect ? container.getBoundingClientRect() : { top: 0 };
    const bodyEl = container.querySelector ? container.querySelector('.ant-table-body') : null;
    if (!bodyEl) return;
    const bodyRect = bodyEl.getBoundingClientRect ? bodyEl.getBoundingClientRect() : { top: 0 };
    const bodyTop = bodyRect.top - containerRect.top;
    const paginationEl = container.querySelector ? container.querySelector('.ant-pagination') : null;
    const paginationHeight = paginationEl ? (paginationEl.getBoundingClientRect ? paginationEl.getBoundingClientRect().height : 0) : 0;
    let mt = 0;
    let mb = 0;
    if (paginationEl) {
      try {
        const style = typeof getComputedStyle !== 'undefined' ? getComputedStyle(paginationEl) : null;
        if (style) {
          mt = parseFloat(style.marginTop) || 0;
          mb = parseFloat(style.marginBottom) || 0;
        }
      } catch (_) {}
    }
    const next = calcTableBodyHeight({ containerHeight, bodyTop, paginationHeight, marginTop: mt, marginBottom: mb });
    if (next !== scrollY.value) scrollY.value = next;
  }

  function bindChromeObservers() {
    const container = containerRef.value;
    if (!container) return;
    if (chromeRO) { try { chromeRO.disconnect(); } catch (_) {} chromeRO = null; }
    if (typeof ResizeObserver === 'undefined') return;
    chromeRO = new ResizeObserver(() => scheduleMeasure());
    const header = container.querySelector ? container.querySelector('.ant-table-header') : null;
    const pagination = container.querySelector ? container.querySelector('.ant-pagination') : null;
    const body = container.querySelector ? container.querySelector('.ant-table-body') : null;
    if (header) chromeRO.observe(header);
    if (pagination) chromeRO.observe(pagination);
    if (body) chromeRO.observe(body);
  }

  function ensureMutationObserver() {
    const container = containerRef.value;
    if (!container) return;
    const wrapper = container.querySelector ? container.querySelector('.ant-table-wrapper') : null;
    if (!wrapper) return;
    if (mutationObs) return;
    if (typeof MutationObserver === 'undefined') return;
    mutationObs = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        for (const n of nodes) if (isRelevantNode(n)) { relevant = true; break; }
        if (relevant) break;
      }
      if (relevant) { bindChromeObservers(); scheduleMeasure(); }
    });
    mutationObs.observe(wrapper, { childList: true, subtree: true });
  }

  async function mount() {
    scheduleMeasure();
    if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
      containerRO = new ResizeObserver(() => scheduleMeasure());
      containerRO.observe(containerRef.value);
    }
    bindChromeObservers();
    ensureMutationObserver();
    if (!mutationObs) {
      ensureMutationObserver();
      bindChromeObservers();
    }
  }

  function unmount() {
    if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
    if (containerRO) { try { containerRO.disconnect(); } catch (_) {} containerRO = null; }
    if (chromeRO) { try { chromeRO.disconnect(); } catch (_) {} chromeRO = null; }
    if (mutationObs) { try { mutationObs.disconnect(); } catch (_) {} mutationObs = null; }
  }

  return { scrollY, scheduleMeasure, measureAndApply, mount, unmount, bindChromeObservers, ensureMutationObserver };
}

export default useTableScroll;
