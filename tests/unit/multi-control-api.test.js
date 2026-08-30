import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createProfileQueries } from '../../src/db/queries.js';
import { InputCapture } from '../../src/os-input/input-capture.js';

// ============================================================
// ����� ������������ � ������� �����, ����� ����������� ������������
// ============================================================

/** �������� ��� CdpManager � ����� ��, ��� ���������� multi-control */
class MockCdpManager {
  constructor() {
    this.tabs = [];
    this.createCalls = 0;
    this.destroyCalls = [];
    this.activateCalls = [];
    this.navigateCalls = [];
    this.browserConnections = new Map();
    this.browserConnections.set('slave-1', { ws: {}, targetSessions: new Map(), cdpPort: 9222 });
    this.browserConnections.set('slave-2', { ws: {}, targetSessions: new Map(), cdpPort: 9224 });
  }

  getHttpTabs(masterId) {
    this.getHttpTabs.lastMasterId = masterId;
    return Promise.resolve(this.getHttpTabs.result || []);
  }

  createTab(profileId, url) {
    this.createCalls++;
    this.createCallsLog = this.createCallsLog || [];
    const tabId = 'tab-' + this.createCalls + '-' + Date.now();
    this.createCallsLog.push({ profileId, url, tabId });
    return Promise.resolve(tabId);
  }

  destroyTab(profileId, tabId) {
    this.destroyCalls.push({ profileId, tabId });
    return Promise.resolve();
  }

  activateTab(profileId, tabId) {
    this.activateCalls.push({ profileId, tabId });
    return Promise.resolve();
  }

  activateTarget(profileId, targetId) {
    this.activateCalls.push({ profileId, tabId: targetId });
  }

  activateAndFocusTarget(profileId, targetId) {
    this.activateCalls.push({ profileId, tabId: targetId });
    return Promise.resolve();
  }

  navigateTab(profileId, tabId, url) {
    this.navigateCalls.push({ profileId, tabId, url });
    return Promise.resolve();
  }

  getSlaveTabForMaster(masterTabId, profileId) {
    return this.masterTabMap?.get(`${masterTabId}:${profileId}`);
  }

  setSlaveTabForMaster(masterTabId, profileId, slaveTabId) {
    if (!this.masterTabMap) this.masterTabMap = new Map();
    this.masterTabMap.set(`${masterTabId}:${profileId}`, slaveTabId);
  }

  removeSlaveForMaster(masterTabId, profileId) {
    if (!this.masterTabMap) return;
    this.masterTabMap.delete(`${masterTabId}:${profileId}`);
  }

  async _enforceSlaveFocusOnActiveTab(slaveId) {
    if (!this.activeMasterTab) return;
    const slaveTargetId = this.getSlaveTabForMaster(this.activeMasterTab, slaveId);
    if (!slaveTargetId) return;
    const bc = this.browserConnections.get(slaveId);
    if (!bc || !bc.targetSessions.has(slaveTargetId)) return;
    await this.activateAndFocusTarget(slaveId, slaveTargetId);
  }

  // onEvent �� ������ � ����� �������� �������� callback
}

/** Production-helper: ���������������� ��������� master � ��������� pair-sync. */
async function syncMasterState(mc, masterTargetId, url) {
  await mc._registerMasterState(masterTargetId, url);
  await Promise.all(Array.from(mc.pendingTabSyncs.values()));
}

