import MiniSearch, { SearchResult as MiniSearchResult } from 'minisearch';
import chokidar, { FSWatcher } from 'chokidar';
import path from 'node:path';
import {
  FileManager,
  NoteMetadata,
  ReadScopePolicy,
  isNoteAllowedByScope,
} from './fileManager.js';

export interface SearchDocument {
  id: string;
  title: string;
  tags: string[];
  content: string;
  folder: string;
  mtime: number;
}

export interface SearchOptions {
  folder?: string;
  tags?: string[];
  limit?: number;
  scope?: ReadScopePolicy;
}

export interface SearchResultItem {
  path: string;
  title: string;
  score: number;
  tags: string[];
  snippet: string;
  match: Record<string, string[]>;
}

export class SearchIndex {
  private miniSearch: MiniSearch<SearchDocument>;
  private fileManager: FileManager;
  private watcher?: FSWatcher;
  private isReady = false;

  constructor(fileManager: FileManager) {
    this.fileManager = fileManager;
    this.miniSearch = new MiniSearch<SearchDocument>({
      fields: ['title', 'tags', 'content'],
      storeFields: ['title', 'tags', 'folder', 'mtime'],
      searchOptions: {
        boost: { title: 3, tags: 2, content: 1 },
        fuzzy: 0.2,
        prefix: true,
      },
      extractField: (document, fieldName) => {
        if (fieldName === 'tags') {
          return document.tags.join(' ');
        }
        return String((document as unknown as Record<string, unknown>)[fieldName] ?? '');
      },
    });
  }

  /**
   * Index all notes in the vault and start optional file watching.
   */
  public async initialize(watchFiles = true): Promise<void> {
    const notes = await this.fileManager.listNotes({ recursive: true });
    const docs = notes.map((note) => this.noteToDoc(note));

    this.miniSearch.removeAll();
    this.miniSearch.addAll(docs);
    this.isReady = true;

    if (watchFiles) {
      this.startWatcher();
    }
  }

  private noteToDoc(note: NoteMetadata): SearchDocument {
    return {
      id: note.path,
      title: note.title,
      tags: note.tags,
      content: note.content,
      folder: path.dirname(note.path),
      mtime: note.mtime.getTime(),
    };
  }

  private startWatcher(): void {
    const vaultPath = this.fileManager.getVaultPath();
    this.watcher = chokidar.watch(vaultPath, {
      ignored: (filePath: string) => {
        const rel = path.relative(vaultPath, filePath);
        if (!rel) return false;
        const segments = rel.split(path.sep);
        return segments.some((seg) => seg.startsWith('.') || seg === 'node_modules');
      },
      ignoreInitial: true,
      persistent: true,
    });

    this.watcher.on('add', async (filePath: string) => {
      if (!filePath.endsWith('.md')) return;
      try {
        const note = await this.fileManager.readNote(filePath);
        this.addOrUpdateNote(note);
      } catch {
        // file could be in middle of writing
      }
    });

    this.watcher.on('change', async (filePath: string) => {
      if (!filePath.endsWith('.md')) return;
      try {
        const note = await this.fileManager.readNote(filePath);
        this.addOrUpdateNote(note);
      } catch {
        // ignore transient errors
      }
    });

    this.watcher.on('unlink', (filePath: string) => {
      if (!filePath.endsWith('.md')) return;
      const relPath = this.fileManager.getRelativePath(filePath);
      if (this.miniSearch.has(relPath)) {
        this.miniSearch.discard(relPath);
      }
    });
  }

  public addOrUpdateNote(note: NoteMetadata): void {
    const doc = this.noteToDoc(note);
    if (this.miniSearch.has(doc.id)) {
      this.miniSearch.replace(doc);
    } else {
      this.miniSearch.add(doc);
    }
  }

  public removeNote(relPath: string): void {
    if (this.miniSearch.has(relPath)) {
      this.miniSearch.discard(relPath);
    }
  }

  /**
   * Search notes with BM25 ranking and context snippet generation
   */
  public async search(query: string, options: SearchOptions = {}): Promise<SearchResultItem[]> {
    if (!this.isReady) {
      await this.initialize(false);
    }

    const filter = (result: MiniSearchResult): boolean => {
      if (options.scope) {
        if (
          !isNoteAllowedByScope(
            { path: String(result.id), tags: (result.tags as string[]) || [] },
            options.scope
          )
        ) {
          return false;
        }
      }

      if (options.folder) {
        const normFolder = options.folder.replace(/^\/|\/$/g, '');
        const docFolder = String(result.folder || '');
        if (!docFolder.startsWith(normFolder)) {
          return false;
        }
      }

      if (options.tags && options.tags.length > 0) {
        const docTags = (result.tags as string[]) || [];
        const hasTag = options.tags.some((t) => docTags.includes(t.replace(/^#/, '')));
        if (!hasTag) return false;
      }

      return true;
    };

    const results = this.miniSearch.search(query, {
      filter,
    });

    const limit = options.limit || 10;
    const topResults = results.slice(0, limit);
    const items: SearchResultItem[] = [];

    for (const res of topResults) {
      let snippet = '';
      try {
        const note = await this.fileManager.readNote(String(res.id));
        snippet = this.createSnippet(note.content, query);
      } catch {
        snippet = '';
      }

      items.push({
        path: String(res.id),
        title: String(res.title || ''),
        score: res.score,
        tags: (res.tags as string[]) || [],
        snippet,
        match: res.match,
      });
    }

    return items;
  }

  /**
   * Generate a snippet centered on query match terms
   */
  public createSnippet(content: string, query: string, maxLength = 240): string {
    if (!content) return '';
    const cleanContent = content.replace(/[#*`_\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 1);

    if (words.length === 0) {
      return cleanContent.slice(0, maxLength) + (cleanContent.length > maxLength ? '...' : '');
    }

    let matchIndex = -1;
    for (const word of words) {
      const idx = cleanContent.toLowerCase().indexOf(word);
      if (idx !== -1) {
        matchIndex = idx;
        break;
      }
    }

    if (matchIndex === -1) {
      return cleanContent.slice(0, maxLength) + (cleanContent.length > maxLength ? '...' : '');
    }

    const start = Math.max(0, matchIndex - Math.floor(maxLength / 3));
    const end = Math.min(cleanContent.length, start + maxLength);
    let snippet = cleanContent.slice(start, end);
    if (start > 0) snippet = '...' + snippet;
    if (end < cleanContent.length) snippet += '...';
    return snippet;
  }

  public async close(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
    }
  }
}
