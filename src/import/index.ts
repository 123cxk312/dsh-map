import { extname } from 'node:path';
import { ensureEntityAudit } from '../map/audit.ts';
import { assertSafeFsOrFallback, createDefaultSafeFs } from '../security/index.ts';
import type { SafeFs } from '../security/index.ts';
import { importCsv } from './csv.ts';
import { importLdtk } from './ldtk.ts';
import { importJson } from './json.ts';
import { importTmx } from './tmx.ts';
import type { ImportOptions, ImportResult } from './common.ts';

export type ImportFormat = 'csv' | 'json' | 'tmx' | 'ldtk';

export interface ImportFileOptions extends ImportOptions {
  walkableMode?: 'solid' | 'open';
  levelId?: string;
  maxBytes?: number;
  allowUnsafeFallback?: boolean;
}

export function importText(text: string, format: ImportFormat, options: ImportFileOptions): ImportResult {
  let result: ImportResult;
  switch (format) {
    case 'csv':
      result = importCsv(text, options);
      break;
    case 'json':
      result = importJson(text, options);
      break;
    case 'tmx':
      result = importTmx(text, options);
      break;
    case 'ldtk':
      result = importLdtk(text, options);
      break;
    default:
      throw new Error(`unsupported format: ${String(format)}`);
  }
  ensureEntityAudit(result.base, {
    source: options.source ?? 'import',
    confidence: options.confidence ?? 0.9,
    version: 1,
    evidence: `import:${format}`,
  });
  return result;
}

export function formatFromPath(path: string): ImportFormat {
  const extension = extname(path).toLowerCase();
  if (extension === '.csv' || extension === '.txt') return 'csv';
  if (extension === '.json' || extension === '.ldtk') return extension === '.ldtk' ? 'ldtk' : 'json';
  if (extension === '.tmx' || extension === '.xml') return 'tmx';
  throw new Error(`cannot infer format from extension ${extension || '(none)'}`);
}

export async function importFile(
  path: string,
  options: ImportFileOptions,
  format?: ImportFormat,
  safeFs?: SafeFs,
): Promise<ImportResult> {
  assertSafeFsOrFallback(safeFs, 'importFile', options);
  const fs = safeFs ?? createDefaultSafeFs(process.cwd());
  const data = await fs.readFile({
    path,
    mode: 'read',
    purpose: 'input',
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
  return importText(data.toString('utf8'), format ?? formatFromPath(path), options);
}

export { importCsv, importJson, importTmx, importLdtk };
export type { ImportOptions, ImportResult };