// ============================================================
// �����: syncNewMasterTab (������ ����� ������� �� api/multi-control)
// ============================================================
describe('syncNewMasterTab (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;

  // syncNewMasterTab � ����� �� src/api/multi-control.js (� ������������� ������������ activeMasterTab)
  async function syncNewMasterTab(targetId, url) {
    const profiles = ctrl.getProfiles();
    const slaves = profiles.filter(p => p !== ctrl.masterId);
    for (const slaveId of slaves) {
      const existing = ctrl.getSlaveTabForMaster(targetId, slaveId);
      if (existing) continue;
      const slaveTabId = await mockCdp.createTab(slaveId, url);
      ctrl.setSlaveTabForMaster(targetId, slaveId, slaveTabId);
      if (targetId !== ctrl.activeMasterTab) {
        await ctrl._enforceSlaveFocusOnActiveTab(slaveId);
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.getProfiles = () => ['master-1', 'slave-1', 'slave-2'];
  });

  it('creates tabs for all slaves', async () => {
    await syncNewMasterTab('tab-m1', 'http://example.com');
    expect(mockCdp.createCallsLog).toHaveLength(2);
    expect(mockCdp.createCallsLog[0].profileId).toBe('slave-1');
    expect(mockCdp.createCallsLog[0].url).toBe('http://example.com');
    expect(mockCdp.createCallsLog[1].profileId).toBe('slave-2');
    expect(mockCdp.createCallsLog[1].url).toBe('http://example.com');
  });

  it('skips existing mapped tabs', async () => {
    ctrl.setSlaveTabForMaster('tab-m1', 'slave-1', 'existing-tab');
    await syncNewMasterTab('tab-m1', 'http://example.com');
    expect(mockCdp.createCallsLog).toHaveLength(1);
    expect(mockCdp.createCallsLog[0].profileId).toBe('slave-2');
  });

  it('skips master profile', async () => {
    await syncNewMasterTab('tab-m1', 'http://example.com');
    const profiles = ctrl.getProfiles();
    for (const call of mockCdp.createCallsLog) {
      expect(call.profileId).not.toBe(ctrl.masterId);
    }
  });

  it('does not activate when activeMasterTab is not set', async () => {
    await syncNewMasterTab('tab-m1', 'http://example.com');
    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('reactivates activeMasterTab in slaves when new tab is background (middle-click)', async () => {
    ctrl.setSlaveTabForMaster('current-tab', 'slave-1', 'slave-current-tab');
    ctrl.setSlaveTabForMaster('current-tab', 'slave-2', 'slave-current-tab-2');
    ctrl.activeMasterTab = 'current-tab';
    const bc1 = ctrl.browserConnections.get('slave-1');
    if (bc1) bc1.targetSessions.set('slave-current-tab', { sessionId: 's1' });
    const bc2 = ctrl.browserConnections.get('slave-2');
    if (bc2) bc2.targetSessions.set('slave-current-tab-2', { sessionId: 's2' });
    await syncNewMasterTab('background-tab', 'http://bg.com');
    // ������ �������������� current-tab � ����� �������
    expect(mockCdp.activateCalls).toHaveLength(2);
    expect(mockCdp.activateCalls[0]).toEqual({ profileId: 'slave-1', tabId: 'slave-current-tab' });
    expect(mockCdp.activateCalls[1]).toEqual({ profileId: 'slave-2', tabId: 'slave-current-tab-2' });
  });

  it('does not reactivate when new tab IS the active master tab', async () => {
    ctrl.setSlaveTabForMaster('current-tab', 'slave-1', 'slave-tab');
    ctrl.activeMasterTab = 'current-tab';
    await syncNewMasterTab('current-tab', 'http://current.com');
    // activateCalls[0] ��� ���� ������, �� ������ ���� ��������� �����������
    // ��� current-tab: targetId === activeMasterTab > force-reactivation �� �����������
    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('handles multiple tabs sequentially', async () => {
    await syncNewMasterTab('tab-m1', 'http://first.com');
    await syncNewMasterTab('tab-m2', 'http://second.com');
    expect(mockCdp.createCallsLog).toHaveLength(4);
    expect(mockCdp.createCallsLog[0].url).toBe('http://first.com');
    expect(mockCdp.createCallsLog[2].url).toBe('http://second.com');
  });

  it('does not update activeMasterTab (deferred to tabActivated)', async () => {
    ctrl.activeMasterTab = 'previous-tab';
    await syncNewMasterTab('tab-m1', 'http://example.com');
    expect(ctrl.activeMasterTab).toBe('previous-tab');
  });

  it('works with single slave profile', async () => {
    ctrl.getProfiles = () => ['master-1', 'slave-1'];
    await syncNewMasterTab('tab-m1', 'http://single.com');
    expect(mockCdp.createCallsLog).toHaveLength(1);
    expect(mockCdp.createCallsLog[0].profileId).toBe('slave-1');
  });

  it('works with no slave profiles (standalone)', async () => {
    ctrl.getProfiles = () => ['master-1'];
    await syncNewMasterTab('tab-m1', 'http://standalone.com');
    expect(mockCdp.createCallsLog).toBeUndefined();
  });
});

// ============================================================
// �����: discoverActiveTab (������ ����� �� api/multi-control)
// ============================================================
describe('discoverActiveTab logic (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;
  let discovering;

  // discoverActiveTab � ������ ����� �� src/api/multi-control.js ������ 55-95
  async function discoverActiveTab() {
    if (!ctrl.active || !ctrl.masterId || discovering) return;
    discovering = true;
    try {
      const tabs = await mockCdp.getHttpTabs(ctrl.masterId);
      if (tabs.length === 0) return;
      const knownTargets = new Set();
      const profiles = ctrl.getProfiles();
      for (const profile of profiles) {
        if (profile === ctrl.masterId) continue;
        const masterTabs = ctrl.masterTabMap;
        if (masterTabs) {
          for (const [key] of masterTabs) {
            const [mtId] = key.split(':');
            knownTargets.add(mtId);
          }
        }
      }
      // ���� �������, ������� ��� �� ��������
      const knownCount = knownTargets.size;
      let newTab = null;
      for (const tab of tabs) {
        if (!knownTargets.has(tab.targetId) && tab.type === 'page') {
          newTab = tab;
          break;
        }
      }
      if (!newTab) return null;
      // ������ �����-�������
      const profiles2 = ctrl.getProfiles();
      for (const slaveId of profiles2) {
        if (slaveId === ctrl.masterId) continue;
        const existing = ctrl.getSlaveTabForMaster(newTab.targetId, slaveId);
        if (existing) continue;
        const slaveTabId = await mockCdp.createTab(slaveId, newTab.url);
        ctrl.setSlaveTabForMaster(newTab.targetId, slaveId, slaveTabId);
      }
      return newTab;
    } catch {
      return null;
    } finally {
      discovering = false;
    }
  }

  // ��������������� ������� ��� ����� full flow (��� ���������)
  async function runSyncNewMasterTabForDiscover(targetId, url) {
    const profiles = ctrl.getProfiles();
    for (const slaveId of profiles) {
      if (slaveId === ctrl.masterId) continue;
      const existing = ctrl.getSlaveTabForMaster(targetId, slaveId);
      if (existing) continue;
      const slaveTabId = await mockCdp.createTab(slaveId, url);
      ctrl.setSlaveTabForMaster(targetId, slaveId, slaveTabId);
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.getProfiles = () => ['master-1', 'slave-1', 'slave-2'];
    ctrl.masterTabMap = new Map();
    discovering = false;
    mockCdp.getHttpTabs.result = [];
    mockCdp.getHttpTabs.lastMasterId = undefined;
    mockCdp.createCalls = 0;
    mockCdp.createCallsLog = undefined;
    mockCdp.activateCalls = [];
  });

  it('returns null when no new tabs found', async () => {
    mockCdp.getHttpTabs.result = [
      { targetId: 'known-1', url: 'http://known.com', type: 'page' },
    ];
    ctrl.setSlaveTabForMaster('known-1', 'slave-1', 'existing-tab');
    const result = await discoverActiveTab();
    expect(result).toBeNull();
  });

  it('returns new tab when discovered', async () => {
    mockCdp.getHttpTabs.result = [
      { targetId: 'new-tab', url: 'http://new.com', type: 'page' },
    ];
    const result = await discoverActiveTab();
    expect(result).toBeDefined();
    expect(result.targetId).toBe('new-tab');
    expect(result.url).toBe('http://new.com');
  });

  it('creates slave tabs for new discovery', async () => {
    mockCdp.getHttpTabs.result = [
      { targetId: 'new-tab', url: 'http://new.com', type: 'page' },
    ];
    await discoverActiveTab();
    expect(mockCdp.createCallsLog).toHaveLength(2);
    expect(mockCdp.createCallsLog[0].profileId).toBe('slave-1');
    expect(mockCdp.createCallsLog[0].url).toBe('http://new.com');
    expect(mockCdp.createCallsLog[1].profileId).toBe('slave-2');
    expect(mockCdp.createCallsLog[1].url).toBe('http://new.com');
  });

  it('does not update activeMasterTab after discovery (activation waits for tabActivated)', async () => {
    ctrl.activeMasterTab = 'current-tab';
    mockCdp.getHttpTabs.result = [
      { targetId: 'new-tab', url: 'http://new.com', type: 'page' },
    ];
    await discoverActiveTab();
    expect(ctrl.activeMasterTab).toBe('current-tab');
  });

  it('returns null when only non-page tabs exist', async () => {
    mockCdp.getHttpTabs.result = [
      { targetId: 'iframe-1', url: 'about:blank', type: 'iframe' },
    ];
    const result = await discoverActiveTab();
    expect(result).toBeNull();
  });

  it('does nothing when disabled', async () => {
    ctrl.active = false;
    const result = await discoverActiveTab();
    expect(result).toBeUndefined();
  });

  it('does nothing with empty tabs', async () => {
    mockCdp.getHttpTabs.result = [];
    const result = await discoverActiveTab();
    expect(result).toBeUndefined();
  });

  it('handles HTTP error', async () => {
    const orig = mockCdp.getHttpTabs;
    mockCdp.getHttpTabs = () => Promise.reject(new Error('Connection refused'));
    const result = await discoverActiveTab();
    expect(result).toBeNull();
    expect(discovering).toBe(false);
    mockCdp.getHttpTabs = orig;
  });

  it('skips already mapped tabs', async () => {
    mockCdp.getHttpTabs.result = [
      { targetId: 'known-1', url: 'http://known.com', type: 'page' },
      { targetId: 'new-tab', url: 'http://new.com', type: 'page' },
    ];
    ctrl.setSlaveTabForMaster('known-1', 'slave-1', 'existing-1');
    ctrl.setSlaveTabForMaster('known-1', 'slave-2', 'existing-2');
    const result = await discoverActiveTab();
    expect(result.targetId).toBe('new-tab');
  });

  it('full flow: discover + syncNewMasterTab creates slave tabs without activating', async () => {
    ctrl.activeMasterTab = 'current-tab';
    mockCdp.getHttpTabs.result = [
      { targetId: 'new-tab', url: 'http://found.com', type: 'page' },
    ];
    const newTab = await discoverActiveTab();
    expect(newTab).toBeDefined();
    expect(mockCdp.createCallsLog).toHaveLength(2);
    expect(ctrl.getSlaveTabForMaster('new-tab', 'slave-1')).toBeDefined();
    expect(ctrl.getSlaveTabForMaster('new-tab', 'slave-2')).toBeDefined();
    expect(ctrl.activeMasterTab).toBe('current-tab');
  });

  // �������������� ����� �� ��������� ������
  it('skips already mapped tabs in new discovery call', async () => {
    // ������ ����� � ������������ ����� �������
    mockCdp.getHttpTabs.result = [
      { targetId: 'tab-a', url: 'http://a.com', type: 'page' },
    ];
    await discoverActiveTab();
    expect(mockCdp.createCallsLog).toHaveLength(2);

    // ������ ����� � tab-a ��� ��������
    mockCdp.getHttpTabs.result = [
      { targetId: 'tab-a', url: 'http://a.com', type: 'page' },
      { targetId: 'tab-b', url: 'http://b.com', type: 'page' },
    ];
    const result = await discoverActiveTab();
    expect(result.targetId).toBe('tab-b');
    expect(mockCdp.createCallsLog).toHaveLength(4);
  });

  it('does nothing if discovering is already in progress', async () => {
    discovering = true;
    mockCdp.getHttpTabs.result = [
      { targetId: 'new-tab', url: 'http://new.com', type: 'page' },
    ];
    const result = await discoverActiveTab();
    expect(result).toBeUndefined();
    expect(mockCdp.createCallsLog).toBeUndefined();
  });
});

// ============================================================
// �����: onEvent (������ ����� callback �� api/multi-control)
// ============================================================
describe('onEvent callback (matches api/multi-control)', () => {
  let ctrl;
  let mockTargetBySid;

  // onEvent callback �� api/multi-control.js ������ 180-192
  function onEvent(profileId, event, sessionId, targetBySid) {
    if (profileId === ctrl.masterId && ctrl.active) {
      if (event.type === 'tabActivated') {
        const targetId = targetBySid.get(sessionId);
        if (targetId) {
          ctrl.markTabDirty(targetId);
        }
        return;
      }
      const targetId = targetBySid.get(sessionId);
      if (targetId && !['mouseUp', 'mouseMove', 'scroll', 'keyUp', 'charInput'].includes(event.type)) {
        ctrl.markTabDirty(targetId);
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.markTabDirty = vi.fn();
    mockTargetBySid = new Map();
  });

  it('marks tab dirty on mouseDown event from master', () => {
    mockTargetBySid.set('session-1', 'tab-1');
    onEvent('master-1', { type: 'mouseDown' }, 'session-1', mockTargetBySid);
    expect(ctrl.markTabDirty).toHaveBeenCalledWith('tab-1');
  });

  it('marks tab dirty on keyDown event from master', () => {
    mockTargetBySid.set('session-1', 'tab-1');
    onEvent('master-1', { type: 'keyDown' }, 'session-1', mockTargetBySid);
    expect(ctrl.markTabDirty).toHaveBeenCalledWith('tab-1');
  });

  it('ignores filtered event types', () => {
    mockTargetBySid.set('session-1', 'tab-1');
    const filtered = ['mouseUp', 'mouseMove', 'scroll', 'keyUp', 'charInput'];
    for (const type of filtered) {
      onEvent('master-1', { type }, 'session-1', mockTargetBySid);
    }
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });

  it('ignores events from slave profiles', () => {
    mockTargetBySid.set('session-1', 'tab-1');
    onEvent('slave-1', { type: 'mouseDown' }, 'session-1', mockTargetBySid);
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });

  it('ignores events when inactive', () => {
    ctrl.active = false;
    mockTargetBySid.set('session-1', 'tab-1');
    onEvent('master-1', { type: 'mouseDown' }, 'session-1', mockTargetBySid);
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });

  it('ignores events with unknown sessionId', () => {
    onEvent('master-1', { type: 'mouseDown' }, 'unknown-session', mockTargetBySid);
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });

  it('marks tab dirty on tabActivated event', () => {
    mockTargetBySid.set('session-1', 'tab-1');
    onEvent('master-1', { type: 'tabActivated' }, 'session-1', mockTargetBySid);
    expect(ctrl.markTabDirty).toHaveBeenCalledWith('tab-1');
  });

  it('ignores tabActivated with unknown sessionId', () => {
    onEvent('master-1', { type: 'tabActivated' }, 'unknown-session', mockTargetBySid);
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });

  it('handles events with empty sessionId', () => {
    onEvent('master-1', { type: 'mouseDown' }, '', mockTargetBySid);
    expect(ctrl.markTabDirty).not.toHaveBeenCalled();
  });
});

// ============================================================
// �����: onNavigate (������ ����� callback �� api/multi-control)
// ============================================================
describe('onNavigate callback (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;

  // onNavigate callback �� api/multi-control.js ������ 198-210
  function onNavigate(profileId, tabId, url) {
    if (profileId === ctrl.masterId && ctrl.active) {
      const profiles = ctrl.getProfiles();
      for (const slaveId of profiles) {
        if (slaveId === ctrl.masterId) continue;
        const slaveTabId = ctrl.getSlaveTabForMaster(tabId, slaveId);
        if (slaveTabId) {
          mockCdp.navigateTab(slaveId, slaveTabId, url);
        }
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.getProfiles = () => ['master-1', 'slave-1', 'slave-2'];
  });

  it('navigates slave tabs on master navigation', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-2', 'slave-tab-2');
    onNavigate('master-1', 'master-tab-1', 'http://new-url.com');
    expect(mockCdp.navigateCalls).toHaveLength(2);
    expect(mockCdp.navigateCalls[0]).toEqual({ profileId: 'slave-1', tabId: 'slave-tab-1', url: 'http://new-url.com' });
    expect(mockCdp.navigateCalls[1]).toEqual({ profileId: 'slave-2', tabId: 'slave-tab-2', url: 'http://new-url.com' });
  });

  it('ignores navigation from slave profiles', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onNavigate('slave-1', 'master-tab-1', 'http://new-url.com');
    expect(mockCdp.navigateCalls).toHaveLength(0);
  });

  it('ignores navigation when inactive', () => {
    ctrl.active = false;
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onNavigate('master-1', 'master-tab-1', 'http://new-url.com');
    expect(mockCdp.navigateCalls).toHaveLength(0);
  });

  it('skips slaves with no mapped tab', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onNavigate('master-1', 'master-tab-1', 'http://new-url.com');
    expect(mockCdp.navigateCalls).toHaveLength(1);
    expect(mockCdp.navigateCalls[0].profileId).toBe('slave-1');
  });

  it('handles navigation for unknown master tab', () => {
    onNavigate('master-1', 'unknown-tab', 'http://new-url.com');
    expect(mockCdp.navigateCalls).toHaveLength(0);
  });
});

// ============================================================
// �����: onNewTab (������ ����� callback �� api/multi-control)
// ============================================================
describe('onNewTab callback (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;
  let tabIndex;
  let browserConnections;

  // onNewTab callback � ������ ��� force-reactivation (���������� � onTabAttached)
  function onNewTab(profileId, targetInfo) {
    if (!ctrl.active) return;
    if (profileId === ctrl.masterId) {
      ctrl.lastNewTabTargetId = targetInfo.targetId;
      return;
    }
    const bc = browserConnections.get(profileId);
    if (bc) {
      const slaveIdx = bc.targetSessions.size - 1;
      const masterTargetId = tabIndex[slaveIdx];
      if (masterTargetId) {
        ctrl.mapTab(masterTargetId, profileId, targetInfo.targetId);
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.lastNewTabTargetId = null;
    ctrl.mapTab = vi.fn();
    ctrl.setActiveMasterTab = vi.fn();
    ctrl.activateCalls = [];
    tabIndex = ['master-tab-1', 'master-tab-2'];
    browserConnections = new Map();
    const ts1 = new Map();
    ts1.set('initial-tab', { sessionId: 's1' });
    browserConnections.set('slave-1', { targetSessions: ts1 });
  });

  it('tracks new master tab without activating (activation waits for tabActivated)', () => {
    onNewTab('master-1', { targetId: 'new-tab-1', url: 'http://new-tab.com' });
    expect(ctrl.lastNewTabTargetId).toBe('new-tab-1');
    expect(ctrl.setActiveMasterTab).not.toHaveBeenCalled();
  });

  it('ignores new tab from slave profiles when no tabIndex match', () => {
    tabIndex.length = 0;
    onNewTab('slave-1', { targetId: 'new-slave-tab', url: 'http://new.com' });
    expect(ctrl.mapTab).not.toHaveBeenCalled();
  });

  it('ignores new tab when inactive', () => {
    ctrl.active = false;
    onNewTab('master-1', { targetId: 'new-tab-1', url: 'http://new-tab.com' });
    expect(ctrl.lastNewTabTargetId).toBeNull();
  });

  it('maps slave tab by tabIndex order', () => {
    const ts = new Map();
    ts.set('initial-tab', { sessionId: 's1' });
    ts.set('new-slave-tab', { sessionId: 's2' });
    browserConnections.set('slave-2', { targetSessions: ts });

    onNewTab('slave-2', { targetId: 'new-slave-tab', url: 'http://new.com' });
    // targetSessions.size = 2, slaveIdx = 1, tabIndex[1] = 'master-tab-2'
    expect(ctrl.mapTab).toHaveBeenCalledWith('master-tab-2', 'slave-2', 'new-slave-tab');
  });

  it('maps slave by correct tabIndex when multiple slaves', () => {
    const ts1 = new Map();
    ts1.set('t1', { sessionId: 's1' });
    ts1.set('t2', { sessionId: 's2' });
    browserConnections.set('slave-1', { targetSessions: ts1 });

    onNewTab('slave-1', { targetId: 't2', url: 'http://example.com' });
    // targetSessions.size = 2, slaveIdx = 1, tabIndex[1] = 'master-tab-2'
    expect(ctrl.mapTab).toHaveBeenCalledWith('master-tab-2', 'slave-1', 't2');
  });
});

// ============================================================
// �����: onTabAttached (focus enforcement ������ �� attachedToTarget)
// ============================================================
describe('onTabAttached callback (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;
  let tabIndex;
  let browserConnections;

  function onTabAttached(profileId, targetInfo) {
    if (!ctrl.active) return;
    if (profileId === ctrl.masterId) return;
    const bc = browserConnections.get(profileId);
    if (bc) {
      const slaveIdx = bc.targetSessions.size - 1;
      const masterTargetId = tabIndex[slaveIdx];
      if (masterTargetId && masterTargetId !== ctrl.activeMasterTab) {
        ctrl._enforceSlaveFocusOnActiveTab(profileId).catch(() => {});
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.mapTab = vi.fn();
    ctrl.activateCalls = [];
    tabIndex = ['master-tab-1', 'master-tab-2'];
    browserConnections = new Map();
    const ts1 = new Map();
    ts1.set('initial-tab', { sessionId: 's1' });
    browserConnections.set('slave-1', { targetSessions: ts1 });
  });

  it('calls _enforceSlaveFocusOnActiveTab when new slave tab is not active master tab', async () => {
    ctrl.activeMasterTab = 'master-tab-1';
    // Populate both local browserConnections (for slaveIdx calc) and ctrl.browserConnections (for session check)
    const bcLocal = browserConnections.get('slave-1');
    bcLocal.targetSessions.set('new-slave-tab', { sessionId: 's2' });
    const bcCtrl = ctrl.browserConnections.get('slave-1');
    bcCtrl.targetSessions.set('initial-tab', { sessionId: 's1' });
    bcCtrl.targetSessions.set('new-slave-tab', { sessionId: 's2' });
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'initial-tab');
    ctrl.setSlaveTabForMaster('master-tab-2', 'slave-1', 'new-slave-tab');

    onTabAttached('slave-1', { targetId: 'new-slave-tab', url: 'http://example.com' });
    await new Promise(r => setTimeout(r, 0));

    // slaveIdx = 1, tabIndex[1] = 'master-tab-2', activeMasterTab = 'master-tab-1' > enforce
    expect(mockCdp.activateCalls.length).toBeGreaterThan(0);
    expect(mockCdp.activateCalls[0]).toEqual({ profileId: 'slave-1', tabId: 'initial-tab' });
  });

  it('does not call activateAndFocusTarget when new slave tab IS the active master tab', async () => {
    ctrl.activeMasterTab = 'master-tab-2';
    const bcLocal = browserConnections.get('slave-1');
    bcLocal.targetSessions.set('new-slave-tab', { sessionId: 's2' });
    const bcCtrl = ctrl.browserConnections.get('slave-1');
    bcCtrl.targetSessions.set('initial-tab', { sessionId: 's1' });
    bcCtrl.targetSessions.set('new-slave-tab', { sessionId: 's2' });

    onTabAttached('slave-1', { targetId: 'new-slave-tab', url: 'http://example.com' });
    await new Promise(r => setTimeout(r, 0));

    // slaveIdx = 1, tabIndex[1] = 'master-tab-2' = activeMasterTab > no enforce
    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('does not call activateAndFocusTarget when activeMasterTab is not set', async () => {
    const bcLocal = browserConnections.get('slave-1');
    bcLocal.targetSessions.set('new-slave-tab', { sessionId: 's2' });

    onTabAttached('slave-1', { targetId: 'new-slave-tab', url: 'http://example.com' });
    await new Promise(r => setTimeout(r, 0));

    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('ignores master profile', async () => {
    ctrl.activeMasterTab = 'master-tab-1';
    onTabAttached('master-1', { targetId: 'new-tab', url: 'http://example.com' });
    await new Promise(r => setTimeout(r, 0));
    expect(mockCdp.activateCalls).toHaveLength(0);
  });
});

// ============================================================
// �����: onTabDestroyed (������ ����� callback �� api/multi-control)
// ============================================================
describe('onTabDestroyed callback (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;

  // onTabDestroyed callback �� api/multi-control.js
  function onTabDestroyed(profileId, tabId) {
    if (!ctrl.active) return;
    if (profileId === ctrl.masterId) {
      const profiles = ctrl.getProfiles();
      for (const slaveId of profiles) {
        if (slaveId === ctrl.masterId) continue;
        const slaveTabId = ctrl.getSlaveTabForMaster(tabId, slaveId);
        if (slaveTabId) {
          mockCdp.destroyTab(slaveId, slaveTabId);
          ctrl.removeSlaveForMaster(tabId, slaveId);
        }
      }
      if (ctrl._maybeSwitchToPrevTab) ctrl._maybeSwitchToPrevTab(tabId);
    } else {
      if (ctrl._maybeSwitchToPrevTab && ctrl._unmapBySlaveId) {
        ctrl._unmapBySlaveId(tabId);
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.getProfiles = () => ['master-1', 'slave-1', 'slave-2'];
  });

  it('destroys slave tabs on master tab destroy', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-2', 'slave-tab-2');
    onTabDestroyed('master-1', 'master-tab-1');
    expect(mockCdp.destroyCalls).toHaveLength(2);
    expect(mockCdp.destroyCalls[0]).toEqual({ profileId: 'slave-1', tabId: 'slave-tab-1' });
    expect(mockCdp.destroyCalls[1]).toEqual({ profileId: 'slave-2', tabId: 'slave-tab-2' });
  });

  it('removes slave mappings after destroy', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-2', 'slave-tab-2');
    onTabDestroyed('master-1', 'master-tab-1');
    expect(ctrl.getSlaveTabForMaster('master-tab-1', 'slave-1')).toBeUndefined();
    expect(ctrl.getSlaveTabForMaster('master-tab-1', 'slave-2')).toBeUndefined();
  });

  it('ignores destroy from slave profiles', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onTabDestroyed('slave-1', 'master-tab-1');
    expect(mockCdp.destroyCalls).toHaveLength(0);
  });

  it('ignores destroy when inactive', () => {
    ctrl.active = false;
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onTabDestroyed('master-1', 'master-tab-1');
    expect(mockCdp.destroyCalls).toHaveLength(0);
  });

  it('handles unknown master tab', () => {
    onTabDestroyed('master-1', 'unknown-tab');
    expect(mockCdp.destroyCalls).toHaveLength(0);
  });
});

// ============================================================
// �����: focus-windows (POST /focus-windows)
// ============================================================
describe('focus-windows route (POST /focus-windows)', () => {
  it('router �������� POST /focus-windows', () => {
    const mod = require('../../src/api/multi-control.js');
    const route = mod.stack.find(r => r.route?.path === '/focus-windows');
    expect(route).toBeDefined();
    expect(route.route.methods).toHaveProperty('post');
  });
});

// ============================================================
// �����: lifecycle inputCapture �� �������� singleton (wire/unwire)
// ============================================================
describe('inputCapture lifecycle (wireInputToController)', () => {
  let mc;
  let inputCapture;
  let controller;

  beforeEach(() => {
    mc = require('../../src/api/multi-control.js');
    inputCapture = require('../../src/os-input').inputCapture;
    controller = require('../../src/multi-control').controller;
    inputCapture.removeAllListeners();
    mc.unwireInputFromController();
    controller.stop();
  });

  afterEach(() => {
    mc.unwireInputFromController();
    inputCapture.removeAllListeners();
  });

  it('��������� ����� wire �� ��������� listeners �������� (���� wheel > ���� scrollTo)', () => {
    const spy = vi.spyOn(controller, 'scrollTo').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    mc.wireInputToController();

    inputCapture.start();
    inputCapture.injectFromCdp({ type: 'scroll', deltaX: 0, deltaY: 100 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('����� unwire listeners ����� � CDP event �� �������� controller', () => {
    const spy = vi.spyOn(controller, 'scrollTo').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    inputCapture.start();
    mc.unwireInputFromController();

    inputCapture.injectFromCdp({ type: 'scroll', deltaX: 0, deltaY: 100 });
    expect(spy).not.toHaveBeenCalled();
  });

  it('�������� start > stop > start ������ ����� ���� �������� listeners', () => {
    const spy = vi.spyOn(controller, 'scrollTo').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    mc.unwireInputFromController();
    mc.wireInputToController();

    inputCapture.start();
    inputCapture.injectFromCdp({ type: 'scroll', deltaX: 0, deltaY: 100 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('�� ������������ keyDown/keyUp/charInput �� inputCapture (��� ���� ����� /os-keyboard)', () => {
    const keyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    const keyUpSpy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    const charSpy = vi.spyOn(controller, 'onCharInput').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();

    inputCapture.emit('keyDown', { key: 'a' });
    inputCapture.emit('keyUp', { key: 'a' });
    inputCapture.emit('charInput', { text: 'a' });

    expect(keyDownSpy).not.toHaveBeenCalled();
    expect(keyUpSpy).not.toHaveBeenCalled();
    expect(charSpy).not.toHaveBeenCalled();
  });

  it('mouseMove listener �������������� ���� ���', () => {
    const spy = vi.spyOn(controller, 'onMouseMoved').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    mc.wireInputToController();

    inputCapture.start();
    inputCapture.injectFromCdp({ type: 'mouseMove', x: 1, y: 2 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('wheel listener не дублируется при start/stop/start', () => {
    const spy = vi.spyOn(controller, 'onWheel').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    mc.unwireInputFromController();
    mc.wireInputToController();

    inputCapture.start();
    inputCapture.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 60 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('unwire снимает wheel listener, CDP wheel event не вызывает controller', () => {
    const spy = vi.spyOn(controller, 'onWheel').mockResolvedValue(undefined);
    controller.active = true;

    mc.wireInputToController();
    inputCapture.start();
    mc.unwireInputFromController();

    inputCapture.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 60 });
    expect(spy).not.toHaveBeenCalled();
  });
});

// ============================================================
// InputCapture: нормализация wheel (deltaMode 0/1/2, координаты, modifiers)
// ============================================================
describe('InputCapture: wheel нормализация', () => {
  function freshCapture() {
    const ic = new InputCapture();
    const wheel = vi.fn();
    ic.on('wheel', wheel);
    ic.start();
    return { ic, wheel };
  }

  it('injectFromCdp wheel эмитит ровно один wheel event', () => {
    const { wheel } = freshCapture();
    const ic = new InputCapture();
    ic.on('wheel', wheel);
    ic.start();
    ic.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 100 });
    expect(wheel).toHaveBeenCalledTimes(1);
  });

  it('deltaMode 0/1/2 нормализуются по правилам 1/16/800', () => {
    const { ic, wheel } = freshCapture();
    ic.injectFromCdp({ type: 'wheel', deltaX: 1, deltaY: 2, deltaMode: 0 });
    ic.injectFromCdp({ type: 'wheel', deltaX: 1, deltaY: 2, deltaMode: 1 });
    ic.injectFromCdp({ type: 'wheel', deltaX: 1, deltaY: 2, deltaMode: 2 });
    ic.injectFromCdp({ type: 'wheel', deltaX: 1, deltaY: 2 });
    const events = wheel.mock.calls.map(c => c[0]);
    expect(events[0].deltaX).toBe(1);
    expect(events[0].deltaY).toBe(2);
    expect(events[1].deltaX).toBe(16);
    expect(events[1].deltaY).toBe(32);
    expect(events[2].deltaX).toBe(800);
    expect(events[2].deltaY).toBe(1600);
    expect(events[3].deltaX).toBe(1);
    for (const e of events) expect(e.deltaMode).toBe(0);
  });

  it('ненумерические delta и coordinates заменяются на 0', () => {
    const { ic, wheel } = freshCapture();
    ic.injectFromCdp({ type: 'wheel', deltaX: 'abc', deltaY: null, clientX: undefined, clientY: 'x' });
    const e = wheel.mock.calls[0][0];
    expect(e.deltaX).toBe(0);
    expect(e.deltaY).toBe(0);
    expect(e.clientX).toBe(0);
    expect(e.clientY).toBe(0);
  });

  it('wheel payload сохраняет client coordinates и modifiers', () => {
    const { ic, wheel } = freshCapture();
    ic.injectFromCdp({ type: 'wheel', clientX: 15, clientY: 30, deltaX: 0, deltaY: 50, ctrlKey: true, altKey: false, shiftKey: true, metaKey: false });
    const e = wheel.mock.calls[0][0];
    expect(e.clientX).toBe(15);
    expect(e.clientY).toBe(30);
    expect(e.ctrlKey).toBe(true);
    expect(e.altKey).toBe(false);
    expect(e.shiftKey).toBe(true);
    expect(e.metaKey).toBe(false);
  });

  it('wheel не превращается в synthetic scroll', () => {
    const ic = new InputCapture();
    const wheel = vi.fn();
    const scroll = vi.fn();
    ic.on('wheel', wheel);
    ic.on('scroll', scroll);
    ic.start();
    ic.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 60 });
    expect(wheel).toHaveBeenCalledTimes(1);
    expect(scroll).not.toHaveBeenCalled();
  });
});

// ============================================================
// �����: production-������� CDP event > InputCapture > controller.scrollTo
// ============================================================
describe('production-������� CDP event > InputCapture > controller.scrollTo', () => {
  let mc;
  let inputCapture;
  let controller;
  let cdpManager;

  beforeEach(() => {
    vi.restoreAllMocks();
    mc = require('../../src/api/multi-control.js');
    inputCapture = require('../../src/os-input').inputCapture;
    controller = require('../../src/multi-control').controller;
    cdpManager = require('../../src/multi-control/cdp-manager.js').cdpManager;
    inputCapture.removeAllListeners();
    mc.unwireInputFromController();
    controller.stop();
  });

  afterEach(() => {
    mc.unwireInputFromController();
    inputCapture.removeAllListeners();
    controller.stop();
  });

  it('scroll � scrollX/scrollY ������� �� authoritative scroll-������ (scrollToSession) � �� ������� �� clientX/clientY', async () => {
    controller.cdp = cdpManager;
    const spy = vi.spyOn(cdpManager, 'scrollToSession').mockResolvedValue({ applied: true });
    const wheelSpy = vi.spyOn(cdpManager, 'dispatchMouseEvent').mockReturnValue(undefined);
    const readSpy = vi.spyOn(cdpManager, 'getPageScrollForSession').mockResolvedValue({ scrollX: 50, scrollY: 140 });
    try {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      const bc = cdpManager.browserConnections.get('slave-1') || { ws: {}, targetSessions: new Map(), cdpPort: 0 };
      bc.targetSessions.set('slave-current-tab', { ws: {}, sessionId: 's1', targetId: 'slave-current-tab', profileId: 'slave-1', executionContextId: 7 });
      cdpManager.browserConnections.set('slave-1', bc);
      controller.mapTab('active-tab', 'slave-1', 'slave-current-tab');
      controller.activeMasterTab = 'active-tab';

      mc.wireInputToController();
      inputCapture.start();

      // clientX/clientY ����������� � document scroll �� ����� �����������.
      inputCapture.injectFromCdp({
        type: 'scroll',
        x: 300, y: 400,
        deltaX: 0, deltaY: 60,
        scrollX: 50, scrollY: 140,
      });

      await new Promise(r => setTimeout(r, 60));

      expect(spy).toHaveBeenCalledWith('slave-1', 's1', 50, 140);
      // ���������: document scroll �� dispatch-�� mouseWheel.
      const wheelCalls = wheelSpy.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    } finally {
      spy.mockRestore();
      wheelSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('scroll ��� scrollX/scrollY ����� �������� �� �������� authoritative scroll (��� ��������� � 0,0)', async () => {
    controller.cdp = cdpManager;
    const spy = vi.spyOn(cdpManager, 'scrollToSession').mockResolvedValue({ applied: true });
    const wheelSpy = vi.spyOn(cdpManager, 'dispatchMouseEvent').mockReturnValue(undefined);
    try {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      mc.wireInputToController();
      inputCapture.start();

      inputCapture.injectFromCdp({ type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 60 });

      await new Promise(r => setTimeout(r, 40));

      expect(spy).not.toHaveBeenCalled();
      const wheelCalls = wheelSpy.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    } finally {
      spy.mockRestore();
      wheelSpy.mockRestore();
    }
  });

  it('wheel ��� ������������ scroll �� �������� controller.scrollTo (wheel � ������ �����������)', async () => {
    controller.cdp = cdpManager;
    const scrollToSpy = vi.spyOn(controller, 'scrollTo');
    const onWheelSpy = vi.spyOn(controller, 'onWheel').mockResolvedValue(undefined);
    try {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      mc.wireInputToController();
      inputCapture.start();

      // Wheel-������� ���������� �� browser default action � ��� �� ��������
      // authoritative scroll � �� ������ ��������� scroll runner.
      inputCapture.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 100, scrollX: 0, scrollY: 0 });
      inputCapture.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 60 });

      await new Promise(r => setTimeout(r, 40));

      expect(onWheelSpy).toHaveBeenCalledTimes(2);
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollToSpy.mockRestore();
      onWheelSpy.mockRestore();
    }
  });

  it('����������� scroll ����� wheel �������� controller.scrollTo ���� ��� � ����� scrollY', async () => {
    controller.cdp = cdpManager;
    const scrollToSpy = vi.spyOn(controller, 'scrollTo').mockResolvedValue(undefined);
    try {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      mc.wireInputToController();
      inputCapture.start();

      // ������� wheel (�����������) � �� ��������� scroll runner.
      inputCapture.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 60 });
      // ����� ����������� window.scroll event � ���������� scrollY.
      inputCapture.injectFromCdp({ type: 'scroll', scrollX: 0, scrollY: 100 });

      await new Promise(r => setTimeout(r, 40));

      // ������ scroll-������� �������� controller.scrollTo � ����� ���� ���.
      expect(scrollToSpy).toHaveBeenCalledTimes(1);
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ scrollX: 0, scrollY: 100 }));
    } finally {
      scrollToSpy.mockRestore();
    }
  });
});

// ============================================================
// �����: ������������� /os-keyboard (keyDown/keyUp/charInput)
// ============================================================
describe('POST /os-keyboard �������������', () => {
  let app;
  let controller;
  let tmpDir;
  let originalAppData;
  let originalDataDir;
  let masterPid;
  let masterId;

  function createMasterProfile(db, pid) {
    const pq = createProfileQueries(db);
    const profile = pq.create({
      name: 'Master',
      platform: 'windows',
      fingerprint_seed: 'e73d9c0c-3960-4d9c-8096-b8359a39fe92',
      user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
      screen_resolution: '1920x1080',
      hardware_cores: 8,
      hardware_memory: 16,
    });
    pq.updatePid(profile.id, pid);
    return profile;
  }

  beforeEach(() => {
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-keyboard-test-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });

    const { initDatabase } = require('../../src/db/index.js');
    const db = initDatabase();
    const profile = createMasterProfile(db, 9000);
    masterId = profile.id;
    masterPid = 9000;

    controller = require('../../src/multi-control').controller;
    controller.stop();
    controller.setMaster(masterId);

    app = express();
    app.use(express.json());
    app.use('/api/multi-control', require('../../src/api/multi-control.js'));
  });

  afterEach(() => {
    controller.stop();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;

    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('�������������� charInput �� master � controller.onCharInput({ text })', async () => {
    const spy = vi.spyOn(controller, 'onCharInput').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'charInput', text: 'hello', sourcePid: masterPid })
      .expect(200);
    expect(spy).toHaveBeenCalledWith({ text: 'hello' });
  });

  it('�������������� keyDown �� master � controller.onKeyDown', async () => {
    const spy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'a', sourcePid: masterPid })
      .expect(200);
    expect(spy).toHaveBeenCalled();
  });

  it('�������������� keyUp �� master � controller.onKeyUp', async () => {
    const spy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyUp', key: 'a', sourcePid: masterPid })
      .expect(200);
    expect(spy).toHaveBeenCalled();
  });

  it('���������� keyDown � PID slave (��������� ���� �� �����������)', async () => {
    const spy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'a', sourcePid: masterPid + 1 })
      .expect(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it('���������� keyUp � PID slave', async () => {
    const spy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyUp', key: 'a', sourcePid: masterPid + 1 })
      .expect(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it('���������� charInput � PID slave', async () => {
    const spy = vi.spyOn(controller, 'onCharInput').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'charInput', text: 'x', sourcePid: masterPid + 1 })
      .expect(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it('������������ ���������� keyDown/keyUp/charInput ��� sourcePid', async () => {
    const keyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    const keyUpSpy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    const charSpy = vi.spyOn(controller, 'onCharInput').mockResolvedValue(undefined);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyDown', key: 'a' }).expect(200);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyUp', key: 'a' }).expect(200);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'charInput', text: 'x' }).expect(200);
    expect(keyDownSpy).not.toHaveBeenCalled();
    expect(keyUpSpy).not.toHaveBeenCalled();
    expect(charSpy).not.toHaveBeenCalled();
  });

  it('���������� ������� � ����������� PID', async () => {
    const spy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'a', sourcePid: 424242 })
      .expect(200);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('POST /os-keyboard: Ctrl+R mapped reload', () => {
  let app;
  let controller;
  let tmpDir;
  let originalAppData;
  let originalDataDir;
  let masterPid;
  let masterId;

  function createMasterProfile(db, pid) {
    const pq = createProfileQueries(db);
    const profile = pq.create({
      name: 'Master Reload',
      platform: 'windows',
      fingerprint_seed: 'e73d9c0c-3960-4d9c-8096-b8359a39fe94',
      user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
      screen_resolution: '1920x1080',
      hardware_cores: 8,
      hardware_memory: 16,
    });
    pq.updatePid(profile.id, pid);
    return profile;
  }

  beforeEach(() => {
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-reload-test-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });
    const { initDatabase } = require('../../src/db/index.js');
    const db = initDatabase();
    const profile = createMasterProfile(db, 9001);
    masterId = profile.id;
    masterPid = 9001;

    controller = require('../../src/multi-control').controller;
    controller.stop();
    controller.setMaster(masterId);

    app = express();
    app.use(express.json());
    app.use('/api/multi-control', require('../../src/api/multi-control.js'));
  });

  afterEach(() => {
    controller.stop();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;

    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
    vi.restoreAllMocks();
  });

  it('Ctrl+R keyDown вызывает reloadActiveSlaves({ignoreCache:false}) и не форвардит в onKeyDown', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({ requests: 0, applied: 0, skipped: 0, failed: 0 });
    const onKeyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    const res = await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: true, sourcePid: masterPid })
      .expect(200);
    expect(res.body).toEqual({ ok: true, action: 'reload' });
    expect(reloadSpy).toHaveBeenCalledWith({ ignoreCache: false });
    expect(onKeyDownSpy).not.toHaveBeenCalled();
  });

  it('Ctrl+Shift+R вызывает hard reload (ignoreCache:true)', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: true, shiftKey: true, sourcePid: masterPid })
      .expect(200);
    expect(reloadSpy).toHaveBeenCalledWith({ ignoreCache: true });
  });

  it('физическая R определяется по code KeyR, даже если key отсутствует', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: true, sourcePid: masterPid })
      .expect(200);
    expect(reloadSpy).toHaveBeenCalled();
  });

  it('R keyUp пока Ctrl нажат — пропускается', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    const keyUpSpy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    const res = await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyUp', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: true, sourcePid: masterPid })
      .expect(200);
    expect(res.body).toEqual({ ok: true, action: 'skip' });
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(keyUpSpy).not.toHaveBeenCalled();
  });

  it('R keyUp без Ctrl форвардится в onKeyUp (обратный порядок отпускания)', async () => {
    const keyUpSpy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyUp', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: false, sourcePid: masterPid })
      .expect(200);
    expect(keyUpSpy).toHaveBeenCalled();
  });

  it('route отвечает сразу, не ожидая завершения reload', async () => {
    let resolveReload;
    const gate = new Promise(r => { resolveReload = r; });
    vi.spyOn(controller, 'reloadActiveSlaves').mockReturnValue(gate);
    const start = Date.now();
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, ctrlKey: true, sourcePid: masterPid })
      .expect(200);
    const dur = Date.now() - start;
    expect(dur).toBeLessThan(500);
    resolveReload({ requests: 0, applied: 0, skipped: 0, failed: 0 });
    await new Promise(r => setTimeout(r, 10));
  });

  it('Ctrl+T / Ctrl+W handling сохраняется', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    const onKeyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    const resT = await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyDown', key: 't', code: 'KeyT', ctrlKey: true, sourcePid: masterPid });
    expect(resT.body.action).toBe('skip');
    const resW = await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyDown', key: 'w', code: 'KeyW', ctrlKey: true, sourcePid: masterPid });
    expect(resW.body.action).toBe('closeTab');
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(onKeyDownSpy).not.toHaveBeenCalled();
  });

  it('Ctrl+N по-прежнему уходит в controller.onKeyDown (блок в controller)', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    const onKeyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'n', code: 'KeyN', ctrlKey: true, sourcePid: masterPid })
      .expect(200);
    expect(onKeyDownSpy).toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('Ctrl+R от slave PID игнорируется', async () => {
    const reloadSpy = vi.spyOn(controller, 'reloadActiveSlaves').mockResolvedValue({});
    await supertest(app)
      .post('/api/multi-control/os-keyboard')
      .send({ type: 'keyDown', key: 'r', code: 'KeyR', ctrlKey: true, sourcePid: masterPid + 1 })
      .expect(200);
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});

