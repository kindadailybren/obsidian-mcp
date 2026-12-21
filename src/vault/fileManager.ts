import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

export interface NoteMetadata {
  path: string; // Relative path to vault root
  fullPath: string;
  title: string;
  tags: string[];
  frontmatter: Record<string, any>;
  content: string; // Markdown body without frontmatter
  rawContent: string; // Full raw content
  mtime: Date;
  size: number;
}

export interface ListNotesOptions {
  folder?: string;
  tag?: string;
  recursive?: boolean;
  limit?: number;
  scope?: ReadScopePolicy;
}

export interface ReadScopePolicy {
  allowedFolders?: string[];
  allowedTags?: string[];
}

export class FileManager {
  private vaultPath: string;
  private trashFolder: string;

  constructor(vaultPath: string, trashFolder: string = '.trash') {
    this.vaultPath = path.resolve(vaultPath);
    this.trashFolder = trashFolder;
  }

  public getVaultPath(): string {
    return this.vaultPath;
  }

  /**
   * Resolve and sanitize a relative path inside the vault.
   * Throws if the path attempts to escape the vault directory.
   */
  public resolvePath(relativePath: string): string {
    // If the path does not end with .md and has no other extension, append .md
    let target = relativePath.trim();
    if (!path.extname(target)) {
      target += '.md';
    }

    const resolved = path.resolve(this.vaultPath, target);
    const rel = path.relative(this.vaultPath, resolved);
    // Security check: ensure resolved path is strictly inside vaultPath
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Access denied: path '${relativePath}' traverses outside of the vault.`);
    }

    // Disallow reading or writing inside hidden/system folders like .obsidian or .trash directly
    const segments = rel.split(path.sep);
    if (segments.some((seg) => seg.startsWith('.') && seg !== '.')) {
      throw new Error(`Access denied: cannot directly access hidden/system path '${relativePath}'.`);
    }

    return resolved;
  }

  /**
   * Get relative path from vault root
   */
  public getRelativePath(absolutePath: string): string {
    return path.relative(this.vaultPath, absolutePath);
  }

  /**
   * Ensure directory exists
   */
  private async ensureDir(filePath: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
  }

  /**
   * Create a backup copy in the .trash directory before modifying or deleting.
   */
  public async createBackup(absolutePath: string): Promise<string | null> {
    if (!existsSync(absolutePath)) {
      return null;
    }

    const relPath = this.getRelativePath(absolutePath);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = path.extname(relPath);
    const baseName = path.basename(relPath, ext);
    const backupRelPath = path.join(
      this.trashFolder,
      path.dirname(relPath),
      `${baseName}_${timestamp}${ext}`
    );
    const backupFullPath = path.resolve(this.vaultPath, backupRelPath);

    await this.ensureDir(backupFullPath);
    await fs.copyFile(absolutePath, backupFullPath);
    return backupRelPath;
  }

  /**
   * Read and parse a note by path or title.
   */
  public async readNote(noteIdentifier: string, scope?: ReadScopePolicy): Promise<NoteMetadata> {
    let filePath: string;
    
    // Check if directly resolvable as path
    try {
      filePath = this.resolvePath(noteIdentifier);
    } catch (e) {
      throw e;
    }

    if (!existsSync(filePath)) {
      // Try searching for file by name anywhere in vault if direct path doesn't exist
      const found = await this.findFileByName(noteIdentifier);
      if (!found) {
        throw new Error(`Note not found: '${noteIdentifier}'`);
      }
      filePath = found;
    }

    const rawContent = await fs.readFile(filePath, 'utf-8');
    const parsed = matter(rawContent);
    const stats = await fs.stat(filePath);
    const relPath = this.getRelativePath(filePath);

    // Extract tags from frontmatter and content
    const tags = new Set<string>();
    if (parsed.data.tags) {
      if (Array.isArray(parsed.data.tags)) {
        parsed.data.tags.forEach((t: any) => tags.add(String(t).replace(/^#/, '')));
      } else if (typeof parsed.data.tags === 'string') {
        parsed.data.tags.split(',').forEach((t: string) => tags.add(t.trim().replace(/^#/, '')));
      }
    }
    if (parsed.data.tag) {
      tags.add(String(parsed.data.tag).replace(/^#/, ''));
    }

    // Also extract inline tags #tag from content
    const inlineTagRegex = /(?:^|\s)#([a-zA-Z0-9_\-\/]+)/g;
    let match;
    while ((match = inlineTagRegex.exec(parsed.content)) !== null) {
      tags.add(match[1]);
    }

    const title =
      parsed.data.title ||
      path.basename(filePath, path.extname(filePath));

    const noteMeta: NoteMetadata = {
      path: relPath,
      fullPath: filePath,
      title,
      tags: Array.from(tags),
      frontmatter: parsed.data,
      content: parsed.content,
      rawContent,
      mtime: stats.mtime,
      size: stats.size,
    };

    if (scope && !isNoteAllowedByScope(noteMeta, scope)) {
      throw new Error(`Access denied: note '${noteIdentifier}' is outside your allowed scope.`);
    }

    return noteMeta;
  }

  /**
   * Create a new note.
   */
  public async createNote(
    relativePath: string,
    content: string,
    frontmatter?: Record<string, any>,
    tags?: string[],
    overwrite = false
  ): Promise<{ path: string; backupPath?: string }> {
    const fullPath = this.resolvePath(relativePath);
    let backupPath: string | undefined;

    if (existsSync(fullPath)) {
      if (!overwrite) {
        throw new Error(`Note already exists at '${relativePath}'. Set overwrite: true to replace.`);
      }
      const bPath = await this.createBackup(fullPath);
      if (bPath) backupPath = bPath;
    }

    await this.ensureDir(fullPath);

    const data: Record<string, any> = { ...frontmatter };
    if (tags && tags.length > 0) {
      const cleanTags = tags.map((t) => t.replace(/^#/, ''));
      data.tags = Array.from(new Set([...(data.tags || []), ...cleanTags]));
    }

    const fileContent = Object.keys(data).length > 0
      ? matter.stringify(content, data)
      : content;

    await fs.writeFile(fullPath, fileContent, 'utf-8');
    return { path: this.getRelativePath(fullPath), backupPath };
  }

  /**
   * Append content to a note, optionally under a specific heading.
   */
  public async appendToNote(
    relativePath: string,
    contentToAppend: string,
    heading?: string
  ): Promise<{ path: string; backupPath?: string }> {
    const fullPath = this.resolvePath(relativePath);
    if (!existsSync(fullPath)) {
      // If note doesn't exist, create it
      return this.createNote(relativePath, contentToAppend);
    }

    const backupPath = await this.createBackup(fullPath);
    const existingRaw = await fs.readFile(fullPath, 'utf-8');
    let updatedContent = existingRaw;

    if (heading) {
      // Find the heading
      const headingRegex = new RegExp(`(^|\\n)(#{1,6}\\s+${escapeRegex(heading.replace(/^#+\s*/, ''))}\\s*$)`, 'im');
      const match = headingRegex.exec(existingRaw);

      if (match) {
        const insertIndex = match.index + match[0].length;
        // Insert after heading
        updatedContent =
          existingRaw.slice(0, insertIndex) +
          '\n' + contentToAppend.trim() + '\n' +
          existingRaw.slice(insertIndex);
      } else {
        // Heading not found, append heading and content to the end
        const normHeading = heading.startsWith('#') ? heading : `## ${heading}`;
        updatedContent =
          existingRaw.trimEnd() +
          `\n\n${normHeading}\n` +
          contentToAppend.trim() + '\n';
      }
    } else {
      updatedContent = existingRaw.trimEnd() + '\n\n' + contentToAppend.trim() + '\n';
    }

    await fs.writeFile(fullPath, updatedContent, 'utf-8');
    return { path: this.getRelativePath(fullPath), backupPath: backupPath || undefined };
  }

