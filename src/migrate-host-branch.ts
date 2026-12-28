import * as vscode from "vscode";
import { getToken } from "./auth.js";
import { getLogger, loadSyncState, mutateSyncState } from "./diagnostics.js";
import { GitHubRepoClient } from "./github-repo.js";
import {
  ALL_HOST_BRANCHES,
  DEFAULT_REPO_BRANCH,
  effectiveSyncBranch,
  hostSyncBranch,
  normalizeMigratedFor,
  otherHostSyncBranches,
  parseOwnerRepo,
  readDestinationSettings,
  repoIdentityId,
} from "./remote/destination.js";
import { detectSyncHost } from "./host-kind.js";
import { t } from "./sidebar/i18n.js";
import {
  ensureSyncClone,
  fetchOrigin,
  getSyncClonePath,
  gitStatusPorcelain,
  relationToOrigin,
  removeSyncClone,
  STAGED_ABORT_MARKER_KEY,
  type StagedAbortMarker,
} from "./sync-clone.js";
import { gitRevParse, runGit } from "./git-cli.js";
import * as fs from "node:fs/promises";

export type MigrationStatus = "skipped" | "done" | "cancelled" | "failed";

export interface MigrationResult {
  status: MigrationStatus;
  message?: string;
  /** True after the user confirmed and this attempt rolled back. */
  notify?: boolean;
}

type StepResult = { ok: true } | { ok: false; message: string };
type ShaResult = { ok: true; sha: string | undefined } | { ok: false; message: string };

/**
 * `moveMain` is the destructive legacy migration (main is copied onto the host
 * branch and then deleted). `adoptHost` only creates empty placeholder
 * branches and reclones — main is already gone, so nothing remote is deleted.
 * Non-interactive callers auto-accept `adoptHost` and auto-decline `moveMain`.
 */
export type MigrationConfirmKind = "moveMain" | "adoptHost";

/**
 * Modal text for the migration confirmation. `missingOthers` must be the
 * branches the migration will actually create empty — never branches that
 * already exist with content — and every placeholder is interpolated here,
 * so the modal never shows a literal `{host}`.
 */
export function migrationConfirmModalText(
  kind: MigrationConfirmKind,
  missingOthers: string[],
  hostBranch: string
): { message: string; proceed: string } {
  const messageKey =
    kind === "moveMain"
      ? missingOthers.length > 0
        ? "migrateMainConfirm"
        : "migrateMainConfirmNoCreate"
      : missingOthers.length > 0
        ? "migrateAdoptConfirm"
        : "migrateAdoptConfirmNoCreate";
  return {
    message: t(messageKey, {
      host: hostBranch,
      other: missingOthers.join(", "),
    }),
    proceed: t(kind === "moveMain" ? "migrateMainProceed" : "migrateAdoptProceed", {
      host: hostBranch,
    }),
  };
}

export interface MainBranchMigrationDeps {
  savedBranch: string;
  hostBranch: string;
  /** Every other supported host branch; each gets an empty branch if missing. */
  otherBranches: string[];
  repoId: string;
  migratedFor: string | undefined;
  getBranchSha: (branch: string) => Promise<ShaResult>;
  createBranch: (branch: string, sha: string) => Promise<StepResult>;
  createEmptyBranch: (branch: string) => Promise<StepResult>;
  setDefaultBranch: (branch: string) => Promise<StepResult>;
  readDefaultBranch: () => Promise<{ ok: true; branch: string } | { ok: false; message: string }>;
  deleteBranch: (branch: string) => Promise<StepResult>;
  /**
   * Optional ownership proof for rollback deletes: true only when the ref
   * still points at the known empty placeholder commit (single .gitkeep
   * tree entry). Absent dep = SHA-equality guard only (legacy tests).
   */
  isEmptyPlaceholderBranch?: (branch: string, sha: string) => Promise<boolean>;
  cloneExists: () => Promise<boolean>;
  assertAlignedWithMain: () => Promise<StepResult>;
  /**
   * Used only after `main` is already gone. Refuses a clone that is not
   * that SHA — unless HEAD only holds commits already published on some
   * remote branch, or its unpublished commits were first preserved on a
   * remote backup branch (see preserveUnpublishedCloneHead).
   */
  assertCloneMatchesSha: (sha: string) => Promise<StepResult>;
  /**
   * `missingOthers` is the snapshot of which other host branches are missing
   * right before the modal — the only ones the migration will create empty —
   * so the confirmation can describe exactly what happens instead of naming
   * branches that already exist with content.
   */
  confirm: (kind: MigrationConfirmKind, missingOthers: string[]) => Promise<boolean>;
  reclone: () => Promise<StepResult>;
}

const KEPT = "main was kept";

function failed(message: string): MigrationResult {
  return { status: "failed", message };
}

/** GitHub was not changed, so Push and Sync Now continue on the saved branch. */
function postponed(message: string, notify = false): MigrationResult {
  return { status: "skipped", message, notify };
}

/**
 * Move `main` onto the host branch, create every other IDE branch empty, then delete `main`.
 * A refusal before any write leaves `main` in place and lets sync continue.
 * If a later GitHub step fails, branches created in this attempt are removed and sync continues.
 */