describe('POST /os-keyboard ��� ������������� PID master', () => {
  let app;
  let controller;
  let tmpDir;
  let originalAppData;
  let originalDataDir;
  let masterId;

  beforeEach(() => {
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-keyboard-nopid-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });

    const { initDatabase } = require('../../src/db/index.js');
    const db = initDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.create({
      name: 'Master NoPid',
      platform: 'windows',
      fingerprint_seed: 'e73d9c0c-3960-4d9c-8096-b8359a39fe93',
      user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
      screen_resolution: '1920x1080',
      hardware_cores: 8,
      hardware_memory: 16,
    });
    masterId = profile.id;

    controller = require('../../src/multi-control').controller;
    controller.stop();
    controller.setMaster(masterId);

    app = express();
    app.use(express.json());
    app.use('/api/multi-control', require('../../src/api/multi-control.js'));
  });

  afterEach(() => {
    controller.stop();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;

    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('�� ������� ������� ������ master, ���� � ������� ��� PID', async () => {
    const keyDownSpy = vi.spyOn(controller, 'onKeyDown').mockResolvedValue(undefined);
    const keyUpSpy = vi.spyOn(controller, 'onKeyUp').mockResolvedValue(undefined);
    const charSpy = vi.spyOn(controller, 'onCharInput').mockResolvedValue(undefined);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyDown', key: 'a', sourcePid: 9000 }).expect(200);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyUp', key: 'a', sourcePid: 9000 }).expect(200);
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'charInput', text: 'x', sourcePid: 9000 }).expect(200);
    expect(keyDownSpy).not.toHaveBeenCalled();
    expect(keyUpSpy).not.toHaveBeenCalled();
    expect(charSpy).not.toHaveBeenCalled();
  });
});
describe('onTabActivated callback (matches api/multi-control)', () => {
  let ctrl;
  let mockCdp;

  // onTabActivated callback �� api/multi-control.js ������ 255-265
  function onTabActivated(profileId, tabId) {
    if (profileId === ctrl.masterId && ctrl.active) {
      const profiles = ctrl.getProfiles();
      for (const slaveId of profiles) {
        if (slaveId === ctrl.masterId) continue;
        const slaveTabId = ctrl.getSlaveTabForMaster(tabId, slaveId);
        if (slaveTabId) {
          mockCdp.activateTab(slaveId, slaveTabId);
        }
      }
    }
  }

  beforeEach(() => {
    ctrl = new MockCdpManager();
    mockCdp = ctrl;
    ctrl.masterId = 'master-1';
    ctrl.active = true;
    ctrl.getProfiles = () => ['master-1', 'slave-1', 'slave-2'];
  });

  it('activates slave tabs on master tab activation', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-2', 'slave-tab-2');
    onTabActivated('master-1', 'master-tab-1');
    expect(mockCdp.activateCalls).toHaveLength(2);
    expect(mockCdp.activateCalls[0]).toEqual({ profileId: 'slave-1', tabId: 'slave-tab-1' });
    expect(mockCdp.activateCalls[1]).toEqual({ profileId: 'slave-2', tabId: 'slave-tab-2' });
  });

  it('ignores activation from slave profiles', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onTabActivated('slave-1', 'master-tab-1');
    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('ignores activation when inactive', () => {
    ctrl.active = false;
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onTabActivated('master-1', 'master-tab-1');
    expect(mockCdp.activateCalls).toHaveLength(0);
  });

  it('skips slaves with no mapped tab', () => {
    ctrl.setSlaveTabForMaster('master-tab-1', 'slave-1', 'slave-tab-1');
    onTabActivated('master-1', 'master-tab-1');
    expect(mockCdp.activateCalls).toHaveLength(1);
    expect(mockCdp.activateCalls[0].profileId).toBe('slave-1');
  });

  it('handles unknown master tab', () => {
    onTabActivated('master-1', 'unknown-tab');
    expect(mockCdp.activateCalls).toHaveLength(0);
  });
});

