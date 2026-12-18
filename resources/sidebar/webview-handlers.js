(function (CSW) {
  CSW.updateConnectButton = function (connected) {
    var connectBtn = document.querySelector(
      ".settings-connect-btn[data-command='configure']"
    );
    if (!connectBtn) return;
    if (typeof connected !== "boolean") {
      connected =
        connectBtn.getAttribute("data-github-connected") === "true";
    } else {
      // Persist the authoritative state so a later no-argument call cannot
      // read a stale attribute (e.g. after Reset cleared the token).
      connectBtn.setAttribute(
        "data-github-connected",
        connected ? "true" : "false"
      );
    }
    connectBtn.innerHTML =
      '<span class="codicon codicon-github-alt"></span> ' +
      (connected
        ? CSW.tr("changeGithubToken", "Change token")
        : CSW.tr("connectRepository", "Connect repository"));
    connectBtn.setAttribute(
      "title",
      CSW.tr(
        "connectRepoHint",
        "Connect verifies the PAT and repo access."
      )
    );
  };

  CSW.onDocumentClick = function (ev) {
    var t = ev.target;
    var el = t && t.nodeType === 1 ? t : t && t.parentElement;
    var tabBtn = el && el.closest ? el.closest(".tab-btn[data-tab]") : null;
    if (tabBtn) {
      CSW.switchTab(tabBtn.getAttribute("data-tab"));
      return;
    }
    var cmdBtn = el && el.closest ? el.closest("[data-command]") : null;
    if (!cmdBtn) return;
    if (cmdBtn.disabled) return;
    ev.preventDefault();
    var cmd = cmdBtn.getAttribute("data-command");
    if (!cmd) return;
    if (CSW.SYNC_ACTION_COMMANDS[cmd]) {
      CSW.setSyncActionsLocked(true);
    }
    var extra = {};
    var conversationId = cmdBtn.getAttribute("data-conversation-id");
    if (conversationId) extra.conversationId = conversationId;
    var workspaceKey = cmdBtn.getAttribute("data-workspace-key");
    if (workspaceKey) extra.workspaceKey = workspaceKey;
    var projectKey = cmdBtn.getAttribute("data-project-key");
    if (projectKey) extra.projectKey = projectKey;
    var relativeSyncKey = cmdBtn.getAttribute("data-relative-sync-key");
    if (relativeSyncKey) extra.relativeSyncKey = relativeSyncKey;
    var resolution = cmdBtn.getAttribute("data-resolution");
    if (resolution) extra.resolution = resolution;
    var previewKind = cmdBtn.getAttribute("data-preview-kind");
    if (previewKind) extra.previewKind = previewKind;
    var bundlePath = cmdBtn.getAttribute("data-bundle-path");
    if (bundlePath) extra.bundlePath = bundlePath;
    var timestamp = cmdBtn.getAttribute("data-timestamp");
    if (timestamp) extra.timestamp = timestamp;
    var bulkLabel = cmdBtn.getAttribute("data-bulk-label");
    if (bulkLabel) extra.label = bulkLabel;
    if (cmd === "history:delete") {
      ev.preventDefault();
      ev.stopPropagation();
      var historyList = document.querySelector(".history-list");
      if (historyList && historyList.getAttribute("data-history-page")) {
        extra.page = Number(historyList.getAttribute("data-history-page")) || 0;
      }
      CSW.post(cmd, extra);
      return;
    }
    if (cmd === "history:prev" || cmd === "history:next") {
      var pager = document.querySelector(".history-pager");
      var list = document.querySelector(".history-list");
      var currentPage = 0;
      if (pager && pager.getAttribute("data-history-page")) {
        currentPage = Number(pager.getAttribute("data-history-page")) || 0;
      } else if (list && list.getAttribute("data-history-page")) {
        currentPage = Number(list.getAttribute("data-history-page")) || 0;
      }
      var nextPage = cmd === "history:next" ? currentPage + 1 : currentPage - 1;
      CSW.post("history:page", { page: nextPage });
      return;
    }
    if (cmd === "configure") {
      function settingValue(id) {
        var input = document.getElementById(id);
        if (!input) return undefined;
        if (input.type === "checkbox") return input.checked;
        if (input.tagName === "SELECT") return input.value;
        return input.value;
      }
      extra.destination = {
        repo: settingValue("destination.repo"),
      };
    }
    CSW.post(cmd, extra);
  };

  CSW.onDocumentChange = function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var key = el.getAttribute("data-setting-key");
    if (!key) return;
    var value =
      el.type === "checkbox"
        ? el.checked
        : el.type === "number"
          ? Number(el.value)
          : el.value;
    CSW.onSettingChange(key, value);
  };

  CSW.onWindowMessage = function (ev) {
    var msg = ev.data;
    if (!msg || !msg.type) return;

    if (msg.type === "sidebar:ready") {
      var overlay = document.getElementById("boot-overlay");
      if (!overlay) return;
      if (
        msg.bootId != null &&
        String(overlay.getAttribute("data-boot")) !== String(msg.bootId)
      ) {
        return;
      }
      overlay.classList.add("is-hidden");
      overlay.setAttribute("aria-busy", "false");
      return;
    }

    if (msg.type === "sync:update") {
      var syncPane = document.getElementById("sync-pane");
      if (syncPane && msg.html) {
        var activeBtn = document.querySelector(".tab-btn.active");
        var activeTab = activeBtn ? activeBtn.getAttribute("data-tab") : "sync-pane";
        var bulkWasOpen = false;
        var previousBulk = document.querySelector("details.unsynced-bulk");
        if (previousBulk && previousBulk.open) bulkWasOpen = true;
        syncPane.outerHTML = msg.html;
        if (bulkWasOpen) {
          var nextBulk = document.querySelector("details.unsynced-bulk");
          if (nextBulk) nextBulk.open = true;
        }
        if (activeTab !== "sync-pane") {
          var newSync = document.getElementById("sync-pane");
          if (newSync) newSync.style.display = "none";
          // Settings pane is showing: refresh ONLY the connected state via
          // a get-origin current. Full value/banner application is reserved
          // for set replies and explicit reset refreshes, so routine sync
          // updates never revert in-progress edits or erase unread errors.
          CSW.post("settings:get");
        }
        CSW.applySyncTabBadge();
        CSW.setSyncActionsLocked(CSW.syncActionsLocked);
      }
      return;
    }

    if (msg.type === "sync:progress") {
      CSW.handleSyncProgressMessage(msg);
      return;
    }

    if (msg.type === "history:update") {
      var historyBody = document.getElementById("history-section-body");
      if (historyBody && msg.html) {
        historyBody.innerHTML = msg.html;
      }
      if (msg.empty === true) {
        var historyClear = document.querySelector(".history-section-header .clear-btn");
        if (historyClear) historyClear.remove();
      }
      return;
    }

    if (msg.type === "settings:error") {
      var errText = msg.message ? String(msg.message) : CSW.tr("invalidSetting", "Invalid setting");
      if (typeof console !== "undefined" && console.warn) {
        console.warn("[ide-sync settings]", errText);
      }
      var settingsPane = document.getElementById("settings-pane");
      if (settingsPane) {
        var alertBox = settingsPane.querySelector(".settings-error");
        if (!alertBox) {
          alertBox = document.createElement("div");
          alertBox.className = "settings-error";
          settingsPane.insertBefore(alertBox, settingsPane.firstChild);
        }
        alertBox.textContent = errText;
        alertBox.setAttribute(
          "data-setting-key",
          typeof msg.key === "string" ? msg.key : ""
        );
      }
      return;
    }

    if (msg.type === "settings:current") {
      // Drop out-of-order/missing snapshots strictly: seq must be a safe
      // integer greater than the last applied one (host dispatch can race,
      // and NaN/missing seq must never poison or bypass the guard).
      var lastSeq = typeof CSW._settingsSeq === "number" ? CSW._settingsSeq : -1;
      if (!Number.isSafeInteger(msg.seq) || msg.seq <= lastSeq) return;
      CSW._settingsSeq = msg.seq;
      var vals = msg.values;
      if (!vals) return;
      // Values apply only for set/refresh origins. A plain settings:get
      // (tab switch) carries persisted values and must not revert an
      // in-progress edit or erase an unread banner behind it.
      if (msg.origin === "set" || msg.origin === "refresh") {
        Object.keys(vals).forEach(function (key) {
          var el6 = document.getElementById(key);
          if (!el6) return;
          if (el6.type === "checkbox") el6.checked = Boolean(vals[key]);
          else el6.value = vals[key];
        });
        // Banner clearing is key-correlated: a set-origin current clears
        // only the banner belonging to the key just set (key-less legacy
        // banners included); a reset refresh (key "*reset*") clears any.
        // Routine refreshes never touch banners.
        var settingsPane2 = document.getElementById("settings-pane");
        var staleAlert = settingsPane2
          ? settingsPane2.querySelector(".settings-error")
          : null;
        if (staleAlert) {
          var bannerKey = staleAlert.getAttribute("data-setting-key") || "";
          if (
            (msg.origin === "set" && (!bannerKey || bannerKey === msg.key)) ||
            (msg.origin === "refresh" && msg.key === "*reset*")
          ) {
            staleAlert.remove();
          }
        }
      }
      var connectBtn = document.querySelector(
        ".settings-connect-btn[data-command='configure']"
      );
      if (connectBtn) {
        if (typeof msg.connected === "boolean") {
          connectBtn.setAttribute(
            "data-github-connected",
            msg.connected ? "true" : "false"
          );
        }
        // connected unknown (host SecretStorage failure): keep the previous
        // attribute instead of flipping to a false "disconnected" state.
        CSW.updateConnectButton();
      }
    }
  };
})(globalThis.CursorSyncSidebar = globalThis.CursorSyncSidebar || {});