async function finishAdoptHost(
  deps: MainBranchMigrationDeps,
  hostSha: string
): Promise<MigrationResult> {
  if (await deps.cloneExists()) {
    const matches = await deps.assertCloneMatchesSha(hostSha);
    if (!matches.ok) {
      // Continuing would push the saved branch and can recreate `main`.
      return failed(matches.message);
    }
  }
  // Snapshot which other host branches are missing so the confirmation can
  // name exactly what will be created — listing branches that already exist
  // would tell the user a creation that never happens.
  const missingAdoptOthers: string[] = [];
  for (const otherBranch of deps.otherBranches) {
    const otherRef = await deps.getBranchSha(otherBranch);
    if (!otherRef.ok) {
      // Continuing on the saved branch could recreate or advance `main`.
      return failed(otherRef.message);
    }
    if (!otherRef.sha) {
      missingAdoptOthers.push(otherBranch);
    }
  }
  const accepted = await deps.confirm("adoptHost", missingAdoptOthers);
  if (!accepted) {
    return { status: "cancelled" };
  }
  if (await deps.cloneExists()) {
    const matchesAgain = await deps.assertCloneMatchesSha(hostSha);
    if (!matchesAgain.ok) {
      return failed(matchesAgain.message);
    }
  }
  // A previous attempt may have deleted main but failed before creating
  // the other hosts' empty branches; create any missing ones now so the
  // recovered state matches a completed migration. Empties left behind
  // on later failure are the desired end state, so no rollback here.
  for (const otherBranch of deps.otherBranches) {
    const otherRef = await deps.getBranchSha(otherBranch);
    if (!otherRef.ok) {
      return failed(otherRef.message);
    }
    if (!otherRef.sha) {
      const empty = await deps.createEmptyBranch(otherBranch);
      if (!empty.ok) {
        // Lost-response create in the recovery loop: an empty leftover
        // branch is the desired end state here, so adopt and continue.
        const verify = await deps.getBranchSha(otherBranch);
        if (!verify.ok || !verify.sha) {
          return failed(empty.message);
        }
      }
    }
  }
  const recloned = await deps.reclone();
  if (!recloned.ok) {
    return failed(recloned.message);
  }
  return { status: "done" };
}