// ============================================================
// �����: Zerion popup � helper � _findNativeSlaveTab / syncNewMasterTab
// ============================================================
describe('Zerion popup helpers (getChromeExtensionInfo, classify)', () => {
  let mc;
  beforeEach(() => {
    vi.resetModules();
  });
  it('getChromeExtensionInfo parses chrome-extension URL correctly', async () => {
    const mod = require('../../src/api/multi-control.js');
    const info = mod.getChromeExtensionInfo('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html?x=1#hash');
    expect(info).toEqual({ extId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', pathname: '/popup.html' });
  });
  it('ignores query and hash', async () => {
    const mod = require('../../src/api/multi-control.js');
    const info = mod.getChromeExtensionInfo('chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/page.html?foo=bar#frag');
    expect(info.pathname).toBe('/page.html');
  });
  it('returns null for non chrome-extension url', async () => {
    const mod = require('../../src/api/multi-control.js');
    expect(mod.getChromeExtensionInfo('https://example.com')).toBeNull();
  });
  it('returns null for invalid ext id', async () => {
    const mod = require('../../src/api/multi-control.js');
    expect(mod.getChromeExtensionInfo('chrome-extension://short/popup.html')).toBeNull();
  });
});

describe('Zerion popup sync scenarios', () => {
  let controller;
  let cdpManager;
  let mc;
  let tmpDir;
  let originalAppData;
  let originalDataDir;
  let masterId;
  let slaveId1;
  let slaveId2;
  let extFolder = 'test-ext-folder';
  let fakeRuntimeMaster = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let fakeRuntimeSlave1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let fakeRuntimeSlave2 = 'cccccccccccccccccccccccccccccccc';

  function createProfileWithExt(name, extFolderName) {
    const { initDatabase } = require('../../src/db/index.js');
    const db = require('../../src/db').getDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.create({
      name,
      platform: 'windows',
      fingerprint_seed: 'seed-' + name,
      user_agent: 'Mozilla/5.0',
      screen_resolution: '1920x1080',
      hardware_cores: 4,
      hardware_memory: 8,
      extensions: [extFolderName],
    });
    return profile;
  }

  beforeEach(() => {
    vi.resetModules();
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-zerion-test-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });
    // need to require after setting APPDATA
    const { initDatabase } = require('../../src/db/index.js');
    initDatabase();
    const db = require('../../src/db').getDatabase();
    const pq = createProfileQueries(db);
    // create master/slave profiles
    const m = createProfileWithExt('master', extFolder);
    const s1 = createProfileWithExt('slave1', extFolder);
    const s2 = createProfileWithExt('slave2', extFolder);
    masterId = m.id;
    slaveId1 = s1.id;
    slaveId2 = s2.id;

    // mock extensions resolveRuntimeId per profile: master -> fakeRuntimeMaster, slave1 -> fakeRuntimeSlave1, etc.
    const extensionsMod = require('../../src/api/extensions.js');
    vi.spyOn(extensionsMod, 'resolveRuntimeId').mockImplementation(async (extPath, profileDir) => {
      // profileDir contains profileId via BrowserData path
      if (profileDir && profileDir.includes(masterId)) return fakeRuntimeMaster;
      if (profileDir && profileDir.includes(slaveId1)) return fakeRuntimeSlave1;
      if (profileDir && profileDir.includes(slaveId2)) return fakeRuntimeSlave2;
      return fakeRuntimeMaster;
    });
    // ensure getExtensionsDir returns tmpDir/extensions
    vi.spyOn(extensionsMod, 'getExtensionsDir').mockReturnValue(path.join(tmpDir, 'extensions'));

    controller = require('../../src/multi-control').controller;
    cdpManager = require('../../src/multi-control/cdp-manager.js').cdpManager;
    mc = require('../../src/api/multi-control.js');
    controller.stop();
    mc.pendingPopupReconciliations.clear();
    mc.createdPopupFallbackTargets.clear();
    mc.masterTabStates.clear();
    mc.pendingTabSyncs.clear();
    mc.createdSyncTargets.clear();
    mc.pairAppliedRevision.clear();
    mc.attachedMasterTabs.clear();
    mc.pendingMasterTabClosures.clear();
    controller.setMaster(masterId);
    controller.addSlave(slaveId1);
    controller.addSlave(slaveId2);
    // ensure cdpManager browserConnections exist
    cdpManager.browserConnections.set(masterId, { targetSessions: new Map(), cdpPort: 9222, ws: { send: vi.fn() } });
    cdpManager.browserConnections.set(slaveId1, { targetSessions: new Map(), cdpPort: 9223, ws: { send: vi.fn() } });
    cdpManager.browserConnections.set(slaveId2, { targetSessions: new Map(), cdpPort: 9224, ws: { send: vi.fn() } });
    // mock cdp functions
    vi.spyOn(cdpManager, 'getHttpTabs').mockResolvedValue([]);
    vi.spyOn(cdpManager, 'attachToExistingTarget').mockResolvedValue({ sessionId: 'sess' });
    vi.spyOn(cdpManager, 'createTab').mockResolvedValue('created-tab-id');
    vi.spyOn(cdpManager, 'closeTarget').mockImplementation(() => {});
    vi.spyOn(controller, '_enforceSlaveFocusOnActiveTab').mockResolvedValue(undefined);
  });

  afterEach(() => {
    controller.stop();
    mc.pendingPopupReconciliations.clear();
    mc.createdPopupFallbackTargets.clear();
    mc.pendingMasterTabClosures.clear();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;

    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    vi.restoreAllMocks();
  });

  it('1. Master Zerion-popup, slave delayed >300ms: createTab �� ����������, native ���������', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl1 = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    const slaveUrl2 = `chrome-extension://${fakeRuntimeSlave2}/popup.html`;
    let callCount1 = 0;
    let callCount2 = 0;
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) {
        callCount1++;
        if (callCount1 < 3) return [];
        return [{ targetId: 'slave1-native', url: slaveUrl1, type: 'page' }];
      }
      if (pid === slaveId2) {
        callCount2++;
        if (callCount2 < 2) return [];
        return [{ targetId: 'slave2-native', url: slaveUrl2, type: 'page' }];
      }
      return [];
    });
    await syncMasterState(mc, 'master-target-1', masterUrl);
    expect(cdpManager.createTab).not.toHaveBeenCalled();
    expect(controller.getSlaveTabForMaster('master-target-1', slaveId1)).toBe('slave1-native');
    expect(controller.getSlaveTabForMaster('master-target-1', slaveId2)).toBe('slave2-native');
  });

  it('3. ��������� http tab �� ����������� �� Zerion-popup', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const randomHttp = { targetId: 'random-http', url: 'https://example.com', type: 'page' };
    const correct1 = { targetId: 'correct1', url: `chrome-extension://${fakeRuntimeSlave1}/popup.html`, type: 'page' };
    let call = 0;
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) {
        call++;
        if (call === 1) return [randomHttp];
        if (call === 2) return [randomHttp, correct1];
      }
      return [];
    });
    // Use single slave for deterministic
    controller.slaves.clear();
    controller.slaves.set(slaveId1, { position: null });
    await syncMasterState(mc, 'master-target-2', masterUrl);
    // Should not map random-http, should map correct1 after second poll
    expect(controller.getSlaveTabForMaster('master-target-2', slaveId1)).toBe('correct1');
    expect(cdpManager.createTab).not.toHaveBeenCalled();
  });

  it('4. Zerion-popup timeout: ������������� ������� �� ��������', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    cdpManager.getHttpTabs.mockResolvedValue([]);
    await syncMasterState(mc, 'master-target-3', masterUrl);
    expect(cdpManager.createTab).not.toHaveBeenCalled();
    expect(mc.pendingPopupReconciliations.size).toBeGreaterThan(0);
  });

  it('5. �������������� chrome-extension URL ����� ������ resolveRuntimeId �� �������� � createTab', async () => {
    const extensionsMod = require('../../src/api/extensions.js');
    extensionsMod.resolveRuntimeId.mockRejectedValue(new Error('fs error'));
    const unknownUrl = 'chrome-extension://dddddddddddddddddddddddddddddddd/popup.html';
    cdpManager.getHttpTabs.mockResolvedValue([]);
    await syncMasterState(mc, 'master-target-4', unknownUrl);
    expect(cdpManager.createTab).not.toHaveBeenCalled();
  });

  it('6. ������� _blank ��� native: createTab ���������� � ��������', async () => {
    const httpUrl = 'https://example.com/new';
    cdpManager.getHttpTabs.mockResolvedValue([]);
    cdpManager.createTab.mockResolvedValueOnce('slave1-created').mockResolvedValueOnce('slave2-created');
    await syncMasterState(mc, 'master-target-5', httpUrl);
    expect(cdpManager.createTab).toHaveBeenCalledTimes(2);
    expect(controller.getSlaveTabForMaster('master-target-5', slaveId1)).toBe('slave1-created');
  });

  it('7. ������� native popup �������������� reconciliation-�������� ����� timeout', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html?x=1#hash`;
    const slaveUrl1 = `chrome-extension://${fakeRuntimeSlave1}/popup.html?y=2`;
    cdpManager.getHttpTabs.mockResolvedValue([]);
    await syncMasterState(mc, 'master-target-7', masterUrl);
    expect(mc.pendingPopupReconciliations.size).toBe(2);
    // now late popup appears
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) return [{ targetId: 'late-native-1', url: slaveUrl1, type: 'page' }];
      return [];
    });
    await mc.reconcilePendingPopups();
    expect(controller.getSlaveTabForMaster('master-target-7', slaveId1)).toBe('late-native-1');
  });

  it('8. ������� native ����� ���������� fallback: ��������� �����������, mapping �� native', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    // simulate existing erroneous fallback mapping
    controller.mapTab('master-target-8', slaveId1, 'fallback-target');
    mc.createdPopupFallbackTargets.set(`master-target-8:${slaveId1}`, 'fallback-target');
    // ensure old fallback present in /json
    const fallbackTab = { targetId: 'fallback-target', url: slaveUrl, type: 'page' };
    const nativeTab = { targetId: 'native-late', url: slaveUrl, type: 'page' };
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) return [fallbackTab, nativeTab];
      return [];
    });
    // register pending
    mc.pendingPopupReconciliations.set(`master-target-8:${slaveId1}`, {
      masterTargetId: 'master-target-8',
      masterUrl,
      slaveId: slaveId1,
      expectedPathname: '/popup.html',
      slaveRuntimeId: fakeRuntimeSlave1,
      masterRuntimeId: fakeRuntimeMaster,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10000,
    });
    await mc.reconcilePendingPopups();
    expect(cdpManager.closeTarget).toHaveBeenCalledWith(slaveId1, 'fallback-target');
    expect(controller.getSlaveTabForMaster('master-target-8', slaveId1)).toBe('native-late');
  });

  it('9. ��������� ��������� ���� �� native �� ������ ��������', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    controller.mapTab('master-target-9', slaveId1, 'native-1');
    mc.pendingPopupReconciliations.set(`master-target-9:${slaveId1}`, {
      masterTargetId: 'master-target-9',
      masterUrl,
      slaveId: slaveId1,
      expectedPathname: '/popup.html',
      slaveRuntimeId: fakeRuntimeSlave1,
      masterRuntimeId: fakeRuntimeMaster,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10000,
    });
    cdpManager.getHttpTabs.mockResolvedValue([{ targetId: 'native-1', url: slaveUrl, type: 'page' }]);
    await mc.reconcilePendingPopups();
    // should be idempotent: still mapped to native-1, not closed
    expect(cdpManager.closeTarget).not.toHaveBeenCalled();
    expect(controller.getSlaveTabForMaster('master-target-9', slaveId1)).toBe('native-1');
    // pending should remain or be removed? Since candidate already mapped, tryReconcile returns false and pending stays
  });

  it('10. Extension target � ������ ID ��� pathname �� ��������', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const wrongIdUrl = `chrome-extension://eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/popup.html`;
    const wrongPathUrl = `chrome-extension://${fakeRuntimeSlave1}/other.html`;
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) return [{ targetId: 'wrong-id', url: wrongIdUrl, type: 'page' }, { targetId: 'wrong-path', url: wrongPathUrl, type: 'page' }];
      return [];
    });
    await syncMasterState(mc, 'master-target-10', masterUrl);
    // no mapping for wrong targets
    expect(controller.getSlaveTabForMaster('master-target-10', slaveId1)).toBeNull();
  });

  it('11. Remap in-place �� ������ ������� tabIndex', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    // setup tabIndex with two masters
    controller.tabMapping.clear();
    controller.tabIndex = [];
    controller.mapTab('master-A', slaveId1, 'slave-A');
    controller.mapTab('master-B', slaveId1, 'slave-B');
    const before = [...controller.tabIndex];
    controller.mapTab('master-target-11', slaveId1, 'fallback-11');
    mc.createdPopupFallbackTargets.set(`master-target-11:${slaveId1}`, 'fallback-11');
    const slaveUrl = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    cdpManager.getHttpTabs.mockResolvedValue([{ targetId: 'fallback-11', url: slaveUrl, type: 'page' }, { targetId: 'native-11', url: slaveUrl, type: 'page' }]);
    mc.pendingPopupReconciliations.set(`master-target-11:${slaveId1}`, {
      masterTargetId: 'master-target-11',
      masterUrl,
      slaveId: slaveId1,
      expectedPathname: '/popup.html',
      slaveRuntimeId: fakeRuntimeSlave1,
      masterRuntimeId: fakeRuntimeMaster,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10000,
    });
    await mc.reconcilePendingPopups();
    expect(controller.tabIndex).toEqual([...before, 'master-target-11']);
    expect(controller.tabIndex.indexOf('master-target-11')).toBe(before.length);
  });

  it('2. discoverActiveTab � Zerion �� ��������� Enter (������ �����������)', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    // master has new tab
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === masterId) return [{ targetId: 'new-master', url: masterUrl, type: 'page' }];
      if (pid === slaveId1) return [{ targetId: 'late-slave', url: slaveUrl, type: 'page' }];
      return [];
    });
    // make _findNativeSlaveTab delay 200ms per attempt (12 attempts = 2.4s) but we mock quickly
    // measure duration of discoverActiveTab
    const start = Date.now();
    await mc.discoverActiveTab();
    const dur = Date.now() - start;
    // Should not wait full 2.5s, should return quickly (fire-and-forget for Zerion)
    expect(dur).toBeLessThan(1000);
  });

  it('parallel: �������� slave-popup �����������, ���� ��������� �� ��������� ������', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl1 = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    const slaveUrl2 = `chrome-extension://${fakeRuntimeSlave2}/popup.html`;
    let t1 = 0, t2 = 0;
    cdpManager.getHttpTabs.mockImplementation(async (pid) => {
      if (pid === slaveId1) {
        t1++;
        if (t1 < 5) { await new Promise(r=>setTimeout(r, 50)); return []; }
        return [{ targetId: 'native1', url: slaveUrl1, type: 'page' }];
      }
      if (pid === slaveId2) {
        t2++;
        if (t2 < 2) { await new Promise(r=>setTimeout(r, 50)); return []; }
        return [{ targetId: 'native2', url: slaveUrl2, type: 'page' }];
      }
      return [];
    });
    const start = Date.now();
    await syncMasterState(mc, 'master-par', masterUrl);
    const dur = Date.now() - start;
    // parallel => duration approx max delay, not sum. Slowest ~ 4*200=800ms, sum would be ~1200ms. Check less than 1500
    expect(dur).toBeLessThan(1500);
    expect(controller.getSlaveTabForMaster('master-par', slaveId1)).toBe('native1');
    expect(controller.getSlaveTabForMaster('master-par', slaveId2)).toBe('native2');
  });

  it('9b. pending ��������� ��� ����������� ����������� mapping (���������������)', async () => {
    const masterUrl = `chrome-extension://${fakeRuntimeMaster}/popup.html`;
    const slaveUrl = `chrome-extension://${fakeRuntimeSlave1}/popup.html`;
    // already correctly mapped
    controller.mapTab('master-pending-clean', slaveId1, 'native-correct');
    cdpManager.getHttpTabs.mockResolvedValue([{ targetId: 'native-correct', url: slaveUrl, type: 'page' }]);
    mc.pendingPopupReconciliations.set(`master-pending-clean:${slaveId1}`, {
      masterTargetId: 'master-pending-clean',
      masterUrl,
      slaveId: slaveId1,
      expectedPathname: '/popup.html',
      slaveRuntimeId: fakeRuntimeSlave1,
      masterRuntimeId: fakeRuntimeMaster,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10000,
    });
    await mc.reconcilePendingPopups();
    expect(mc.pendingPopupReconciliations.has(`master-pending-clean:${slaveId1}`)).toBe(false);
  });
});

