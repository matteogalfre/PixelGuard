import { spaceProblem, watcherStale } from '../diskReport';
import { ago, lang, t } from '../i18n';
import { humanBytes } from '../logic';
import type { DiskReport } from '../pcTools';
import { C } from './kit';

/** Le bilan du disque en une ligne : copie en cours, à jour, fichiers en attente, erreur, ou pas installé. */
export function diskLine(report: DiskReport | null | undefined): { text: string; color: string } {
  if (report === undefined) return { text: '…', color: C.muted };
  if (!report) return { text: t.tools.diskNone, color: C.muted };
  if (report.error) return { text: t.tools.diskError(report.error), color: C.danger };
  if (report.watcher && watcherStale(report)) return { text: t.tools.diskStale(ago(Date.parse(report.checkedAt))), color: C.warn };
  // Surveillance installée, disque pas encore choisi : c'est à faire depuis le téléphone.
  if (!report.configured) return { text: report.watcher ? t.tools.diskPickPrompt : t.tools.diskNoChoice, color: report.watcher ? C.accent : C.muted };
  if (report.paused) return { text: t.tools.diskPaused, color: C.muted };
  if (report.syncing) return { text: t.tools.diskSyncing(report.verified, report.todo, report.phase), color: C.accent };
  // Le disque ne pourra pas tout recevoir : à dire avant la liste des fichiers en attente.
  const need = report.missingBytes + report.todoBytes;
  const space = spaceProblem(need, report.diskFree, report.diskSize);
  if (space === 'full') return { text: t.tools.diskSpaceFull(humanBytes(report.diskFree, lang), humanBytes(need, lang)), color: C.danger };
  if (report.missing > 0 || report.failed.length || report.damaged.length) {
    return { text: t.tools.diskMissing(report.missing + report.failed.length), color: C.warn };
  }
  if (space === 'low') return { text: t.tools.diskSpaceLow(humanBytes(report.diskFree, lang)), color: C.warn };
  if (!report.lastSync) return { text: report.present ? t.tools.diskNever : t.tools.diskWaitingPlug, color: C.muted };
  return { text: t.tools.diskUpToDate(ago(Date.parse(report.lastSync))), color: C.ok };
}