export async function runMainBranchMigration(
  deps: MainBranchMigrationDeps
): Promise<MigrationResult> {
  if (normalizeMigratedFor(deps.migratedFor) === deps.repoId) {
    return { status: "skipped" };
  }
  if (deps.savedBranch !== "main") {
    return { status: "skipped" };
  }

  const mainRef = await deps.getBranchSha("main");
  if (!mainRef.ok) {
    return postponed(`${KEPT}: ${mainRef.message}`);
  }
  let hostRef = await deps.getBranchSha(deps.hostBranch);
  if (!hostRef.ok) {
    return postponed(`${KEPT}: ${hostRef.message}`);
  }

  if (!mainRef.sha) {
    if (!hostRef.sha) {
      // main is gone and this host has no branch: either a fresh repository or
      // a host kind that joined after the migration completed (its placeholder
      // was never created). Create the host branch empty and adopt it below —
      // postponing here lets the sync continue on the saved branch, which
      // recreates main seeded from the clone's default branch.
      const created = await deps.createEmptyBranch(deps.hostBranch);
      if (!created.ok) {
        // Lost response after the server created it: adopt and continue.
        // An empty leftover branch is the desired end state here.
        const verify = await deps.getBranchSha(deps.hostBranch);
        if (!verify.ok || !verify.sha) {
          // Main is already gone: continuing on the saved missing branch
          // could recreate it diverged, so fail hard instead of postponing.
          return failed(
            `main is already gone and the ${deps.hostBranch} branch could not be created: ${created.message}`
          );
        }
      }
      // Bounded retry: eventual consistency right after create can hide the
      // ref for a moment (same pattern as the other-branch recovery loop).
      let createdSha: string | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const reread = await deps.getBranchSha(deps.hostBranch);
        if (!reread.ok) {
          return failed(reread.message);
        }
        if (reread.sha) {
          createdSha = reread.sha;
          break;
        }
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
      if (!createdSha) {
        return failed(
          `main is already gone and the ${deps.hostBranch} branch is missing right after its creation.`
        );
      }
      hostRef = { ok: true, sha: createdSha };
    }
    const hostSha = hostRef.ok ? hostRef.sha : undefined;
    if (!hostSha) {
      // Unreachable in practice: the join path above either re-read a SHA or
      // failed hard, and an existing host branch has a SHA by construction.
      return failed(
        `main is already gone and the ${deps.hostBranch} branch has no commit.`
      );
    }
    return finishAdoptHost(deps, hostSha);
  }

  const mainSha = mainRef.sha;
  const leftoverDefault = await deps.readDefaultBranch();
  const fleetDefault =
    leftoverDefault.ok &&
    leftoverDefault.branch !== DEFAULT_REPO_BRANCH &&
    (ALL_HOST_BRANCHES as readonly string[]).includes(leftoverDefault.branch);
  if (fleetDefault) {
    // The fleet already moved off main. A leftover or recreated main must
    // not pin this machine to main, even when this host branch is missing
    // or still shares main's SHA.
    if (!hostRef.sha) {
      const created = await deps.createEmptyBranch(deps.hostBranch);
      if (!created.ok) {
        const verify = await deps.getBranchSha(deps.hostBranch);
        if (!verify.ok || !verify.sha) {
          return postponed(`${KEPT}: ${created.message}`);
        }
        hostRef = verify;
      } else {
        const reread = await deps.getBranchSha(deps.hostBranch);
        if (!reread.ok || !reread.sha) {
          return postponed(
            `${KEPT}: ${deps.hostBranch} is missing right after its creation.`
          );
        }
        hostRef = reread;
      }
    }
    if (!hostRef.sha) {
      return postponed(
        `${KEPT}: ${deps.hostBranch} has no commit after leftover-main adoption.`
      );
    }
    if (await deps.cloneExists()) {
      const matches = await deps.assertCloneMatchesSha(hostRef.sha);
      if (!matches.ok) {
        // Do not reclone over unpublished commits. Skip so this Push can
        // publish after clone-side adoption retargets the host branch.
        return { status: "skipped", message: matches.message };
      }
    }
    return finishAdoptHost(deps, hostRef.sha);
  }
  if (hostRef.sha && hostRef.sha !== mainSha) {
    return postponed(
      `${KEPT}: ${deps.hostBranch} already exists and does not match main (at ${hostRef.sha}). Manual intervention is required: advancing main will diverge further from it.`,
      true
    );
  }

  const missingOthers: string[] = [];
  for (const otherBranch of deps.otherBranches) {
    const otherRef = await deps.getBranchSha(otherBranch);
    if (!otherRef.ok) {
      return postponed(`${KEPT}: ${otherRef.message}`);
    }
    if (otherRef.sha) {
      // Decide on a FRESH host read, not the pre-confirm snapshot: the
      // host branch may have been created at mainSha while the modal was
      // open (proceed/adopt) or deleted since (manual-delete guidance).
      const hostNow = await deps.getBranchSha(deps.hostBranch);
      if (!hostNow.ok) {
        return postponed(`${KEPT}: ${hostNow.message}`);
      }
      if (hostNow.sha !== mainSha) {
        return postponed(
          `${KEPT}: ${otherBranch} already exists and was not replaced. If it is a leftover empty branch from a failed migration, delete it on GitHub manually, then retry.`,
          true
        );
      }
    } else {
      // Only missing branches are created empty after the confirm: the
      // message must name exactly these, not branches that already exist.
      missingOthers.push(otherBranch);
    }
  }

  if (await deps.cloneExists()) {
    const aligned = await deps.assertAlignedWithMain();
    if (!aligned.ok) {
      return postponed(aligned.message);
    }
  }

  const accepted = await deps.confirm("moveMain", missingOthers);
  if (!accepted) {
    return { status: "cancelled" };
  }

  let createdHost = false;
  // Host branch pre-existed at mainSha or was adopted after a lost-response
  // create: rollback must never delete it, so a rollback here leaves it at
  // mainSha and the Push must fail (not postpone) so the next attempt resumes.
  let adoptedHost = Boolean(hostRef.sha && hostRef.sha === mainSha);
  const createdOthers: string[] = [];
  const createdOtherShas = new Map<string, string>();
  let defaultMoved = false;
  const rollbackFailures: string[] = [];
  // Leftover classification driving failed-vs-postponed: a created host
  // branch left in place, or any branch now holding foreign content, must
  // fail the Push so main cannot advance past it.
  let hostLeftUndeleted = false;
  let divergentLeftover = false;
  const isKeeperFailure = (failure: string): boolean =>
    failure.includes("changed since creation") ||
    failure.includes("creation SHA unknown");
  const rollbackNote = (): string => {
    if (rollbackFailures.length === 0) {
      return "";
    }
    if (defaultRestoreFailed) {
      return ` Rollback stopped: ${rollbackFailures.join("; ")} — created branches were left in place because the default branch may have moved; check the repository on GitHub before retrying.`;
    }
    const keepers = rollbackFailures.filter(isKeeperFailure);
    const deletable = rollbackFailures.filter((f) => !isKeeperFailure(f));
    const parts: string[] = [];
    if (deletable.length > 0) {
      parts.push(
        `Rollback incomplete: ${deletable.join("; ")} — delete leftover branch(es) on GitHub manually.`
      );
    }
    if (keepers.length > 0) {
      parts.push(
        `Left in place for inspection (do not delete without verifying content): ${keepers.join("; ")}.`
      );
    }
    return ` ${parts.join(" ")}`;
  };
  let defaultRestoreFailed = false;
  const postponedOrFailed = (message: string): MigrationResult => {
    const suffixParts: string[] = [];
    if (defaultRestoreFailed) {
      suffixParts.push(uncertainNote.trim());
    }
    if (adoptedHost && !createdHost) {
      suffixParts.push(
        `A pre-existing or adopted ${deps.hostBranch} branch was not deleted by rollback; retry the Push to resume the migration.`
      );
    }
    if (hostLeftUndeleted) {
      suffixParts.push(
        `The ${deps.hostBranch} branch created by this attempt was left in place by rollback; retry the Push to resume the migration.`
      );
    }
    if (divergentLeftover) {
      suffixParts.push(
        `A branch created by this attempt now holds content that is not ours and was left in place; inspect it on GitHub before retrying (do not delete it without verifying its content).`
      );
    }
    if (suffixParts.length > 0) {
      return failed(`${message} ${suffixParts.join(" ")}`);
    }
    return postponed(message, true);
  };
  const uncertainNote =
    " Branches created by this attempt were left in place and the default branch may already have moved; check the repository on GitHub before retrying.";
  const rollbackCreated = async (): Promise<void> => {
    if (defaultMoved) {
      const back = await deps.setDefaultBranch("main");
      if (!back.ok) {
        // Stop the rollback here: deleting branches while the host branch
        // may still be the GitHub default is rejected for the host and
        // destroys the others, wedging the migration. The caller-level
        // classification turns this into a failed Push with no deletes.
        rollbackFailures.push(`default branch restore: ${back.message}`);
        defaultRestoreFailed = true;
        return;
      }
      defaultMoved = false;
    }
    for (const otherBranch of [...createdOthers].reverse()) {
      // Delete only when the branch still points at the SHA recorded right
      // after creation: another host may have pushed real content onto its
      // just-created empty branch in the meantime.
      const recordedSha = createdOtherShas.get(otherBranch);
      const still = await deps.getBranchSha(otherBranch);
      if (!still.ok) {
        rollbackFailures.push(`${otherBranch} re-read: ${still.message}`);
        divergentLeftover = true;
        continue;
      }
      if (!still.sha) {
        continue;
      }
      if (recordedSha === undefined) {
        // Ownership unprovable (post-create re-read failed): never delete
        // a branch whose current content we cannot attribute to this
        // attempt — another host may have pushed real content onto it.
        rollbackFailures.push(
          `${otherBranch} creation SHA unknown; left in place`
        );
        divergentLeftover = true;
        continue;
      }
      if (still.sha !== recordedSha) {
        rollbackFailures.push(
          `${otherBranch} changed since creation; left in place`
        );
        divergentLeftover = true;
        continue;
      }
      if (deps.isEmptyPlaceholderBranch) {
        // SHA equality alone is not ownership proof: verify the ref still
        // holds only the empty placeholder tree before deleting it.
        const isPlaceholder = await deps
          .isEmptyPlaceholderBranch(otherBranch, still.sha)
          .catch(() => false);
        if (!isPlaceholder) {
          rollbackFailures.push(
            `${otherBranch} changed since creation; left in place`
          );
          divergentLeftover = true;
          continue;
        }
      }
      const del = await deps.deleteBranch(otherBranch);
      if (!del.ok) {
        rollbackFailures.push(`${otherBranch}: ${del.message}`);
      }
    }
    if (createdHost) {
      const still = await deps.getBranchSha(deps.hostBranch);
      if (!still.ok) {
        rollbackFailures.push(`${deps.hostBranch} re-read: ${still.message}`);
        hostLeftUndeleted = true;
      } else if (still.sha === mainSha) {
        const del = await deps.deleteBranch(deps.hostBranch);
        if (!del.ok) {
          rollbackFailures.push(`${deps.hostBranch}: ${del.message}`);
          hostLeftUndeleted = true;
        }
      } else if (still.sha) {
        rollbackFailures.push(
          `${deps.hostBranch} changed since creation; left in place`
        );
        hostLeftUndeleted = true;
        divergentLeftover = true;
      }
    }
    if (rollbackFailures.length > 0) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Migration rollback incomplete: ${rollbackFailures.join("; ")} (delete leftover branch(es) on GitHub manually)`
      );
    }
  };

  if (!hostRef.sha) {
    const created = await deps.createBranch(deps.hostBranch, mainSha);
    if (!created.ok) {
      // Lost response after the server created it: adopt and resume
      // instead of letting this same Push advance main past the host SHA.
      // createdHost stays false: ownership is unprovable (a concurrent
      // same-host migration may have created it), so a later rollback in
      // this attempt must never delete it.
      const check = await deps.getBranchSha(deps.hostBranch);
      if (!check.ok) {
        // Verification itself failed: the branch may exist at mainSha while
        // this Push advances main past it. Abort instead of postponing;
        // the next attempt adopts a verified host branch.
        return failed(
          `${check.message} The ${deps.hostBranch} branch may already have been created; retry the Push to resume the migration.`
        );
      }
      if (check.sha !== mainSha) {
        if (check.sha) {
          // A concurrent creator owns a different SHA: advancing main would
          // race their migration. Only a verifiably absent branch postpones.
          return failed(
            `${KEPT}: ${created.message} The ${deps.hostBranch} branch was created concurrently at ${check.sha} (expected ${mainSha}); retry the Push to resume.`
          );
        }
        return postponed(`${KEPT}: ${created.message}`, true);
      }
      adoptedHost = true;
    } else {
      createdHost = true;
    }
  }

  for (const otherBranch of deps.otherBranches) {
    // Re-read inside the loop: the pre-confirm snapshot may be stale (the
    // branch could have been created or deleted while the modal was open).
    const fresh = await deps.getBranchSha(otherBranch);
    if (!fresh.ok) {
      await rollbackCreated();
      return postponedOrFailed(`${KEPT}: ${fresh.message}${rollbackNote()}`);
    }
    if (fresh.sha) {
      continue;
    }
    const empty = await deps.createEmptyBranch(otherBranch);
    if (!empty.ok) {
      // The create may have succeeded server-side with a lost response,
      // but existence alone does not prove ownership (a concurrent
      // migration may have created it): leave it in place and say so.
      const check = await deps.getBranchSha(otherBranch);
      let manualNote = "";
      if (check.ok && check.sha) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Migration: ${otherBranch} exists after a failed create; leaving it in place (it may be the just-created empty branch or a concurrent migration's branch)`
        );
        manualNote =
          ` The ${otherBranch} branch may have been created by this attempt and left in place; if it is empty and blocks the next migration, delete it on GitHub manually, then retry.`;
      }
      await rollbackCreated();
      return postponedOrFailed(
        `${KEPT}: ${empty.message}${rollbackNote()}${manualNote}`
      );
    }
    createdOthers.push(otherBranch);
    // Bounded retry: eventual consistency right after create can hide the
    // ref for a moment; declaring ownership unknown wedges the migration.
    for (let attempt = 0; attempt < 3; attempt++) {
      const recorded = await deps.getBranchSha(otherBranch);
      if (recorded.ok && recorded.sha) {
        createdOtherShas.set(otherBranch, recorded.sha);
        break;
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }

  const hostAfter = await deps.getBranchSha(deps.hostBranch);
  if (!hostAfter.ok || hostAfter.sha !== mainSha) {
    await rollbackCreated();
    const observed = hostAfter.ok
      ? `observed ${hostAfter.sha ?? "missing"}`
      : `re-read failed: ${hostAfter.message}`;
    return postponedOrFailed(`${KEPT}: ${deps.hostBranch} does not point at the main commit (${observed}, expected ${mainSha}).${rollbackNote()}`);
  }

  if (await deps.cloneExists()) {
    const stillAligned = await deps.assertAlignedWithMain();
    if (!stillAligned.ok) {
      await rollbackCreated();
      return postponedOrFailed(`${stillAligned.message}${rollbackNote()}`);
    }
  }

  const switched = await deps.setDefaultBranch(deps.hostBranch);
  if (!switched.ok) {
    const current = await deps.readDefaultBranch();
    if (!current.ok) {
      // Unknown outcome and cannot confirm: abort the Push rather than
      // rolling back with defaultMoved still false (which would try to
      // delete the possibly-default host branch before restoring main).
      return failed(
        `${switched.message}; verification read failed: ${current.message}${uncertainNote}`
      );
    }
    if (current.branch !== deps.hostBranch) {
      await rollbackCreated();
      return postponedOrFailed(`${KEPT}: ${switched.message}${rollbackNote()}`);
    }
    // Lost response: GitHub did switch; fall through with defaultMoved
    // set so a later rollback restores main before deleting branches.
  }
  defaultMoved = true;
  const currentDefault = await deps.readDefaultBranch();
  if (!currentDefault.ok || currentDefault.branch !== deps.hostBranch) {
    await rollbackCreated();
    return postponedOrFailed(`${KEPT}: GitHub default branch is not ${deps.hostBranch}.${rollbackNote()}`);
  }

  const stillMain = await deps.getBranchSha("main");
  const stillHost = await deps.getBranchSha(deps.hostBranch);
  if (!stillMain.ok || !stillHost.ok || stillMain.sha !== mainSha || stillHost.sha !== mainSha) {
    await rollbackCreated();
    const fmt = (
      r: { ok: true; sha: string | undefined } | { ok: false; message: string }
    ): string => (r.ok ? (r.sha ?? "missing") : `read failed: ${r.message}`);
    return postponedOrFailed(
      `${KEPT}: main and ${deps.hostBranch} no longer match (main=${fmt(stillMain)}, ${deps.hostBranch}=${fmt(stillHost)}, expected ${mainSha}).${rollbackNote()}`
    );
  }

  if (await deps.cloneExists()) {
    const alignedBeforeDelete = await deps.assertAlignedWithMain();
    if (!alignedBeforeDelete.ok) {
      await rollbackCreated();
      return postponedOrFailed(`${alignedBeforeDelete.message}${rollbackNote()}`);
    }
  }

  // Final re-read immediately before the delete: the equality verified
  // above predates alignment round-trips during which a concurrent
  // same-host Push may have advanced main (its new commit would then be
  // reachable only from main and lost by the delete).
  const preDeleteMain = await deps.getBranchSha("main");
  const preDeleteHost = await deps.getBranchSha(deps.hostBranch);
  if (
    !preDeleteMain.ok ||
    !preDeleteHost.ok ||
    preDeleteMain.sha !== mainSha ||
    preDeleteHost.sha !== mainSha
  ) {
    await rollbackCreated();
    const fmtM = preDeleteMain.ok
      ? (preDeleteMain.sha ?? "missing")
      : `read failed: ${preDeleteMain.message}`;
    const fmtH = preDeleteHost.ok
      ? (preDeleteHost.sha ?? "missing")
      : `read failed: ${preDeleteHost.message}`;
    return postponedOrFailed(
      `${KEPT}: main or ${deps.hostBranch} moved during migration (main=${fmtM}, ${deps.hostBranch}=${fmtH}, expected ${mainSha}).${rollbackNote()}`
    );
  }

  // Residual race (accepted): the verify-reads above and this delete are
  // not atomic — another client could move `main` between the check and
  // the DELETE. The GitHub API offers no compare-and-delete for branches,
  // so the window cannot be closed; the re-reads immediately before this
  // call keep it as small as the API allows.
  const deleted = await deps.deleteBranch("main");
  if (!deleted.ok) {
    // Lost response after GitHub deleted main: verify before rolling back
    // (restoring a missing main as default would fail and the rollback
    // would then delete the just-migrated branches under a live Push).
    const stillMain = await deps.getBranchSha("main");
    if (!stillMain.ok) {
      return failed(
        `${deleted.message}; main re-read failed: ${stillMain.message}${uncertainNote}`
      );
    }
    if (stillMain.sha) {
      await rollbackCreated();
      return postponedOrFailed(`${KEPT}: ${deleted.message}${rollbackNote()}`);
    }
    // Main is actually gone: fall through to reclone.
  }

  const recloned = await deps.reclone();
  if (!recloned.ok) {
    return failed(recloned.message);
  }
  return { status: "done" };
}