describe('os-keyboard Enter �� ����������� ���������� popup-wait (������ �������)', () => {
  let app;
  let controllerCb;
  let tmpDir2;
  let origAppData;
  let origDataDir;
  let mId;
  let sId;
  let fakeRuntime = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  it('POST /os-keyboard Enter ������������ ������ ���� ��� pending Zerion popup', async () => {
    origAppData = process.env.APPDATA;
    origDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-test2-'));
    process.env.APPDATA = tmpDir2;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir2;
    fs.mkdirSync(tmpDir2, { recursive: true });
    const { initDatabase } = require('../../src/db/index.js');
    initDatabase();
    const db = require('../../src/db').getDatabase();
    const pq = createProfileQueries(db);
    const master = pq.create({
      name: 'master-kb', platform: 'windows', fingerprint_seed: 'seed-kb', user_agent: 'Mozilla/5.0', screen_resolution: '1920x1080', hardware_cores: 4, hardware_memory: 8, extensions: ['ext-kb'],
    });
    pq.updatePid(master.id, 9999);
    mId = master.id;
    const slave = pq.create({
      name: 'slave-kb', platform: 'windows', fingerprint_seed: 'seed-kb2', user_agent: 'Mozilla/5.0', screen_resolution: '1920x1080', hardware_cores: 4, hardware_memory: 8, extensions: ['ext-kb'],
    });
    sId = slave.id;
    const extensionsMod = require('../../src/api/extensions.js');
    const spyRes = vi.spyOn(extensionsMod, 'resolveRuntimeId').mockResolvedValue(fakeRuntime);
    const cdp = require('../../src/multi-control/cdp-manager.js').cdpManager;
    const mc2 = require('../../src/api/multi-control.js');
    controllerCb = require('../../src/multi-control').controller;
    controllerCb.stop();
    mc2.pendingPopupReconciliations.clear();
    mc2.createdPopupFallbackTargets.clear();
    controllerCb.setMaster(mId);
    await controllerCb.addSlave(sId);
    cdp.browserConnections.set(mId, { targetSessions: new Map([['existing', { sessionId: 's0' }]]), cdpPort: 9222, ws: { send: vi.fn() } });
    cdp.browserConnections.set(sId, { targetSessions: new Map(), cdpPort: 9223, ws: { send: vi.fn() } });
    // master has new Zerion tab
    vi.spyOn(cdp, 'getHttpTabs').mockImplementation(async (pid) => {
      if (pid === mId) return [{ targetId: 'new-master-zerion', url: `chrome-extension://${fakeRuntime}/popup.html`, type: 'page' }];
      if (pid === sId) {
        await new Promise(r => setTimeout(r, 800));
        return [{ targetId: 'late-native', url: `chrome-extension://${fakeRuntime}/popup.html`, type: 'page' }];
      }
      return [];
    });
    vi.spyOn(cdp, 'attachToExistingTarget').mockResolvedValue({});
    app = express();
    app.use(express.json());
    app.use('/api/multi-control', require('../../src/api/multi-control.js'));
    const start = Date.now();
    await supertest(app).post('/api/multi-control/os-keyboard').send({ type: 'keyDown', key: 'Enter', sourcePid: 9999 }).expect(200);
    const dur = Date.now() - start;
    expect(dur).toBeLessThan(1000);
    // Enter не блокирует popup-wait (discoverActiveTab вернулся быстро). Но
    // фоновый pair-sync продолжается: дожидаемся его, чтобы не оставить
    // continuation после восстановления mocks (unhandled bc.ws.on в следующем describe).
    await Promise.all(Array.from(mc2.pendingTabSyncs.values()));
    spyRes.mockRestore();
    controllerCb.stop();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (origAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = origAppData;
    if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
    if (tmpDir2) try { fs.rmSync(tmpDir2, { recursive: true, force: true }); } catch {}
  });
});

// ============================================================
// ТЕСТЫ: lifecycle вкладок — Ctrl+W, onboarding, activation, reconciliation
// (реальные экспортированные helpers/routes из src/api/multi-control.js)
// ============================================================
describe('multi-control lifecycle: Ctrl+W, onboarding, activation, reconciliation', () => {
  let controller;
  let cdpManager;
  let mc;
  let tmpDir;
  let originalAppData;
  let originalDataDir;
  let masterId;
  let slaveId1;
  let slaveId2;
  const extFolder = 'test-ext-folder';
  const fakeRuntimeMaster = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const fakeRuntimeSlave1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const fakeRuntimeSlave2 = 'cccccccccccccccccccccccccccccccc';
  const ONBOARDING_URL = `chrome-extension://${fakeRuntimeMaster}/popup.8e8f209b.html?windowType=tab&appMode=onboarding#/onboarding/welcome`;

  function createProfileWithExt(name) {
    const { initDatabase } = require('../../src/db/index.js');
    const db = require('../../src/db').getDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.create({
      name,
      platform: 'windows',
      fingerprint_seed: 'seed-' + name,
      user_agent: 'Mozilla/5.0',
      screen_resolution: '1920x1080',
      hardware_cores: 4,
      hardware_memory: 8,
      extensions: [extFolder],
    });
    return profile;
  }

  function setupBrowserConnections() {
    cdpManager.browserConnections.set(masterId, { targetSessions: new Map(), cdpPort: 9222, ws: { send: vi.fn() } });
    cdpManager.browserConnections.set(slaveId1, { targetSessions: new Map(), cdpPort: 9223, ws: { send: vi.fn() } });
    cdpManager.browserConnections.set(slaveId2, { targetSessions: new Map(), cdpPort: 9224, ws: { send: vi.fn() } });
  }

  function mockCdp() {
    vi.spyOn(cdpManager, 'getHttpTabs').mockResolvedValue([]);
    vi.spyOn(cdpManager, 'attachToExistingTarget').mockImplementation(async (pid, targetId) => {
      const bc = cdpManager.browserConnections.get(pid);
      const session = { ws: bc?.ws || {}, sessionId: 'sess:' + pid + ':' + targetId, targetId, profileId: pid };
      if (bc) bc.targetSessions.set(targetId, session);
      return session;
    });
    vi.spyOn(cdpManager, 'createTab').mockImplementation(async (pid, url) => {
      mc.createCalls = mc.createCalls || [];
      const id = 'tab:' + pid + ':' + mc.createCalls.length;
      mc.createCalls.push({ pid, url, id });
      return id;
    });
    vi.spyOn(cdpManager, 'closeTarget').mockImplementation(() => {});
    vi.spyOn(cdpManager, 'navigateTo').mockImplementation(() => {});
    vi.spyOn(cdpManager, 'navigateToSession').mockImplementation(() => {});
    vi.spyOn(cdpManager, 'activateAndFocusTarget').mockResolvedValue(undefined);
    vi.spyOn(controller, '_enforceSlaveFocusOnActiveTab').mockResolvedValue(undefined);
  }

  beforeEach(() => {
    vi.resetModules();
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lifecycle-test-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });
    const { initDatabase } = require('../../src/db/index.js');
    initDatabase();
    const m = createProfileWithExt('master');
    const s1 = createProfileWithExt('slave1');
    const s2 = createProfileWithExt('slave2');
    masterId = m.id;
    slaveId1 = s1.id;
    slaveId2 = s2.id;

    const extensionsMod = require('../../src/api/extensions.js');
    vi.spyOn(extensionsMod, 'resolveRuntimeId').mockImplementation(async (extPath, profileDir) => {
      if (profileDir && profileDir.includes(masterId)) return fakeRuntimeMaster;
      if (profileDir && profileDir.includes(slaveId1)) return fakeRuntimeSlave1;
      if (profileDir && profileDir.includes(slaveId2)) return fakeRuntimeSlave2;
      return fakeRuntimeMaster;
    });
    vi.spyOn(extensionsMod, 'getExtensionsDir').mockReturnValue(path.join(tmpDir, 'extensions'));

    controller = require('../../src/multi-control').controller;
    cdpManager = require('../../src/multi-control/cdp-manager.js').cdpManager;
    mc = require('../../src/api/multi-control.js');
    controller.stop();
    mc.pendingPopupReconciliations.clear();
    mc.createdPopupFallbackTargets.clear();
    mc.masterTabStates.clear();
    mc.pendingTabSyncs.clear();
    mc.createdSyncTargets.clear();
    mc.pairAppliedRevision.clear();
    mc.attachedMasterTabs.clear();
    mc.pendingMasterTabClosures.clear();
    mc.createCalls = [];
    controller.setMaster(masterId);
    controller.addSlave(slaveId1);
    controller.addSlave(slaveId2);
    setupBrowserConnections();
    mockCdp();
  });

  afterEach(() => {
    for (const [, entry] of mc.pendingMasterTabClosures) {
      if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
    }
    controller.stop();
    mc.pendingPopupReconciliations.clear();
    mc.createdPopupFallbackTargets.clear();
    mc.pendingMasterTabClosures.clear();
    const { closeDatabase } = require('../../src/db/index.js');
    closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;

    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('семантическая классификация extension targets', () => {
    it('onboarding URL с windowType=tab классифицируется как zerion-tab, а не popup', async () => {
      expect(await mc.classifyMasterUrl(ONBOARDING_URL)).toBe('zerion-tab');
      expect(mc.pendingPopupReconciliations.size).toBe(0);
    });

    it('windowType=tab всегда переопределяет имя popup.*.html', async () => {
      const url = `chrome-extension://${fakeRuntimeMaster}/popup.8e8f209b.html?windowType=tab#/x`;
      expect(await mc.classifyMasterUrl(url)).toBe('zerion-tab');
    });

    it('popup.html без windowType классифицируется как zerion-popup', async () => {
      expect(await mc.classifyMasterUrl(`chrome-extension://${fakeRuntimeMaster}/popup.html`)).toBe('zerion-popup');
      expect(await mc.classifyMasterUrl(`chrome-extension://${fakeRuntimeMaster}/popup.8e8f209b.html`)).toBe('zerion-popup');
    });

    it('windowType=popup/dialog классифицируются как zerion-popup', async () => {
      expect(await mc.classifyMasterUrl(`chrome-extension://${fakeRuntimeMaster}/index.html?windowType=popup`)).toBe('zerion-popup');
      expect(await mc.classifyMasterUrl(`chrome-extension://${fakeRuntimeMaster}/index.html?windowType=dialog`)).toBe('zerion-popup');
    });

    it('не-Zerion chrome-extension классифицируется как other-extension', async () => {
      expect(await mc.classifyMasterUrl('chrome-extension://dddddddddddddddddddddddddddddddd/popup.html')).toBe('other-extension');
    });

    it('about:blank и chrome://newtab классифицируются как new-tab', async () => {
      expect(await mc.classifyMasterUrl('about:blank')).toBe('new-tab');
      expect(await mc.classifyMasterUrl('chrome://newtab/')).toBe('new-tab');
    });
  });

  describe('Ctrl+W: двухфазное идемпотентное закрытие', () => {
    it('средняя вкладка: fallback выбирает сохранённый nextTabId после 500ms без activation', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.mapTab('tab-3', slaveId1, 's1-t3');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t2');
      expect(controller.getSlaveTabForMaster('tab-2', slaveId1)).toBeNull();
      expect(controller.tabIndex).toEqual(['tab-1', 'tab-2', 'tab-3']);

      mc.handleMasterTabDestroyed('tab-2');
      expect(controller.tabIndex).toEqual(['tab-1', 'tab-3']);
      expect(controller.activeMasterTab).toBe('tab-2');

      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-3');
    });

    it('закрытие последней вкладки: fallback выбирает сохранённый prevTabId', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t2');
      mc.handleMasterTabDestroyed('tab-2');
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-1');
    });

    it('закрытие первой вкладки: fallback выбирает nextTabId', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.setActiveMasterTab('tab-1');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-1');
      mc.handleMasterTabDestroyed('tab-1');
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-2');
    });

    it('master destroyed раньше slave destroyed безопасен', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleMasterTabDestroyed('tab-2');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t2');
      expect(controller.tabMapping.has('tab-2')).toBe(false);
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-1');
    });

    it('несколько slave присылают события в разном порядке — mappings остальных сохраняются', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-1', slaveId2, 's2-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.mapTab('tab-2', slaveId2, 's2-t2');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleSlaveTabDestroyed(slaveId2, 's2-t2');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t2');
      mc.handleMasterTabDestroyed('tab-2');

      expect(controller.getSlaveTabForMaster('tab-1', slaveId1)).toBe('s1-t1');
      expect(controller.getSlaveTabForMaster('tab-1', slaveId2)).toBe('s2-t1');
      expect(controller.tabIndex).toEqual(['tab-1']);
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-1');
    });

    it('повторные callbacks не повреждают mapping (идемпотентность)', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-1', slaveId2, 's2-t1');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-1');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t1');
      mc.handleSlaveTabDestroyed(slaveId1, 's1-t1');
      mc.handleMasterTabDestroyed('tab-1');
      mc.handleMasterTabDestroyed('tab-1');
      vi.advanceTimersByTime(500);
      expect(controller.tabIndex).toEqual([]);
      expect(controller.activeMasterTab).toBeNull();
    });

    it('master tab без mapping не закрывает default/info target', async () => {
      const bc = cdpManager.browserConnections.get(slaveId1);
      bc.targetSessions.set('info-target', { sessionId: 'info-sess', targetId: 'info-target', profileId: slaveId1 });
      controller.mapTab('tab-1', slaveId2, 's2-t1');

      await mc.prepareMasterTabClosure('tab-1');
      const closeCalls = cdpManager.closeTarget.mock.calls.filter(c => c[0] === slaveId1);
      expect(closeCalls).toHaveLength(0);
      expect(cdpManager.closeTarget).toHaveBeenCalledWith(slaveId2, 's2-t1');
    });

    it('ручное закрытие одного slave-target не меняет activeMasterTab и registry', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-1', slaveId2, 's2-t1');
      controller.setActiveMasterTab('tab-1');

      mc.handleSlaveTabDestroyed(slaveId1, 's1-t1');
      expect(controller.activeMasterTab).toBe('tab-1');
      expect(controller.tabIndex).toEqual(['tab-1']);
      expect(controller.getSlaveTabForMaster('tab-1', slaveId2)).toBe('s2-t1');
    });

    it('новый tab после серии закрытий получает mapping без позиционного алгоритма', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-1', slaveId2, 's2-t1');
      controller.setActiveMasterTab('tab-1');
      vi.useFakeTimers();
      await mc.prepareMasterTabClosure('tab-1');
      mc.handleMasterTabDestroyed('tab-1');
      vi.advanceTimersByTime(500);
      vi.useRealTimers();

      await syncMasterState(mc, 'new-tab', 'http://example.com');
      expect(controller.getSlaveTabForMaster('new-tab', slaveId1)).toBeTruthy();
      expect(controller.getSlaveTabForMaster('new-tab', slaveId2)).toBeTruthy();
      expect(controller.tabIndex).toEqual(['new-tab']);
    });
  });

  describe('onboarding: Zerion tab с заменой runtime ID', () => {
    it('создаёт ровно один target на slave с переведённым URL и без popup reconciliation', async () => {
      const s1Url = mc.translateExtensionUrl(ONBOARDING_URL, fakeRuntimeSlave1);
      const s2Url = mc.translateExtensionUrl(ONBOARDING_URL, fakeRuntimeSlave2);
      await syncMasterState(mc, 'master-t1', ONBOARDING_URL);

      expect(mc.createCalls).toHaveLength(2);
      expect(mc.createCalls[0].url).toBe(s1Url);
      expect(mc.createCalls[1].url).toBe(s2Url);
      expect(controller.getSlaveTabForMaster('master-t1', slaveId1)).toBeTruthy();
      expect(controller.getSlaveTabForMaster('master-t1', slaveId2)).toBeTruthy();
      expect(mc.pendingPopupReconciliations.size).toBe(0);
    });

    it('повторный discovery/attach не создаёт дубли', async () => {
      await syncMasterState(mc, 'master-t1', ONBOARDING_URL);
      await syncMasterState(mc, 'master-t1', ONBOARDING_URL);
      expect(mc.createCalls).toHaveLength(2);
    });

    it('навигация master zerion-tab навигирует mapped session переведённым URL', async () => {
      await syncMasterState(mc, 'master-t1', ONBOARDING_URL);
      const url2 = `chrome-extension://${fakeRuntimeMaster}/popup.8e8f209b.html?windowType=tab&appMode=wallet#/wallet`;
      const s1Url2 = mc.translateExtensionUrl(url2, fakeRuntimeSlave1);
      const s2Url2 = mc.translateExtensionUrl(url2, fakeRuntimeSlave2);
      await syncMasterState(mc, 'master-t1', url2);

      const s1Nav = cdpManager.navigateToSession.mock.calls.filter(c => c[0] === slaveId1 && c[2] === s1Url2);
      const s2Nav = cdpManager.navigateToSession.mock.calls.filter(c => c[0] === slaveId2 && c[2] === s2Url2);
      expect(s1Nav.length).toBeGreaterThan(0);
      expect(s2Nav.length).toBeGreaterThan(0);
      expect(cdpManager.navigateTo).not.toHaveBeenCalled();
    });

    it('два незамапленных target с одинаковым ожидаемым URL неоднозначны — создаётся новый target', async () => {
      const s1Url = mc.translateExtensionUrl(ONBOARDING_URL, fakeRuntimeSlave1);
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        if (pid === slaveId1) return [{ targetId: 'dup-1', url: s1Url, type: 'page' }, { targetId: 'dup-2', url: s1Url, type: 'page' }];
        return [];
      });
      const before = mc.createCalls.length;
      await syncMasterState(mc, 'master-t1', ONBOARDING_URL);
      // slave-1 создал новый target, а не выбрал неоднозначный существующий
      const s1Creates = mc.createCalls.slice(before).filter(c => c.pid === slaveId1);
      expect(s1Creates).toHaveLength(1);
      expect(controller.getSlaveTabForMaster('master-t1', slaveId1)).not.toBe('dup-1');
      expect(controller.getSlaveTabForMaster('master-t1', slaveId1)).not.toBe('dup-2');
      // неоднозначные существующие targets не закрыты
      expect(cdpManager.closeTarget).not.toHaveBeenCalledWith(slaveId1, 'dup-1');
      expect(cdpManager.closeTarget).not.toHaveBeenCalledWith(slaveId1, 'dup-2');
    });

    it('initial sessions с несовпадающими ожидаемыми URL не маппятся', async () => {
      const masterUrl = `http://127.0.0.1:1/profile-info/${masterId}`;
      const bc = cdpManager.browserConnections.get(slaveId1);
      bc.targetSessions.set('slave-default', { sessionId: 'ds', targetId: 'slave-default', profileId: slaveId1 });
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        if (pid === masterId) return [{ targetId: 'master-info', url: masterUrl, type: 'page' }];
        if (pid === slaveId1) return [{ targetId: 'slave-default', url: 'http://other.com', type: 'page' }];
        return [];
      });
      await syncMasterState(mc, 'master-info', masterUrl);
      expect(controller.getSlaveTabForMaster('master-info', slaveId1)).not.toBe('slave-default');
      expect(controller.getSlaveTabForMaster('master-info', slaveId1)).toBeTruthy();
    });

    it('/profile-info/<masterId> → /profile-info/<encodeURIComponent(slaveId)> и может быть initial mapping', async () => {
      const masterUrl = `http://127.0.0.1:1/profile-info/${masterId}`;
      const expectedSlave = `http://127.0.0.1:1/profile-info/${encodeURIComponent(slaveId1)}`;
      const bc = cdpManager.browserConnections.get(slaveId1);
      bc.targetSessions.set('slave-info', { sessionId: 'ds', targetId: 'slave-info', profileId: slaveId1 });
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        if (pid === masterId) return [{ targetId: 'master-info', url: masterUrl, type: 'page' }];
        if (pid === slaveId1) return [{ targetId: 'slave-info', url: expectedSlave, type: 'page' }];
        return [];
      });
      await syncMasterState(mc, 'master-info', masterUrl);
      expect(controller.getSlaveTabForMaster('master-info', slaveId1)).toBe('slave-info');
    });
  });

  describe('activation: только реальный focus', () => {
    it('реальное activation меняет активный tab и slave focus', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      mc._handleMasterActivation('tab-2');
      expect(controller.activeMasterTab).toBe('tab-2');
      expect(cdpManager.activateAndFocusTarget).toHaveBeenCalledWith(slaveId1, 's1-t2');
    });

    it('activation до 500ms отменяет fallback-таймер', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleMasterTabDestroyed('tab-2');
      mc._handleMasterActivation('tab-1');
      vi.advanceTimersByTime(1000);
      expect(controller.activeMasterTab).toBe('tab-1');
      expect(mc.pendingMasterTabClosures.size).toBe(0);
    });

    it('запоздалая реальная activation корректирует focus после fallback', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.mapTab('tab-2', slaveId1, 's1-t2');
      controller.mapTab('tab-3', slaveId1, 's1-t3');
      controller.setActiveMasterTab('tab-2');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-2');
      mc.handleMasterTabDestroyed('tab-2');
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBe('tab-3');
      mc._handleMasterActivation('tab-1');
      expect(controller.activeMasterTab).toBe('tab-1');
    });

    it('закрытие последнего живого target без соседей → активный tab null', async () => {
      controller.mapTab('tab-1', slaveId1, 's1-t1');
      controller.setActiveMasterTab('tab-1');
      vi.useFakeTimers();

      await mc.prepareMasterTabClosure('tab-1');
      mc.handleMasterTabDestroyed('tab-1');
      vi.advanceTimersByTime(500);
      expect(controller.activeMasterTab).toBeNull();
    });
  });

  describe('startup race: new-tab → onboarding', () => {
    it('ревизия увеличивается, второй Promise пары не создаётся, ровно один target на slave', async () => {
      let releaseHttp;
      const gate = new Promise(resolve => { releaseHttp = resolve; });
      const origGetTabs = cdpManager.getHttpTabs.getMockImplementation();
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        if (pid === slaveId1) await gate;
        return origGetTabs(pid);
      });

      const p1 = mc._registerMasterState('master-t1', 'chrome://newtab/');
      await new Promise(r => setTimeout(r, 10));
      // slave-2 уже создал blank, slave-1 ещё в discovery
      await mc._registerMasterState('master-t1', ONBOARDING_URL);
      const state = mc.masterTabStates.get('master-t1');
      expect(state.revision).toBe(2);

      releaseHttp();
      await p1;
      await Promise.all(Array.from(mc.pendingTabSyncs.values()));

      // каждый slave имеет ровно один mapping/target
      const s1Mapping = controller.getSlaveTabForMaster('master-t1', slaveId1);
      const s2Mapping = controller.getSlaveTabForMaster('master-t1', slaveId2);
      expect(s1Mapping).toBeTruthy();
      expect(s2Mapping).toBeTruthy();
      expect(mc.createdSyncTargets.size).toBe(2);
      // createTab — ровно по одному на slave
      const s1Create = mc.createCalls.filter(c => c.pid === slaveId1);
      const s2Create = mc.createCalls.filter(c => c.pid === slaveId2);
      expect(s1Create).toHaveLength(1);
      expect(s2Create).toHaveLength(1);
      // навигация обоих на переведённый onboarding URL
      const s1Url = mc.translateExtensionUrl(ONBOARDING_URL, fakeRuntimeSlave1);
      const s2Url = mc.translateExtensionUrl(ONBOARDING_URL, fakeRuntimeSlave2);
      expect(cdpManager.navigateToSession.mock.calls.some(c => c[0] === slaveId1 && c[2] === s1Url)).toBe(true);
      expect(cdpManager.navigateToSession.mock.calls.some(c => c[0] === slaveId2 && c[2] === s2Url)).toBe(true);
    });
  });

  describe('pair-sync navigation: без повторного Page.navigate', () => {
    it('target, созданный с expected URL, не получает Page.navigate', async () => {
      const url = 'https://example.com/page';
      await syncMasterState(mc, 'master-nav-1', url);
      expect(mc.createCalls).toHaveLength(2);
      expect(cdpManager.navigateToSession).not.toHaveBeenCalled();
    });

    it('identity candidate с expected URL не получает Page.navigate', async () => {
      const url = 'https://example.com/page';
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        if (pid === slaveId1) return [{ targetId: 'native-cand', url, type: 'page' }];
        return [];
      });
      await syncMasterState(mc, 'master-nav-2', url);
      expect(controller.getSlaveTabForMaster('master-nav-2', slaveId1)).toBe('native-cand');
      expect(cdpManager.navigateToSession).not.toHaveBeenCalled();
    });

    it('mapped blank target при new-tab → onboarding получает ровно одну navigation', async () => {
      await syncMasterState(mc, 'master-nav-3', 'chrome://newtab/');
      expect(mc.createCalls).toHaveLength(2);
      cdpManager.navigateToSession.mockClear();
      await syncMasterState(mc, 'master-nav-3', ONBOARDING_URL);
      const s1Nav = cdpManager.navigateToSession.mock.calls.filter(c => c[0] === slaveId1);
      const s2Nav = cdpManager.navigateToSession.mock.calls.filter(c => c[0] === slaveId2);
      expect(s1Nav).toHaveLength(1);
      expect(s2Nav).toHaveLength(1);
    });

    it('existing mapped target с уже совпавшим URL не навигируется', async () => {
      const url = 'https://example.com/page';
      await syncMasterState(mc, 'master-nav-4', url);
      cdpManager.navigateToSession.mockClear();
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        const mapped = controller.getSlaveTabForMaster('master-nav-4', pid);
        return mapped ? [{ targetId: mapped, url, type: 'page' }] : [];
      });
      const outcome = await mc._applyPairState('master-nav-4', slaveId1, { url, type: 'http', revision: 5 });
      expect(outcome).toBe('applied');
      expect(cdpManager.navigateToSession).not.toHaveBeenCalled();
    });

    it('existing mapped target с другим URL навигируется ровно один раз', async () => {
      const url1 = 'https://example.com/one';
      const url2 = 'https://example.com/two';
      await syncMasterState(mc, 'master-nav-5', url1);
      cdpManager.navigateToSession.mockClear();
      cdpManager.navigateToSession.mockResolvedValue({ navigated: true, contextReady: true });
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        const mapped = controller.getSlaveTabForMaster('master-nav-5', pid);
        return mapped ? [{ targetId: mapped, url: url1, type: 'page' }] : [];
      });
      const outcome = await mc._applyPairState('master-nav-5', slaveId1, { url: url2, type: 'http', revision: 5 });
      expect(outcome).toBe('applied');
      const navCalls = cdpManager.navigateToSession.mock.calls.filter(c => c[0] === slaveId1);
      expect(navCalls).toHaveLength(1);
      expect(navCalls[0][2]).toBe(url2);
    });

    it('pair revision не applied при contextReady:false', async () => {
      const url = 'https://example.com/page';
      await syncMasterState(mc, 'master-nav-6', url);
      cdpManager.getHttpTabs.mockImplementation(async (pid) => {
        const mapped = controller.getSlaveTabForMaster('master-nav-6', pid);
        return mapped ? [{ targetId: mapped, url: 'https://example.com/old', type: 'page' }] : [];
      });
      cdpManager.navigateToSession.mockResolvedValue({ navigated: true, contextReady: false });
      const outcome = await mc._applyPairState('master-nav-6', slaveId1, { url, type: 'http', revision: 9 });
      expect(outcome).toBe('retry');
    });
  });
});
