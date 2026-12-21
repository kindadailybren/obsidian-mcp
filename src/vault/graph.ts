import path from 'node:path';
import { FileManager, NoteMetadata, ReadScopePolicy, isNoteAllowedByScope } from './fileManager.js';

export interface LinkReference {
  sourcePath: string; // The note containing the link
  targetPath: string; // The note pointed to
  rawLink: string;
  context?: string; // Sentence or line containing the link
}

export interface BacklinksResult {
  note: string;
  forwardLinks: Array<{ target: string; raw: string }>;
  backlinks: Array<{ source: string; raw: string; context: string }>;
}

export class VaultGraph {
  private fileManager: FileManager;

  constructor(fileManager: FileManager) {
    this.fileManager = fileManager;
  }

  /**
   * Extract all outgoing links from markdown content.
   * Supports [[note]], [[note|alias]], [[note#heading]], and [text](relative-link.md).
   */
  public extractLinks(content: string, sourcePath: string): LinkReference[] {
    const links: LinkReference[] = [];
    const lines = content.split('\n');

    // Regex for Obsidian wiki-links: [[Target]] or [[Target|Alias]] or [[Target#Heading]]
    const wikiRegex = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g;
    // Regex for standard markdown links to local .md files: [Text](Target.md)
    const mdRegex = /\[([^\]]+)\]\(([^)]+\.md(?:#[^)]*)?)\)/g;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Match Wiki-links
      let match: RegExpExecArray | null;
      while ((match = wikiRegex.exec(line)) !== null) {
        const rawTarget = match[1].trim();
        const rawLink = match[0];
        links.push({
          sourcePath,
          targetPath: rawTarget,
          rawLink,
          context: line.trim(),
        });
      }

      // Match Markdown links
      while ((match = mdRegex.exec(line)) !== null) {
        const targetUrl = decodeURIComponent(match[2].split('#')[0].trim());
        if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
          links.push({
            sourcePath,
            targetPath: targetUrl,
            rawLink: match[0],
            context: line.trim(),
          });
        }
      }
    }

    return links;
  }

  /**
   * Resolve forward links and backlinks for a given note.
   */
  public async getBacklinks(
    noteIdentifier: string,
    scope?: ReadScopePolicy
  ): Promise<BacklinksResult> {
    const targetNote = await this.fileManager.readNote(noteIdentifier);
    if (scope && !isNoteAllowedByScope(targetNote, scope)) {
      throw new Error(`Access denied: note '${noteIdentifier}' is outside your allowed scope.`);
    }
    const targetBaseName = path.basename(targetNote.path, path.extname(targetNote.path)).toLowerCase();
    const targetNormPath = targetNote.path.toLowerCase();

    // 1. Get forward links from this note
    const outgoing = this.extractLinks(targetNote.rawContent, targetNote.path);
    const forwardLinks = outgoing.map((l) => ({
      target: l.targetPath,
      raw: l.rawLink,
    }));

    // 2. Scan all notes in the vault to find backlinks to this note
    const allNotes = await this.fileManager.listNotes({ recursive: true });
    const backlinks: Array<{ source: string; raw: string; context: string }> = [];

    for (const note of allNotes) {
      if (note.path.toLowerCase() === targetNormPath) {
        continue; // don't self-reference
      }
      if (scope && !isNoteAllowedByScope(note, scope)) {
        continue; // skip backlinks from restricted notes
      }

      const noteLinks = this.extractLinks(note.rawContent, note.path);
      for (const link of noteLinks) {
        const linkTargetLower = link.targetPath.toLowerCase();
        const linkTargetBase = path.basename(link.targetPath, path.extname(link.targetPath)).toLowerCase();

        // Match either full path or basename (since Obsidian allows [[Note Name]] without folder path)
        if (
          linkTargetLower === targetNormPath ||
          linkTargetBase === targetBaseName ||
          linkTargetLower === `${targetBaseName}.md`
        ) {
          backlinks.push({
            source: note.path,
            raw: link.rawLink,
            context: link.context || '',
          });
        }
      }
    }

    return {
      note: targetNote.path,
      forwardLinks,
      backlinks,
    };
  }
}
