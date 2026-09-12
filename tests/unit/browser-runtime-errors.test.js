import { describe, it, expect } from 'vitest';
import {
  ProfileDirNotFoundError,
  ProfileNotFoundError,
  ProfileBusyError,
  BrowserNotInstalledError,
  BrowserStartFailedError,
  RuntimeShuttingDownError,
  InstanceNotFoundError,
  RuntimeErrorCode,
} from '../../src/runtime/browser-runtime';

describe('Runtime errors — no filesystem path leakage', () => {
  it('ProfileDirNotFoundError does not expose path in details', () => {
    const err = new ProfileDirNotFoundError('p1');
    expect(err.details).toEqual({});
    expect(err.profileId).toBe('p1');
    expect(err.code).toBe(RuntimeErrorCode.PROFILE_DIR_NOT_FOUND);
    expect(err.message).not.toContain('/');
    expect(err.message).not.toContain('p1');
  });

  it('ProfileNotFoundError does not expose internal state', () => {
    const err = new ProfileNotFoundError('p1');
    expect(err.profileId).toBe('p1');
    expect(err.code).toBe(RuntimeErrorCode.PROFILE_NOT_FOUND);
  });

  it('ProfileBusyError includes profileId', () => {
    const err = new ProfileBusyError('p1');
    expect(err.profileId).toBe('p1');
    expect(err.code).toBe(RuntimeErrorCode.PROFILE_BUSY);
  });

  it('BrowserNotInstalledError has no details', () => {
    const err = new BrowserNotInstalledError();
    expect(err.code).toBe(RuntimeErrorCode.BROWSER_NOT_INSTALLED);
  });

  it('BrowserStartFailedError preserves cause', () => {
    const cause = new Error('spawn failed');
    const err = new BrowserStartFailedError('Start failed', cause);
    expect(err.cause).toBe(cause);
    expect(err.code).toBe(RuntimeErrorCode.BROWSER_START_FAILED);
  });

  it('RuntimeShuttingDownError has correct code', () => {
    const err = new RuntimeShuttingDownError();
    expect(err.code).toBe(RuntimeErrorCode.RUNTIME_SHUTTING_DOWN);
  });

  it('InstanceNotFoundError includes browserInstanceId', () => {
    const err = new InstanceNotFoundError('inst-123');
    expect(err.browserInstanceId).toBe('inst-123');
    expect(err.code).toBe(RuntimeErrorCode.INSTANCE_NOT_FOUND);
  });
});
