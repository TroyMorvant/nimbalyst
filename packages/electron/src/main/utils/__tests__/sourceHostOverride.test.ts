// @vitest-environment node
import { describe, expect, it, beforeEach, vi } from 'vitest';

let backing: Record<string, unknown> = {};

vi.mock('electron-store', () => {
  class FakeStore {
    path = '/mock/path/workspace-settings.json';
    get store() {
      return JSON.parse(JSON.stringify(backing));
    }
    get(key: string) {
      return JSON.parse(JSON.stringify(backing))[key];
    }
    set(key: string, value: unknown) {
      backing[key] = JSON.parse(JSON.stringify(value));
    }
    delete(key: string) {
      delete backing[key];
    }
  }
  return { default: FakeStore };
});

const WS_A = '/tmp/source-host-a';
const WS_B = '/tmp/source-host-b';

async function loadStore() {
  const store = await import('../store');
  store.invalidateWorkspaceStoreCache();
  return store;
}

describe('source host override', () => {
  beforeEach(() => {
    backing = {};
  });

  it('is undefined until set', async () => {
    const { getSourceHostOverride } = await loadStore();
    expect(getSourceHostOverride(WS_A)).toBeUndefined();
  });

  it('round-trips a provider with an apiHost', async () => {
    const { setSourceHostOverride, getSourceHostOverride } = await loadStore();
    setSourceHostOverride(WS_A, { provider: 'gitlab', apiHost: 'gitlab.example.com' });
    expect(getSourceHostOverride(WS_A)).toEqual({ provider: 'gitlab', apiHost: 'gitlab.example.com' });
  });

  it('trims and lowercases apiHost and drops an empty one', async () => {
    const { setSourceHostOverride, getSourceHostOverride } = await loadStore();
    setSourceHostOverride(WS_A, { provider: 'gitlab', apiHost: '  GL.Corp ' });
    expect(getSourceHostOverride(WS_A)).toEqual({ provider: 'gitlab', apiHost: 'gl.corp' });
    setSourceHostOverride(WS_A, { provider: 'none', apiHost: '   ' });
    expect(getSourceHostOverride(WS_A)).toEqual({ provider: 'none' });
  });

  it('null deletes the override and leaves other workspaces alone', async () => {
    const { setSourceHostOverride, getSourceHostOverride } = await loadStore();
    setSourceHostOverride(WS_A, { provider: 'github' });
    setSourceHostOverride(WS_B, { provider: 'gitlab' });
    setSourceHostOverride(WS_A, null);
    expect(getSourceHostOverride(WS_A)).toBeUndefined();
    expect(getSourceHostOverride(WS_B)).toEqual({ provider: 'gitlab' });
  });
});
