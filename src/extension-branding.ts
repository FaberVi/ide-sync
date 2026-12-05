/** Marketplace / view title. */
export const EXTENSION_DISPLAY_NAME = "IDE Sync";

/** Short label for commands, status bar, and output channel. */
export const EXTENSION_LABEL = "IDE Sync";

export const PROJECT_REPO_URL = "https://github.com/FaberVi/ide-sync";

export function commandTitle(action: string): string {
  return `${EXTENSION_LABEL}: ${action}`;
}

export const SETTINGS_GIST_DESCRIPTION = "IDE Sync - Settings Backup";

export const EXPORT_GIST_DESCRIPTION = "IDE Sync - Export";
export const CHAT_EXPORT_GIST_DESCRIPTION = "IDE Sync - Chat Export";
export const TRANSCRIPTS_EXPORT_GIST_DESCRIPTION = "IDE Sync - Agent Transcripts Export";
export const REPO_SETTINGS_BACKUP_DESCRIPTION = "IDE Sync settings backup";
