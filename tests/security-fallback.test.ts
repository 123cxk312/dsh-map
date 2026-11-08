import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRgb } from '../src/image/io.ts';
import { importFile } from '../src/import/index.ts';
import {
  assertSafeFsOrFallback,
  UnsafeFsRequiredError,
} from '../src/security/index.ts';

const originalNodeEnv = process.env.NODE_ENV;

function setNodeEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
}

function unsafe(error: unknown): boolean {
  return error instanceof UnsafeFsRequiredError && error.code === 'ERR_UNSAFE_FS_REQUIRED';
}

test('assertSafeFsOrFallback requires SafeFs outside test/development', () => {
  setNodeEnv('production');
  try {
    assert.throws(() => assertSafeFsOrFallback(undefined, 'importFile'), unsafe);
    assert.doesNotThrow(() =>
      assertSafeFsOrFallback(undefined, 'importFile', { allowUnsafeFallback: true }),
    );
  } finally {
    setNodeEnv(originalNodeEnv);
  }
});

test('assertSafeFsOrFallback allows NODE_ENV=test', () => {
  setNodeEnv('test');
  try {
    assert.doesNotThrow(() => assertSafeFsOrFallback(undefined, 'loadRgb'));
  } finally {
    setNodeEnv(originalNodeEnv);
  }
});

test('importFile enforces SafeFs in production', async () => {
  setNodeEnv('production');
  try {
    await assert.rejects(
      () => importFile('samples/simple.csv', { id: 'fallback_import', name: 'fallback' }),
      unsafe,
    );
  } finally {
    setNodeEnv(originalNodeEnv);
  }
});

test('loadRgb enforces SafeFs in production', async () => {
  setNodeEnv('production');
  try {
    await assert.rejects(
      () => loadRgb('samples/rpg-dungeon-2/stitched.png'),
      unsafe,
    );
  } finally {
    setNodeEnv(originalNodeEnv);
  }
});