/** Commits reachable from HEAD but from no remote-tracking branch. */
export async function countUnpublishedCloneCommits(clonePath: string): Promise<number> {
  const unpublished = await runGit({
    args: ["rev-list", "--count", "HEAD", "--not", "--remotes"],
    cwd: clonePath,
  });
  const count = Number.parseInt(unpublished.stdout.trim(), 10);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(
      `Could not count unpublished clone commits: ${unpublished.stdout.trim()}`
    );
  }
  return count;
}

/**
 * Exported for tests. True when every commit in the clone HEAD is reachable
 * from some remote-tracking branch — the reclone then destroys nothing
 * unpublished. Local-only commits (an in-flight staged deletion, work never
 * pushed) make it false.
 */
export async function cloneHasOnlyPublishedCommits(clonePath: string): Promise<boolean> {
  return (await countUnpublishedCloneCommits(clonePath)) === 0;
}

/**
 * Deterministic remote backup branch for an unpublished clone HEAD: the
 * full HEAD SHA is part of the name, so a retry with the same HEAD reuses
 * the branch this attempt already verified instead of creating another
 * one, and two different unpublished tips never overwrite each other.
 */
export function unpublishedBackupBranchName(hostBranch: string, headSha: string): string {
  return `ide-sync-backup/${hostBranch}-${headSha}`;
}

