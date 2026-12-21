import path from 'node:path';
import { FileManager, NoteMetadata, ReadScopePolicy } from './fileManager.js';

export interface DailyNoteOptions {
  date?: string; // Optional YYYY-MM-DD string
  createIfMissing?: boolean;
  scope?: ReadScopePolicy;
}

export class DailyNotesManager {
  private fileManager: FileManager;
  private folder: string;
  private format: string;

  constructor(fileManager: FileManager, folder = 'Daily Notes', format = 'YYYY-MM-DD') {
    this.fileManager = fileManager;
    this.folder = folder;
    this.format = format;
  }

  /**
   * Format a Date into YYYY-MM-DD (or configured format).
   */
  public formatDate(d = new Date()): string {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  /**
   * Get the relative path for a daily note.
   */
  public getDailyNotePath(dateStr?: string): string {
    const cleanDate = dateStr ? dateStr.trim() : this.formatDate();
    const fileName = cleanDate.endsWith('.md') ? cleanDate : `${cleanDate}.md`;
    return path.join(this.folder, fileName);
  }

  /**
   * Retrieve or create a daily note.
   */
  public async getDailyNote(options: DailyNoteOptions = {}): Promise<NoteMetadata> {
    const notePath = this.getDailyNotePath(options.date);

    try {
      return await this.fileManager.readNote(notePath, options.scope);
    } catch (err: any) {
      if (err.message && err.message.startsWith('Access denied')) {
        throw err;
      }
      if (options.createIfMissing !== false) {
        const titleDate = options.date || this.formatDate();
        const initialContent = `# Daily Note: ${titleDate}\n\n## Tasks\n- [ ] \n\n## Notes\n\n## Log\n`;
        await this.fileManager.createNote(
          notePath,
          initialContent,
          { date: titleDate, tags: ['daily-notes'] },
          ['daily-notes']
        );
        return await this.fileManager.readNote(notePath, options.scope);
      }
      throw err;
    }
  }

  /**
   * Append content to today's (or specified) daily note.
   */
  public async appendToDailyNote(
    content: string,
    section: string = 'Log',
    dateStr?: string
  ): Promise<{ path: string; backupPath?: string }> {
    const notePath = this.getDailyNotePath(dateStr);
    // Ensure daily note exists
    await this.getDailyNote({ date: dateStr, createIfMissing: true });

    return await this.fileManager.appendToNote(notePath, content, section);
  }
}
