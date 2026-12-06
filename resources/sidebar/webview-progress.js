(function (CSW) {
  CSW.syncFillWidthPct = function (pct) {
    return Math.min(100, Math.max(4, pct));
  };

  CSW.setFillWidth = function (fill, pct, clampMin) {
    if (!fill) return;
    var width =
      (clampMin ? CSW.syncFillWidthPct(pct) : Math.min(100, Math.max(0, pct))) + "%";
    if (fill.style.width !== width) {
      fill.style.width = width;
    }
  };

  CSW.ensureSyncProgressCard = function (el, pct) {
    var card = el.querySelector(".progress-card");
    if (card) return card;
    el.innerHTML =
      '<div class="progress-card">' +
      '<div class="progress-phase-row">' +
      '<div class="progress-phase"></div>' +
      '<button type="button" class="progress-stop-btn" data-command="sync:cancel" title="' +
      CSW.escHtml(CSW.tr("stopSyncHint", "Cancel this run and restore local files changed during the in-flight sync")) +
      '">' +
      CSW.escHtml(CSW.tr("stopSync", "Stop")) +
      "</button></div>" +
      '<div class="progress-message"><span class="progress-message-text"></span><span class="progress-elapsed"></span></div>' +
      '<div class="progress-bar-track"><div class="progress-bar-fill" style="width:' +
      CSW.syncFillWidthPct(pct) +
      '%"></div></div>' +
      "</div>";
    return el.querySelector(".progress-card");
  };

  CSW.handleSyncProgressMessage = function (msg) {
    var syncSection = document.getElementById("sync-active-section");
    var syncEl = document.getElementById("sync-active");
    if (!syncSection || !syncEl) return;
    var sev = msg.event || {};
    if (sev.busy === false || sev.done) {
      CSW.setSyncActionsLocked(false);
    } else {
      CSW.setSyncActionsLocked(true);
    }
    if (sev.done) {
      syncSection.style.display = "none";
      syncEl.innerHTML = "";
      return;
    }
    syncSection.style.display = "";
    var opLabel =
      sev.operation === "pull"
        ? CSW.tr("pull", "Pull")
        : sev.operation === "syncNow"
          ? CSW.tr("syncNow", "Sync Now")
          : CSW.tr("push", "Push");
    var spct = typeof sev.percent === "number" ? sev.percent : 0;
    var syncCard = CSW.ensureSyncProgressCard(syncEl, spct);
    if (!syncCard) return;
    CSW.setElText(syncCard.querySelector(".progress-phase"), opLabel);
    CSW.setElText(
      syncCard.querySelector(".progress-message-text"),
      sev.message || ""
    );
    var elapsedEl = syncCard.querySelector(".progress-elapsed");
    if (elapsedEl) {
      var elapsedLabel = sev.elapsedLabel || "";
      CSW.setElText(elapsedEl, elapsedLabel);
      elapsedEl.style.display = elapsedLabel ? "" : "none";
    }
    CSW.setFillWidth(syncCard.querySelector(".progress-bar-fill"), spct, true);
  };
})(globalThis.CursorSyncSidebar = globalThis.CursorSyncSidebar || {});
