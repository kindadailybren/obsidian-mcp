import { describe, it, expect, afterEach } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig READ_ONLY_TOKENS parsing', () => {
  const originalEnv = {
    READ_ONLY_TOKEN: process.env.READ_ONLY_TOKEN,
    READ_ONLY_FOLDERS: process.env.READ_ONLY_FOLDERS,
    READ_ONLY_TAGS: process.env.READ_ONLY_TAGS,
    READ_ONLY_TOKENS: process.env.READ_ONLY_TOKENS,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('parses standard JSON READ_ONLY_TOKENS alongside READ_ONLY_TOKEN', () => {
    process.env.READ_ONLY_TOKEN = 'bren-read';
    process.env.READ_ONLY_FOLDERS = 'CMSC 128, CMSC 173';
    delete process.env.READ_ONLY_TAGS;
    process.env.READ_ONLY_TOKENS = JSON.stringify([
      { token: 'saa-study', folders: ['DevOps'] },
    ]);

    const config = loadConfig();
    expect(config.readOnlyTokens).toEqual([
      { token: 'bren-read', scope: { allowedFolders: ['CMSC 128', 'CMSC 173'] } },
      { token: 'saa-study', scope: { allowedFolders: ['DevOps'] } },
    ]);
  });

  it('parses unquoted CasaOS-stripped READ_ONLY_TOKENS values', () => {
    delete process.env.READ_ONLY_TOKEN;
    delete process.env.READ_ONLY_FOLDERS;
    delete process.env.READ_ONLY_TAGS;
    process.env.READ_ONLY_TOKENS = '[{token:saa-study,folders:[DevOps]}]';

    const config = loadConfig();
    expect(config.readOnlyTokens).toEqual([
      { token: 'saa-study', scope: { allowedFolders: ['DevOps'] } },
    ]);
  });

  it('parses unquoted READ_ONLY_TOKENS with multiple entries, spaces in folders, and tags', () => {
    delete process.env.READ_ONLY_TOKEN;
    delete process.env.READ_ONLY_FOLDERS;
    delete process.env.READ_ONLY_TAGS;
    process.env.READ_ONLY_TOKENS =
      '[{token:saa-study,folders:[DevOps,AWS Notes],tags:[saa,cloud]},{token:map-study,scope:{allowedFolders:[CMSC 128]}}]';

    const config = loadConfig();
    expect(config.readOnlyTokens).toEqual([
      {
        token: 'saa-study',
        scope: { allowedFolders: ['DevOps', 'AWS Notes'], allowedTags: ['saa', 'cloud'] },
      },
      {
        token: 'map-study',
        scope: { allowedFolders: ['CMSC 128'] },
      },
    ]);
  });

  it('parses unquoted object-map READ_ONLY_TOKENS syntax', () => {
    delete process.env.READ_ONLY_TOKEN;
    delete process.env.READ_ONLY_FOLDERS;
    delete process.env.READ_ONLY_TAGS;
    process.env.READ_ONLY_TOKENS = '{saa-study:{folders:[DevOps]}}';

    const config = loadConfig();
    expect(config.readOnlyTokens).toEqual([
      { token: 'saa-study', scope: { allowedFolders: ['DevOps'] } },
    ]);
  });

  it('returns empty list on malformed READ_ONLY_TOKENS without throwing', () => {
    delete process.env.READ_ONLY_TOKEN;
    delete process.env.READ_ONLY_FOLDERS;
    delete process.env.READ_ONLY_TAGS;
    process.env.READ_ONLY_TOKENS = '[{token:saa-study,folders:[DevOps}';

    const config = loadConfig();
    expect(config.readOnlyTokens).toEqual([]);
  });
});
