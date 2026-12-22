import dotenv from 'dotenv';
import path from 'node:path';
import type { ReadScopePolicy } from './vault/fileManager.js';

// Load environment variables from .env file
dotenv.config();

export interface ReadOnlyTokenEntry {
  token: string;
  scope?: ReadScopePolicy;
}

export interface Config {
  vaultPath: string;
  port: number;
  host: string;
  metricsEnabled?: boolean;
  metricsPort?: number;
  metricsHost?: string;
  authToken?: string;
  readOnlyToken?: string;
  readOnlyFolders?: string[];
  readOnlyTags?: string[];
  readOnlyTokens?: ReadOnlyTokenEntry[];
  dailyNotesFolder: string;
  dailyNotesFormat: string;
  trashFolder: string;
  transportMode: 'stdio' | 'http';
}

function resolveVaultPath(inputPath?: string): string {
  if (!inputPath) {
    const defaultPath = path.resolve(process.cwd(), 'vault');
    return defaultPath;
  }
  return path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(process.cwd(), inputPath);
}

function parseListEnv(val?: string): string[] | undefined {
  if (!val) return undefined;
  const list = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function normalizeStringList(val: unknown): string[] | undefined {
  if (!val) return undefined;
  if (Array.isArray(val)) {
    const list = val.map((s) => String(s).trim()).filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  if (typeof val === 'string') {
    return parseListEnv(val);
  }
  return undefined;
}

function buildReadScope(folders: unknown, tags: unknown): ReadScopePolicy | undefined {
  const allowedFolders = normalizeStringList(folders);
  const allowedTags = normalizeStringList(tags);
  if (!allowedFolders && !allowedTags) return undefined;
  const scope: ReadScopePolicy = {};
  if (allowedFolders) scope.allowedFolders = allowedFolders;
  if (allowedTags) scope.allowedTags = allowedTags;
  return scope;
}

/**
 * Fallback parser for READ_ONLY_TOKENS when container managers (e.g. CasaOS)
 * strip double quotes from JSON environment variables, turning:
 *   [{"token":"saa-study","folders":["DevOps"]}]
 * into:
 *   [{token:saa-study,folders:[DevOps]}]
 */
function parseRelaxedJson(input: string): unknown {
  let i = 0;
  const len = input.length;

  const skipWs = () => {
    while (i < len && /\s/.test(input[i])) i++;
  };

  const parseQuotedString = (quote: '"' | "'"): string => {
    i++; // consume opening quote
    let out = '';
    while (i < len) {
      const ch = input[i++];
      if (ch === '\\') {
        if (i >= len) throw new SyntaxError('Unterminated escape sequence');
        const esc = input[i++];
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
      } else if (ch === quote) {
        return out;
      } else {
        out += ch;
      }
    }
    throw new SyntaxError('Unterminated quoted string');
  };

  const parseBareString = (stopChars: string): string => {
    const start = i;
    while (i < len && !stopChars.includes(input[i])) {
      i++;
    }
    return input.slice(start, i).trim();
  };

  const parseArray = (): unknown[] => {
    i++; // consume '['
    const arr: unknown[] = [];
    skipWs();
    if (i < len && input[i] === ']') {
      i++;
      return arr;
    }
    while (i < len) {
      skipWs();
      if (i < len && input[i] === ']') {
        i++;
        return arr;
      }
      arr.push(parseValue(',]'));
      skipWs();
      if (i < len && input[i] === ',') {
        i++;
        continue;
      }
      if (i < len && input[i] === ']') {
        i++;
        return arr;
      }
      throw new SyntaxError(`Expected ',' or ']' at position ${i}`);
    }
    throw new SyntaxError('Unterminated array');
  };

  const parseObject = (): Record<string, unknown> => {
    i++; // consume '{'
    const obj: Record<string, unknown> = {};
    skipWs();
    if (i < len && input[i] === '}') {
      i++;
      return obj;
    }
    while (i < len) {
      skipWs();
      if (i < len && input[i] === '}') {
        i++;
        return obj;
      }
      let key: string;
      if (input[i] === '"' || input[i] === "'") {
        key = parseQuotedString(input[i] as '"' | "'");
      } else {
        key = parseBareString(':},');
      }
      if (!key) {
        throw new SyntaxError(`Expected object key at position ${i}`);
      }
      skipWs();
      if (i >= len || input[i] !== ':') {
        throw new SyntaxError(`Expected ':' after key '${key}' at position ${i}`);
      }
      i++; // consume ':'
      skipWs();
      obj[key] = parseValue(',}');
      skipWs();
      if (i < len && input[i] === ',') {
        i++;
        continue;
      }
      if (i < len && input[i] === '}') {
        i++;
        return obj;
      }
      throw new SyntaxError(`Expected ',' or '}' at position ${i}`);
    }
    throw new SyntaxError('Unterminated object');
  };

  const parseValue = (stopChars: string): unknown => {
    skipWs();
    if (i >= len) throw new SyntaxError('Unexpected end of input');
    const ch = input[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"' || ch === "'") return parseQuotedString(ch);
    const raw = parseBareString(stopChars);
    if (!raw) throw new SyntaxError(`Expected value at position ${i}`);
    return raw;
  };

  const result = parseValue('');
  skipWs();
  if (i !== len) {
    throw new SyntaxError(`Unexpected trailing character '${input[i]}' at position ${i}`);
  }
  return result;
}

function parseReadOnlyTokensEnv(val: unknown): ReadOnlyTokenEntry[] {
  if (!val) return [];
  let parsed: unknown = val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch (err: any) {
      try {
        const relaxed = parseRelaxedJson(trimmed);
        if (!relaxed || typeof relaxed !== 'object') {
          throw err;
        }
        parsed = relaxed;
      } catch {
        console.error('[config] Failed to parse READ_ONLY_TOKENS JSON:', err?.message || err);
        return [];
      }
    }
  }

  const entries: ReadOnlyTokenEntry[] = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const token = typeof rec.token === 'string' ? rec.token.trim() : '';
      if (!token) continue;
      const scope =
        rec.scope && typeof rec.scope === 'object'
          ? buildReadScope(
              (rec.scope as Record<string, unknown>).allowedFolders ??
                (rec.scope as Record<string, unknown>).folders,
              (rec.scope as Record<string, unknown>).allowedTags ??
                (rec.scope as Record<string, unknown>).tags
            )
          : buildReadScope(rec.folders ?? rec.allowedFolders, rec.tags ?? rec.allowedTags);
      entries.push({ token, scope });
    }
  } else if (parsed && typeof parsed === 'object') {
    for (const [key, valObj] of Object.entries(parsed as Record<string, unknown>)) {
      const token = String(key).trim();
      if (!token) continue;
      const cfg = valObj && typeof valObj === 'object' ? (valObj as Record<string, unknown>) : {};
      entries.push({
        token,
        scope: buildReadScope(cfg.folders ?? cfg.allowedFolders, cfg.tags ?? cfg.allowedTags),
      });
    }
  }
  return entries;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const vaultPath = resolveVaultPath(
    overrides.vaultPath || process.env.OBSIDIAN_VAULT_PATH
  );

  const port = overrides.port || Number(process.env.PORT) || 3000;
  const host = overrides.host || process.env.HOST || '0.0.0.0';
  const metricsEnabled =
    overrides.metricsEnabled ??
    (process.env.METRICS_ENABLED ? process.env.METRICS_ENABLED !== 'false' : true);
  const metricsPort =
    overrides.metricsPort ?? (Number(process.env.METRICS_PORT) || 9464);
  const metricsHost = overrides.metricsHost || process.env.METRICS_HOST || '0.0.0.0';
  const authToken = overrides.authToken || process.env.AUTH_TOKEN || undefined;
  const readOnlyToken =
    overrides.readOnlyToken || process.env.READ_ONLY_TOKEN || undefined;
  const readOnlyFolders =
    overrides.readOnlyFolders || parseListEnv(process.env.READ_ONLY_FOLDERS);
  const readOnlyTags =
    overrides.readOnlyTags || parseListEnv(process.env.READ_ONLY_TAGS);

  const readOnlyTokenMap = new Map<string, ReadOnlyTokenEntry>();
  if (readOnlyToken) {
    readOnlyTokenMap.set(readOnlyToken, {
      token: readOnlyToken,
      scope: buildReadScope(readOnlyFolders, readOnlyTags),
    });
  }
  const extraReadOnlyTokens = parseReadOnlyTokensEnv(
    overrides.readOnlyTokens ?? process.env.READ_ONLY_TOKENS
  );
  for (const entry of extraReadOnlyTokens) {
    readOnlyTokenMap.set(entry.token, entry);
  }
  const readOnlyTokens = Array.from(readOnlyTokenMap.values());
  const dailyNotesFolder =
    overrides.dailyNotesFolder ||
    process.env.DAILY_NOTES_FOLDER ||
    'Daily Notes';
  const dailyNotesFormat =
    overrides.dailyNotesFormat ||
    process.env.DAILY_NOTES_FORMAT ||
    'YYYY-MM-DD';
  const trashFolder =
    overrides.trashFolder || process.env.TRASH_FOLDER || '.trash';

  let transportMode: 'stdio' | 'http' = 'http';
  if (
    overrides.transportMode === 'stdio' ||
    process.env.TRANSPORT_MODE === 'stdio' ||
    process.argv.includes('--stdio')
  ) {
    transportMode = 'stdio';
  } else if (
    overrides.transportMode === 'http' ||
    process.env.TRANSPORT_MODE === 'http' ||
    process.argv.includes('--http')
  ) {
    transportMode = 'http';
  }

  return {
    vaultPath,
    port,
    host,
    metricsEnabled,
    metricsPort,
    metricsHost,
    authToken,
    readOnlyToken,
    readOnlyFolders,
    readOnlyTags,
    readOnlyTokens,
    dailyNotesFolder,
    dailyNotesFormat,
    trashFolder,
    transportMode,
  };
}