async function remoteBranchSha(
  clonePath: string,
  pat: string | undefined,
  branch: string
): Promise<string | undefined> {
  const result = await runGit({
    args: ["ls-remote", "origin", `refs/heads/${branch}`],
    cwd: clonePath,
    pat,
    timeoutMs: 120_000,
  });
  for (const line of result.stdout.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${branch}` && sha) {
      return sha;
    }
  }
  return undefined;
}

/**
 * Preserve an unpublished clone HEAD before the host-branch adoption
 * reclone destroys the clone. A sync that committed on `main` and then
 * lost the race with main's deletion (push rejected, machine shut down,
 * fleet migration deleting main from another host) leaves exactly this
 * shape: HEAD on the deleted branch with local-only sync commits.
 * Refusing the reclone forever wedges every later sync on that machine
 * ("main is already gone, and the local clone does not match …"), while
 * recloning outright would silently drop those commits. Pushing HEAD
 * to its deterministic `ide-sync-backup/<host>-<sha>` branch and
 * verifying the ref remotely makes the reclone lossless — the machine
 * files on disk are untouched either way and republish from disk — and
 * leaves the commits inspectable (and the branch deletable) on GitHub.
 *
 * Returns `branch: undefined` when HEAD has no unpublished commits.
 * Throws on any preserve failure so callers keep failing closed with
 * the clone left in place. Exported for tests. Callers must not
 * preserve while a staged-abort marker owns the clone: the marker
 * replay resets its phantom commit instead, and recloning under a
 * live marker would strand the replay against the new clone.
 */
export async function preserveUnpublishedCloneHead(
  clonePath: string,
  pat: string | undefined,
  hostBranch: string
): Promise<{ branch: string | undefined; unpublishedCount: number }> {
  const headSha = await gitRevParse(clonePath, "HEAD");
  const branch = unpublishedBackupBranchName(hostBranch, headSha);
  const unpublishedCount = await countUnpublishedCloneCommits(clonePath);
  // Check the deterministic backup branch before the count: the preserve
  // push itself updates the remote-tracking ref, so a retry can legitimately
  // count 0 unpublished commits while still relying on this branch.
  const existing = await remoteBranchSha(clonePath, pat, branch);
  if (existing === headSha) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Reusing preserved unpublished clone HEAD ${headSha.slice(0, 12)} on remote backup branch ${branch} (${unpublishedCount} unpublished commit(s))`
    );
    return { branch, unpublishedCount };
  }
  if (unpublishedCount === 0) {
    return { branch: undefined, unpublishedCount };
  }
  if (existing) {
    throw new Error(
      `backup branch ${branch} already exists at ${existing}; refusing to overwrite it`
    );
  }
  await runGit({
    args: ["push", "origin", `HEAD:refs/heads/${branch}`],
    cwd: clonePath,
    pat,
    timeoutMs: 180_000,
  });
  const verified = await remoteBranchSha(clonePath, pat, branch);
  if (verified !== headSha) {
    throw new Error(
      `backup branch ${branch} verification failed (expected ${headSha}, got ${verified ?? "missing"})`
    );
  }
  getLogger().appendLine(
    `[${new Date().toISOString()}] Preserved unpublished clone HEAD ${headSha.slice(0, 12)} (${unpublishedCount} unpublished commit(s)) on remote backup branch ${branch} before host-branch reclone`
  );
  return { branch, unpublishedCount };
}

