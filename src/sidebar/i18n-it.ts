import type { MessageKey } from "./i18n.js";

/** Italian UI strings for the IDE Sync sidebar. */
export const IT: Record<MessageKey, string> = {
  tabSync: "Sync",
  tabSettings: "Impostazioni",
  synced: "Sincronizzato",
  notSynced: "Non sincronizzato",
  syncing: "Sincronizzazione...",
  syncError: "Errore di sync",
  never: "Mai",
  push: "Push",
  pull: "Pull",
  resetToRemote: "Reset dal remoto",
  resetToRemoteHint:
    "Elimina il clone git locale, clona di nuovo origin e sostituisce i file {product} syncati con il remoto",
  syncInProgress: "Un'operazione di sync è già in corso.",
  resetRemote: "Reset branch remoto",
  resetRemoteHint:
    "Elimina il branch di questo IDE su GitHub, scarta il clone locale e ricarica da zero i file {product} di questa macchina. Irreversibile.",
  resetRemoteConfirmPrompt:
    "Digita {branch} per eliminare quel branch remoto e ricostruirlo da questa macchina",
  resetRemoteTypeMismatch: "Digita esattamente {branch} per continuare",
  resetRemoteConfirmDetail:
    "Verranno eliminati il branch {branch} su GitHub e il clone locale, poi verranno caricati {n} file locali da questa macchina come nuovo branch {product}. Il backup remoto precedente e la sua storia sono persi per sempre; le altre macchine restano senza backup {product} finché il caricamento non finisce. Gli altri branch IDE non vengono toccati.",
  resetRemoteShadowNote:
    "{n} file skill divergenti nella shadow verranno ignorati: l'agent store è canonico e vengono caricati solo i suoi file.",
  resetRemoteDefaultBranchRefused:
    "Impossibile resettare il branch {branch}: è il branch di default del repository e GitHub non ne consente l'eliminazione. Cambia prima il branch di default su GitHub, poi riprova.",
  resetRemoteIncomplete:
    "L'enumerazione dei file locali è incompleta, quindi il reset remoto è stato annullato prima di toccare GitHub. Risolvi i problemi segnalati nell'anteprima di stato (o la divergenza shadow), poi riprova.",
  resetRemoteNotConfigured:
    "Configura prima repository GitHub e token (scheda Sync), poi esegui il reset remoto.",
  resetRemoteApiFailed: "Chiamata API GitHub fallita: {error}. Non è stato modificato nulla.",
  resetRemoteDeleteFailed:
    "Impossibile eliminare il branch remoto {branch}: {error}. Non è stato modificato nulla.",
  resetRemoteRecreateFailed:
    "Il branch {branch} è stato eliminato ma non è stato possibile ricrearlo vuoto: {error}. Esegui di nuovo il reset remoto: salterà l'eliminazione e ricreerà il branch.",
  resetRemotePushFailed:
    "Il branch remoto è stato eliminato e ricreato vuoto, ma il caricamento da questa macchina è fallito. I file locali sono intatti: esegui Push per caricarli.",
  resetRemoteDone: "Branch remoto {branch} ricostruito da questa macchina ({n} file caricati).",
  resetRemoteFailed: "Reset del branch remoto fallito: {error}",
  openSyncClone: "Apri clone",
  openSyncCloneHint: "Apre il clone git locale nel file manager per ispezionarlo o sistemarlo a mano",
  syncNowHint:
    "Se origin è avanti, fa fast-forward come git e tiene i file solo-locali; altrimenti push. I conflitti si aprono in una scheda editor.",
  pushHint: "Copia impostazioni {product} e asset dell'agente nel clone locale e fa git push",
  pullHint:
    "Fa fast-forward del clone e allinea (mirror) le cartelle {product} syncate da lì (cancella i file solo-locali)",
  openCursorFolder: "Cartella {product}",
  openCursorFolderHint:
    "Apre la cartella dati agente di {product} nel file manager (skill, hook, MCP, subagent). Per settings.json usa la palette comandi ({product} User).",
  openCursorFolderPick: "Quale cartella dati di {product} aprire?",
  openCursorFolderDotCursor: "Dati agente {product} (~/.cursor) — skill, hook, MCP, subagent",
  openCursorFolderUser: "{product} User — settings.json, keybinding, snippet",
  stopSyncHint: "Annulla l'operazione e ripristina i file locali modificati in questa sync",
  tabSyncHint: "Stato sync, azioni e cronologia",
  tabSettingsHint: "Programmazione, destinazione e MCP",
  clearHint: "Svuota la cronologia sync in sidebar",
  prevHint: "Pagina precedente",
  nextHint: "Pagina successiva",
  filesTracked: "file tracciati",
  fileTracked: "file tracciato",
  notLinked: "Non collegato",
  syncNow: "Sincronizza ora",
  firstSync: "Avvia prima sincronizzazione",
  firstSyncHint:
    "Clona il repository e completa la prima sincronizzazione di questa macchina. Se il backup online contiene già file, scegli tra resettare questa macchina alla copia remota o sincronizzare solo le differenze (il reset non viene proposto se il backup online è vuoto). Le altre azioni compaiono dopo il successo.",
  firstSyncChoiceMessage:
    "Prima sincronizzazione su questa macchina, e il repository online contiene già un backup.\n\nReset dal remoto sostituisce ogni file sincronizzato su questa macchina con la copia online: i file sincronizzati presenti solo qui verranno eliminati. Sincronizza solo le differenze scarica gli aggiornamenti remoti conservando i file solo-locali, poi carica le modifiche locali.\n\nCome vuoi partire?",
  firstSyncChoiceDifferences: "Sincronizza solo le differenze",
  actions: "Azioni",
  folders: "Cartelle",
  history: "Cronologia",
  noHistory: "Nessuna cronologia di sync",
  prev: "Prec",
  next: "Succ",
  historyShowFiles: "Mostra i file di questa sync",
  historyNoFiles: "Elenco file non registrato per questa voce",
  historyFiles: "{n} file",
  historyFilesRatio: "{changed} / {total} file",
  historyFilesCount: "{n} file",
  historyFilesCountRatio: "{changed} / {total} file",
  historyFilesPlaceholder: "File coinvolti in questa sync",
  historyFileNotFound: "File non trovato su disco: {path}",
  historyClearHint: "Svuota tutta la cronologia sync in sidebar",
  historyDeleteHint: "Rimuovi questa voce dalla cronologia sync",
  historyDelete: "Elimina",
  historyDeleteConfirm: "Rimuovere questa voce dalla cronologia sync?",
  historyClearAllConfirm: "Svuotare tutta la cronologia sync?",
  historyErrorCancelled: "Annullato",
  historyErrorPullRequired: "Pull richiesto",
  auto: "auto",
  autoSync: "Sincronizzazione automatica",
  enablePeriodicAutoSync: "Abilita auto-sync periodico",
  interval: "Intervallo",
  seconds: "secondi",
  minutes: "minuti",
  minIntervalHint: "L'intervallo minimo è 30 secondi.",
  destination: "Destinazione",
  githubRepository: "Repository GitHub",
  repositoryOwnerName: "Repository (owner/nome)",
  branch: "Branch",
  pathInRepo: "Percorso nel repo",
  connectRepository: "Collega GitHub",
  connectRepoHint:
    "Collega salva un token GitHub con scope repo. Poi scegli un repository dall'elenco. Ogni IDE sincronizza il proprio branch.",
  changeGithubToken: "Cambia token",
  createRepository: "Crea repository",
  tokenSavedPickRepo: "Token GitHub salvato. Scegli un repository nelle Impostazioni.",
  hostBranchHint:
    "Il prossimo Push o Sync Now sposta questo IDE su {branch}. Fino ad allora pull e sync programmato restano sul branch salvato. La cartella già nel repository resta dov'è.",
  migrateMainConfirm:
    "IDE Sync copierà main su {host}, creerà branch vuoti per {other}, eliminerà main e clonerà di nuovo su questo computer. Non si può annullare.",
  migrateMainConfirmNoCreate:
    "IDE Sync copierà main su {host}, eliminerà main e clonerà di nuovo su questo computer. I branch degli altri IDE esistono già e non vengono toccati. Non si può annullare.",
  migrateMainProceed: "Sposta ed elimina main",
  migrateAdoptConfirm:
    "IDE Sync passerà questo computer al branch {host}, creerà branch vuoti per {other} e clonerà di nuovo su questo computer. Niente viene eliminato da GitHub.",
  migrateAdoptConfirmNoCreate:
    "IDE Sync passerà questo computer al branch {host} e clonerà di nuovo su questo computer. I branch degli altri IDE esistono già e non vengono toccati. Niente viene eliminato da GitHub.",
  migrateAdoptProceed: "Passa a {host}",
  migrateNotAligned:
    "Il clone locale non è una copia esatta di origin/main, quindi lo spostamento del branch aspetta. main non è stato modificato. La sincronizzazione continua sul branch salvato.",
  migrateCloneNotHost:
    "main non c'è più e il clone locale non coincide con {branch}. Il clone è stato lasciato dov'è.",
  storedTokenRejected:
    "Il token GitHub salvato non può accedere al repository configurato. Riconfiguralo (serve lo scope repo).",
  reconfigureToken: "Riconfigura token",
  debugWithHost: "Debug con {host}",
  debugClipboardFallback:
    "Il prompt di debug è stato copiato negli appunti. Incollalo nella chat di {host} per continuare il debug.",
  debugClipboardFailure:
    "Impossibile copiare il prompt di debug negli appunti. Copia manualmente l'errore di sincronizzazione nella chat di {host}.",
  language: "Lingua",
  languageEn: "English",
  languageIt: "Italiano",
  appearance: "Aspetto",
  mcpSync: "MCP",
  includeMcp: "Sincronizza i server MCP (mcp.json / mcp_config.json)",
  mcpSyncHint:
    "Carica URL, token e header dei server MCP sul repository privato. Disattivando, la config MCP resta locale; la copia remota non viene cancellata.",
  clear: "Cancella",
  loading: "Caricamento…",
  bootLoading: "Caricamento",
  sidebarLoadFailed: "La barra laterale di IDE Sync non è riuscita a caricarsi.",
  timeJustNow: "proprio ora",
  timeMinutesAgo: "{n} min fa",
  timeHoursAgo: "{n} h fa",
  timeDaysAgo: "{n} g fa",
  open: "Apri",
  files: "File",
  invalidSetting: "Impostazione non valida",
  syncFailed: "Fallito",
  destBadgeRepo: "Repo",
  extensionVersionTitle: "Versione estensione",
  historyEntryNotFound: "Voce cronologia non trovata.",
  historyNoFileListRecorded:
    "Elenco file non registrato per questa voce. Le sync future lo conserveranno.",
  cancel: "Annulla",
  stopSync: "Stop",
  behind: "Aggiornamenti remoti",
  diverged: "Cronologie divergenti",
  later: "Più tardi",
  proceed: "Procedi",
  remoteAheadBanner:
    "Il repository remoto ha {updates}. Sincronizza ora li scarica senza cancellare i {localOnly}. Pull allinea tutto al remoto (mirror) e può cancellarli.",
  remoteDivergedBanner:
    "Questo clone e origin sono {link}. Usa Reset dal remoto per allineare (mirror: i file solo-locali syncati vengono cancellati), oppure apri il clone e sistema git a mano.",
  firstSyncRemoteAheadBanner:
    "Il repository remoto ha {updates}. Avviando la prima sincronizzazione puoi scegliere Reset dal remoto per sostituire i file sincronizzati di questa macchina con la copia online (i file sincronizzati presenti solo qui vengono eliminati), oppure sincronizzare solo le differenze conservandoli.",
  firstSyncRemoteDivergedBanner:
    "Questo clone e origin sono {link}. Avviando la prima sincronizzazione puoi scegliere Reset dal remoto per allineare a origin (mirror: i file sincronizzati solo-locali vengono eliminati), oppure sincronizzare solo le differenze.",
  localUnsyncedWarning: "Ci sono {link} non ancora nel repository.",
  localUnsyncedLink: "modifiche locali",
  unsyncedBulkTitle: "Solo su questo computer",
  unsyncedBulkHint:
    "Il sync non le copia e non le cancella. Clicca una riga per aprirla.",
  unsyncedBulkBadge:
    "Cartelle locali fuori dal sync con almeno {min} file: {names}. Controllale prima di Sincronizza, Push o Pull.",
  unsyncedBulkConfirm:
    "{n} cartelle con almeno {min} file restano solo su questo PC. Il sync non le copia. Continuare?",
  unsyncedBulkFileCount: "{n} file",
  unsyncedBulkFileCountOne: "{n} file",
  unsyncedBulkFileCountCapped: "{n}+ file",
  unsyncedBulkPick: "Apri una cartella da controllare",
  remoteAheadUpdatesLink: "aggiornamenti",
  remoteAheadLocalOnlyLink: "file solo-locali",
  remoteDivergedLink: "divergenti",
  statusPreviewLocalTitle: "Modifiche locali",
  statusPreviewIncomingTitle: "File in arrivo dal remoto",
  statusPreviewLocalOnlyTitle: "File solo-locali",
  statusPreviewDivergedTitle: "File diversi da origin",
  statusPreviewPlaceholder:
    "Il confronto si apre solo per le modifiche locali, in arrivo o divergenti, e solo se esistono entrambi i lati. Altrimenti si apre il file.",
  syncKeyDiffTitle: "{name} (Remoto ↔ Locale)",
  remoteBlobUnavailable: "La copia remota manca, è binaria o è troppo grande.",
  statusPreviewEmpty: "Nessun file da elencare per questo avviso.",
  statusPreviewFailed: "Impossibile elencare i file: {error}",
  statusPreviewLoading: "Caricamento…",
  statusPreviewRefresh: "Aggiorna",
  statusPreviewRefreshHint: "Ricarica questo elenco di file",
  statusPreviewCountsLabel: "Riepilogo modifiche",
  statusPreviewCountModified: "{n} modificate",
  statusPreviewCountAdded: "{n} solo in locale",
  statusPreviewCountRemoved: "{n} solo nel remoto",
  statusPreviewCountIncoming: "{n} in arrivo",
  previewUnavailable: "Anteprima non disponibile",
  previewNotConfigured:
    "repository non configurato: imposta destination e token in Impostazioni",
  previewTokenMissing:
    "token GitHub mancante: inserisci il token in Impostazioni",
  syncNotConfiguredTitle: "Repository non configurato",
  syncNotConfiguredDetail:
    "Senza la destination nelle Impostazioni IDE Sync non può contattare il remoto. I valori mostrati qui (repo, conteggi, cronologia) vengono dall'ultimo stato noto e potrebbero non riflettere il remoto reale.",
  syncTokenMissingTitle: "Token GitHub mancante",
  syncTokenMissingDetail:
    "La destination è configurata ma non c'è nessun token salvato: probe e sincronizzazione non possono partire. I valori mostrati qui potrebbero non riflettere il remoto reale.",
  setupOpenSettings: "Apri Impostazioni",
  syncProbeFailedTitle: "Remoto non raggiungibile",
  syncProbeFailedDetail:
    "L'ultimo controllo del remoto è fallito (rete, autenticazione o token non valido): i valori mostrati potrebbero non riflettere il remoto reale. Controlla il log in Output → IDE Sync.",
  previewProbeFailed:
    "controllo del remoto fallito: i dati potrebbero non riflettere il remoto reale (vedi log IDE Sync)",
  previewHashFailures: "Per {n} file locali non è stato possibile calcolare l'hash",
  previewSkippedPaths: "{n} percorsi saltati durante l'elenco dei file",
  previewCloneDegraded:
    "la copia nel clone è degradata (manifest illeggibile o non indicizzabile)",
  previewCloneUnreadable: "{n} file nel clone non sono leggibili",
  previewCloneMissingEntry:
    "{n} file nel clone non hanno una voce manifest utilizzabile",
  previewOversizedBlocked:
    "{n} file locali di dimensioni eccessive hanno una copia remota",
  previewAbsentRoots: "cartelle locali mancanti per: {prefixes}",
  previewShadowBlocked:
    "{n} file skill nella shadow (~/.cursor/skills) divergono dall'agent store, sono presenti nel remoto e bloccano il Push",
  previewShadowResolveHint:
    "Rimuovile con il pulsante \"Rimuovi le copie shadow divergenti\" in questo pannello (o con il comando \"IDE Sync: Resolve Divergent Shadow Skills\")",
  statusPreviewResolveShadow: "Rimuovi le copie shadow divergenti",
  statusPreviewResolveShadowHint:
    "Elimina, previa conferma, i file skill nella shadow che divergono dall'agent store",
  shadowResolveConfirmTitle: "Rimuovere le copie shadow divergenti?",
  shadowResolveConfirmDetail:
    "{n} file in ~/.cursor/skills divergono dall'agent store (la fonte canonica attiva delle skill) e lo store ne conserva una copia propria: verranno eliminate solo le copie shadow. Le copie nello store restano intatte.",
  shadowResolveConfirmDetailPartial:
    "{n} file in ~/.cursor/skills divergono dall'agent store (la fonte canonica attiva delle skill) e lo store ne conserva una copia propria: verranno eliminate solo quelle copie shadow. Altri {m} file esistono solo nella copia shadow e nel remoto (nessuna copia nello store): NON verranno rimossi — esegui prima un Pull per importarli nello store, poi riprova la risoluzione.",
  shadowResolvePullFirst:
    "{n} file skill nella shadow esistono solo in ~/.cursor/skills e nella copia remota (lo store non ne ha copia), quindi per loro non è stato rimosso nulla: esegui prima un Pull per importarli nello store, poi riprova a risolvere la divergenza shadow.",
  shadowResolveConfirmOk: "Elimina le copie divergenti",
  shadowResolveDone: "{n} copie shadow divergenti rimosse.",
  shadowResolveNone: "Nessuna divergenza tra shadow e agent store.",
  shadowResolveFailed:
    "{n} file shadow non sono stati rimossi (occupati o non accessibili). Riprova o chiudi i file aperti.",
  shadowResolveUnavailable:
    "La risoluzione delle copie shadow è disponibile solo quando l'agent store è la fonte canonica delle skill.",
  pushShadowRefused:
    "Push rifiutato: {n} file skill differiscono tra ~/.cursor/skills e l'agent store (la posizione attiva delle skill) e sono ancora presenti nella copia remota ({examples}). Sposta il contenuto desiderato nella cartella skills dell'agent store (oppure disattiva \"Sync Skills for Cloud Agents\" ed esegui prima un Pull), poi riprova il Push.",
  pushShadowResolveHint:
    "In alternativa rimuovi le copie divergenti con il comando \"IDE Sync: Resolve Divergent Shadow Skills\".",
  fileChangeAdded: "Solo in locale",
  fileChangeModified: "Modificato",
  fileChangeRemoved: "Solo nel remoto",
  fileChangeRemovedHint:
    "Presente nella copia remota ma non su questa macchina: col Push viene eliminato dal remoto, col Pull torna in locale",
  historyActionCreated: "Aggiunto",
  historyActionUpdated: "Aggiornato",
  historyActionDeleted: "Eliminato",
  historyCountCreated: "{n} aggiunti",
  historyCountUpdated: "{n} aggiornati",
  historyCountDeleted: "{n} eliminati",
  historyCountFiles: "{n} file",
  goalSettings: "Impostazioni",
  goalKeybindings: "Tasti rapidi",
  goalSnippets: "Snippet",
  goalExtensions: "Estensioni",
  goalVsix: "VSIX",
  goalHooks: "Hook",
  goalSkills: "Skill",
  goalAgents: "Agenti",
  goalRules: "Regole",
  goalMcp: "MCP",
  goalAgentsMd: "AGENTS.md",
  goalGeminiMd: "GEMINI.md",
  goalDotAgents: "~/.agents",
  goalConfig: "Config",
  fileChangeIncoming: "In arrivo",
  syncTabBadge: "!",
  conflictsPendingReopen: "{n} conflitti in attesa — riapri scheda",
  conflictPanelTitle: "IDE Sync: Conflitti",
  keepAllLocal: "Tieni tutto locale",
  keepAllRemote: "Tieni tutto remoto",
  keepLocal: "Locale",
  keepRemote: "Remoto",
  conflictFolderToggle: "Espandi o comprimi cartella",
  applyConflicts: "Applica",
  cancelSync: "Annulla sync",
  thisMachine: "Questa macchina",
  repository: "Repository",
  fileMissing: "File assente",
  fileOutsideSyncRoots: "File collegato fuori dalle cartelle di sync: {path}",
  conflictFileEmpty: "File vuoto",
  conflictFileUnreadable: "Impossibile leggere questo file",
  invalidDestinationRepo:
    "Repository non valido. Inserisci owner/nome o un URL github.com, poi riprova.",
  binaryOrTooLarge: "File binario o troppo grande: scegli la versione intera.",
  conflictBothModified: "Entrambi modificati",
  conflictDeletedRemote: "Eliminato sul remoto",
  conflictDeletedLocal: "Eliminato in locale",
  conflictsResolveToast: "Risolvi i conflitti nella scheda editor IDE Sync.",
  conflictsReopenNone:
    "Nessuna scheda conflitti aperta. Esegui di nuovo Sincronizza o Pull se il remoto ha ancora modifiche da unire.",
  openConflictTab: "Apri scheda",
  syncConfirmTitleSyncNow: "IDE Sync: Riepilogo Sincronizza ora",
  syncConfirmTitlePull: "IDE Sync: Riepilogo Pull",
  syncConfirmTitleReset: "IDE Sync: Riepilogo Reset",
  syncConfirmSubtitleSyncNow:
    "Origin è avanti. I file solo-locali restano su questa macchina. Le modifiche locali residue possono essere inviate nello stesso run.",
  syncConfirmSubtitlePull:
    "Questo Pull è un mirror: i file sincronizzati presenti solo su questa macchina verranno eliminati.",
  syncConfirmSubtitleReset:
    "Reset dal remoto è un mirror: i file sincronizzati presenti solo su questa macchina verranno eliminati.",
  syncConfirmChipUpdate: "{n} da aggiornare",
  syncConfirmChipNew: "{n} in arrivo",
  syncConfirmChipDelete: "{n} da eliminare",
  syncConfirmChipConflict: "{n} conflitti",
  syncConfirmChipLocalOnly: "{n} solo-locali",
  syncConfirmFilterChipsLabel: "Filtra elenco file",
  syncConfirmSectionCommits: "Commit in arrivo",
  syncConfirmSectionUpdate: "File da aggiornare",
  syncConfirmSectionNew: "File nuovi",
  syncConfirmSectionIncoming: "File in arrivo",
  syncConfirmActionUpdate: "Aggiorna",
  syncConfirmActionCreate: "Crea",
  syncConfirmActionDelete: "Elimina",
  syncConfirmActionKeep: "Conserva",
  syncConfirmActionConflict: "Da scegliere",
  syncConfirmActionKeptDeleted: "Resta eliminato",
  syncConfirmSectionDelete: "File eliminati dal pull",
  syncConfirmSectionLocalOnlyKept: "Solo-locali (verranno conservati)",
  syncConfirmSectionLocalOnlyDeleted: "Solo-locali (verranno eliminati)",
  syncConfirmSectionConflicts:
    "Conflitti (dopo Procedi scegli locale o remoto)",
  syncConfirmChipKeptDeleted: "{n} restano eliminati",
  syncConfirmSectionKeptDeleted: "Rimossi su questo computer (resteranno eliminati)",
  pathLockBlocked:
    "Sincronizzazione bloccata: impossibile rimuovere {path}. Un altro programma potrebbe usarlo.",
  pathLockRetry: "Riprova",
  pathLockCancel: "Annulla sincronizzazione",
  pathLockForce: "Sblocco forzato",
  pathLockForceConfirm:
    "Chiudere questi processi che sembrano usare {path}? {product} e VS Code non verranno chiusi: {processes}",
  pathLockForceProceed: "Chiudi processi e riprova",
  pathLockNoExternalProcess:
    "Nessun altro processo trovato per {path}. Spesso è {product} che tiene aperta la cartella skill finché non ricarichi la finestra.",
  pathLockReloadWindow: "Ricarica finestra",
  pathLockForceUnsupported:
    "Lo sblocco forzato è disponibile solo su Windows. Chiudi le altre app che usano la cartella e riprova.",
  pathLockStopped: "Chiusi: {processes}. Nuovo tentativo di rimozione…",
  pathLockStopFailed:
    "Impossibile chiudere i processi elencati. Chiudili manualmente e riprova.",
  pathLockTargetTooShallow:
    "Il percorso è troppo vicino alla radice del disco perché IDE Sync possa cercare i processi che lo bloccano. Chiudi le altre app che lo usano e riprova.",
  syncConfirmWaitingReview: "Rivedi la sync nella scheda editor…",
  syncConfirmWaitingConflicts: "Risolvi i conflitti nella scheda editor…",
  resolvedCount: "{k}/{n} risolti",
  selectConflictFile: "Seleziona un file per confrontare locale e remoto.",
};