  /**
   * Patch / replace content in a note with safe backup.
   */
  public async patchNote(
    relativePath: string,
    target: string,
    replacement: string
  ): Promise<{ path: string; backupPath: string }> {
    const fullPath = this.resolvePath(relativePath);
    if (!existsSync(fullPath)) {
      throw new Error(`Note not found at '${relativePath}'`);
    }

    const existingContent = await fs.readFile(fullPath, 'utf-8');
    if (!existingContent.includes(target)) {
      throw new Error(`Target text to replace was not found in '${relativePath}'.`);
    }

    const backupPath = await this.createBackup(fullPath);
    const updatedContent = existingContent.replace(target, replacement);
    await fs.writeFile(fullPath, updatedContent, 'utf-8');

    return { path: this.getRelativePath(fullPath), backupPath: backupPath! };
  }

  /**
   * List notes matching filters
   */
  public async listNotes(options: ListNotesOptions = {}): Promise<NoteMetadata[]> {
    const notes: NoteMetadata[] = [];
    let baseDir = this.vaultPath;
    if (options.folder) {
      baseDir = path.resolve(this.vaultPath, options.folder);
      const rel = path.relative(this.vaultPath, baseDir);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Access denied: folder '${options.folder}' traverses outside of the vault.`);
      }
      const segments = rel.split(path.sep);
      if (segments.some((seg) => seg.startsWith('.') && seg !== '.')) {
        return [];
      }
    }

    if (!existsSync(baseDir)) {
      return [];
    }

    const scanDirectory = async (currentDir: string) => {
      const entries = await fs.readdir(currentDir, { withFileTypes: true });

      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') {
          continue; // skip hidden dirs like .obsidian, .trash, etc.
        }

        const fullEntryPath = path.join(currentDir, entry.name);

        if (entry.isDirectory()) {
          if (options.recursive !== false) {
            await scanDirectory(fullEntryPath);
          }
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          try {
            const note = await this.readNote(fullEntryPath);
            if (options.scope && !isNoteAllowedByScope(note, options.scope)) {
              continue;
            }
            if (options.tag) {
              const cleanTag = options.tag.replace(/^#/, '');
              if (!note.tags.includes(cleanTag)) {
                continue;
              }
            }
            notes.push(note);
            if (options.limit && notes.length >= options.limit) {
              return;
            }
          } catch {
            // skip unparseable files
          }
        }
      }
    };

    await scanDirectory(baseDir);
    return notes;
  }

  /**
   * Find a file anywhere in the vault by its basename (e.g. "My Note" or "My Note.md")
   */
  public async findFileByName(filename: string): Promise<string | null> {
    const cleanName = filename.endsWith('.md') ? filename : `${filename}.md`;
    let foundPath: string | null = null;

    const searchDir = async (dir: string): Promise<boolean> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const found = await searchDir(full);
          if (found) return true;
        } else if (entry.isFile() && entry.name.toLowerCase() === cleanName.toLowerCase()) {
          foundPath = full;
          return true;
        }
      }
      return false;
    };

    await searchDir(this.vaultPath);
    return foundPath;
  }
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check if a note is allowed under an optional ReadScopePolicy.
 * If allowedFolders is specified, the note must be inside one of those folders.
 * If allowedTags is specified, the note must have at least one of those tags.
 */
export function isNoteAllowedByScope(
  note: { path: string; tags: string[] },
  scope?: ReadScopePolicy
): boolean {
  if (!scope) return true;

  if (scope.allowedFolders && scope.allowedFolders.length > 0) {
    const normPath = note.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const inAllowedFolder = scope.allowedFolders.some((f) => {
      const cleanFolder = f.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleanFolder) return true;
      return (
        normPath.toLowerCase() === cleanFolder.toLowerCase() ||
        normPath.toLowerCase().startsWith(cleanFolder.toLowerCase() + '/')
      );
    });
    if (!inAllowedFolder) return false;
  }

  if (scope.allowedTags && scope.allowedTags.length > 0) {
    const noteTagsLower = (note.tags || []).map((t) => t.replace(/^#/, '').toLowerCase());
    const hasAllowedTag = scope.allowedTags.some((t) =>
      noteTagsLower.includes(t.replace(/^#/, '').toLowerCase())
    );
    if (!hasAllowedTag) return false;
  }

  return true;
}