async function dirExists(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function rememberMigration(
  context: vscode.ExtensionContext,
  repoId: string,
  hostBranch: string
): Promise<void> {
  await mutateSyncState(context, (state) => {
    if (!state) {
      return undefined;
    }
    const destination = state.destination
      ? { ...state.destination, branch: hostBranch }
      : state.destination;
    return {
      ...state,
      mainBranchMigratedFor: repoId,
      destination,
    };
  });
  await context.globalState.update("mainBranchMigratedFor", repoId);
}

/** Drop the flag when the clone could not be rebuilt, so the next Push can try again. */
async function forgetMigration(
  context: vscode.ExtensionContext,
  repoId: string
): Promise<void> {
  const current = context.globalState?.get<string>("mainBranchMigratedFor");
  if (current !== undefined && normalizeMigratedFor(current) === repoId) {
    await context.globalState.update("mainBranchMigratedFor", undefined);
  }
  const savedBranch = readDestinationSettings().branch || "main";
  await mutateSyncState(context, (state) => {
    if (!state || normalizeMigratedFor(state.mainBranchMigratedFor) !== repoId) {
      return undefined;
    }
    const destination = state.destination
      ? { ...state.destination, branch: savedBranch }
      : state.destination;
    return {
      ...state,
      mainBranchMigratedFor: undefined,
      destination,
    };
  });
}

/**
 * Runs before every sync direction decision. Interactive callers (manual Push,
 * Sync Now) confirm destructive moves with a modal; non-interactive callers
 * (scheduled sync) auto-accept the non-destructive adoption path and
 * auto-decline moving main, which is reported as a postponement so the sync
 * continues on the saved branch — correct for a genuinely unmigrated legacy
 * repository, where main is still the right branch.
 */
export async function migrateMainBranchIfNeeded(
  context: vscode.ExtensionContext,
  options?: { interactive?: boolean }
): Promise<MigrationResult> {
  const interactive = options?.interactive ?? true;
  if (detectSyncHost(vscode.env.appName) === "unsupported") {
    return { status: "skipped" };
  }
  const settings = readDestinationSettings();
  const parsed = parseOwnerRepo(settings.repo);
  const token = await getToken(context);
  if (!parsed || !token) {
    return { status: "skipped" };
  }

  const state = await loadSyncState(context);
  const migratedFor =
    state?.mainBranchMigratedFor ??
    context.globalState?.get<string>("mainBranchMigratedFor");
  const repoId = repoIdentityId(parsed.owner, parsed.repo);
  const hostBranch = hostSyncBranch();
  const savedBranch = effectiveSyncBranch(settings, undefined);
  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const clonePath = getSyncClonePath(context);
  const logger = getLogger();

  const step = async <T>(
    result: { ok: true; data: T } | { ok: false; error: { message: string } }
  ): Promise<{ ok: true; data: T } | { ok: false; message: string }> => {
    if (!result.ok) {
      return { ok: false, message: result.error.message };
    }
    return { ok: true, data: result.data };
  };

  const result = await runMainBranchMigration({
    savedBranch,
    hostBranch,
    otherBranches: otherHostSyncBranches(hostBranch),
    repoId,
    migratedFor,
    getBranchSha: async (branch) => {
      const sha = await step(await client.getBranchSha(branch));
      if (!sha.ok) {
        return sha;
      }
      return { ok: true, sha: sha.data };
    },
    createBranch: async (branch, sha) => {
      const created = await step(await client.createBranch(branch, sha));
      return created.ok ? { ok: true } : created;
    },
    createEmptyBranch: async (branch) => {
      const login = await step(await client.getAuthenticatedLogin());
      if (!login.ok) {
        return login;
      }
      const created = await step(await client.createEmptyBranch(branch, login.data));
      return created.ok ? { ok: true } : created;
    },
    setDefaultBranch: async (branch) => {
      const updated = await step(await client.setDefaultBranch(branch));
      return updated.ok ? { ok: true } : updated;
    },
    readDefaultBranch: async () => {
      const repo = await step(await client.getRepository());
      if (!repo.ok) {
        return repo;
      }
      return { ok: true, branch: repo.data.default_branch };
    },
    deleteBranch: async (branch) => {
      const deleted = await step(await client.deleteBranch(branch));
      return deleted.ok ? { ok: true } : deleted;
    },
    isEmptyPlaceholderBranch: async (_branch: string, sha: string) => {
      const tree = await step(await client.getTreePaths(sha));
      if (!tree.ok) {
        return false;
      }
      const paths = [...tree.data].sort();
      const legacyEmpty = paths.length === 1 && paths[0] === ".gitkeep";
      const canonicalEmpty =
        paths.length === 3 &&
        paths[0] === "README.md" &&
        paths[1] === "ide-sync" &&
        paths[2] === "ide-sync/.gitkeep";
      const canonicalEmptyFiles =
        paths.length === 2 &&
        paths[0] === "README.md" &&
        paths[1] === "ide-sync/.gitkeep";
      return legacyEmpty || canonicalEmpty || canonicalEmptyFiles;
    },
    cloneExists: () => dirExists(clonePath),
    assertCloneMatchesSha: async (sha) => {
      try {
        await fetchOrigin(clonePath, token);
        const head = await gitRevParse(clonePath, "HEAD");
        const dirty = await gitStatusPorcelain(clonePath, token);
        if (head === sha) {
          if (dirty.length > 0) {
            return { ok: false, message: t("migrateCloneNotHost", { branch: hostBranch }) };
          }
          return { ok: true };
        }
        // The adoption reclone destroys the clone, so an exact match is not
        // the real requirement: the clone is disposable when every commit in
        // it is already published on some remote branch. A clone seeded from
        // another host's default branch before the migration could run (the
        // missing-branch checkout fallback) holds no unpushed work and must
        // not wedge the adoption. Worktree dirt is not protected here: the
        // extension only ever copies machine files into the clone, so dirty
        // bytes are machine mirrors or checkout artifacts (the CRLF
        // conversion a sparse cone clone reports right after checkout),
        // never the sole copy of anything.
        if (await cloneHasOnlyPublishedCommits(clonePath)) {
          return { ok: true };
        }
        // A staged-abort marker owns this clone: its replay (prepare /
        // Sync Now) resets the phantom staged-deletion commit, and
        // recloning under the marker would strand that replay against
        // the new clone. Fail closed as before; once the replay has
        // cleared the marker, the next attempt proceeds below.
        const stagedMarker =
          context.globalState?.get<StagedAbortMarker>(STAGED_ABORT_MARKER_KEY);
        if (
          stagedMarker &&
          (stagedMarker.clonePath === clonePath ||
            (stagedMarker.phantomSha &&
              stagedMarker.phantomSha.toLowerCase() === head.toLowerCase()))
        ) {
          return {
            ok: false,
            message: t("migrateCloneNotHost", { branch: hostBranch }),
          };
        }
        // Local-only commits — work a sync committed on `main` whose push
        // never landed before main was deleted — must neither wedge this
        // machine forever nor be silently dropped by the reclone: push
        // HEAD to its deterministic remote backup branch and verify it
        // first. A preserve failure throws into the catch below and keeps
        // failing closed (the clone stays in place).
        const preserved = await preserveUnpublishedCloneHead(
          clonePath,
          token,
          hostBranch
        );
        if (preserved.branch) {
          return { ok: true };
        }
        return { ok: false, message: t("migrateCloneNotHost", { branch: hostBranch }) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          message: `${t("migrateCloneNotHost", { branch: hostBranch })} ${message}`,
        };
      }
    },
    assertAlignedWithMain: async () => {
      try {
        await fetchOrigin(clonePath, token);
        const head = await gitRevParse(clonePath, "HEAD");
        const originMain = await gitRevParse(clonePath, "origin/main");
        const relation = await relationToOrigin(clonePath, "main");
        const dirty = await gitStatusPorcelain(clonePath, token);
        if (head !== originMain || relation !== "equal" || dirty.length > 0) {
          return { ok: false, message: t("migrateNotAligned") };
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, message: t("migrateNotAligned") + ` ${message}` };
      }
    },
    confirm: async (kind, missingOthers) => {
      if (!interactive) {
        // A scheduled sync must not block on a modal. The adoption path is
        // non-destructive (main is already gone; only empty placeholder
        // branches are created) and proceeds on its own, while moving and
        // deleting main always waits for an interactive sync.
        return kind === "adoptHost";
      }
      const { message, proceed } = migrationConfirmModalText(kind, missingOthers, hostBranch);
      const choice = await vscode.window.showWarningMessage(message, { modal: true }, proceed);
      return choice === proceed;
    },
    reclone: async () => {
      try {
        await rememberMigration(context, repoId, hostBranch);
        await removeSyncClone(context);
        await ensureSyncClone(context, token);
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          await forgetMigration(context, repoId);
        } catch {
          // The clone error is the one the caller needs.
        }
        return { ok: false, message };
      }
    },
  });

  if (!interactive && result.status === "cancelled") {
    // Non-interactive runs never show the modal: a cancellation here is the
    // automatic decline of the destructive move-main path, not a user choice.
    // It must not block the sync — continuing on main is still correct for a
    // genuinely unmigrated legacy repository, and the migration completes at
    // the next interactive sync.
    return { status: "skipped", message: "branch migration waits for an interactive sync" };
  }

  if (result.message && (result.status === "failed" || result.status === "skipped")) {
    logger.appendLine(`[${new Date().toISOString()}] Branch migration: ${result.message}`);
  }
  if (interactive && result.notify && result.message) {
    vscode.window.showWarningMessage(result.message);
  }
  if (interactive && result.status === "failed" && result.message) {
    vscode.window.showErrorMessage(result.message);
  }
  if (result.status === "done") {
    logger.appendLine(
      `[${new Date().toISOString()}] Branch migration finished for ${repoId} on ${hostBranch}`
    );
  }
  return result;
}
