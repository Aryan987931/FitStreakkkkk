/* ==========================================================================
   FitStreak — Core Application Logic
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "fitstreak_state_v1";
  const COACH_SEEN_KEY = "fitstreak_coach_seen_v1";

  // --------------------------------------------------------------------------
  // Date & Week Helpers
  // --------------------------------------------------------------------------
  function toLocalDateStr(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function getWeekBounds(referenceDateStr = toLocalDateStr()) {
    const [y, m, d] = referenceDateStr.split("-").map(Number);
    const ref = new Date(y, m - 1, d);
    const day = ref.getDay(); // 0 = Sun, 1 = Mon...
    const diffToMonday = day === 0 ? -6 : 1 - day;
    const monday = new Date(ref);
    monday.setDate(ref.getDate() + diffToMonday);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    return {
      start: toLocalDateStr(monday),
      end: toLocalDateStr(sunday),
      key: toLocalDateStr(monday),
    };
  }

  function formatPrettyDate(dateStr) {
    if (!dateStr) return "—";
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  function uid() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  // --------------------------------------------------------------------------
  // State Management
  // --------------------------------------------------------------------------
  const defaultState = {
    xp: 0,
    activities: [],
    history: [],
    memories: [],
    lastActivityUpdateDate: null,
  };

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(defaultState);
      const parsed = JSON.parse(raw);
      return {
        xp: Number(parsed.xp) || 0,
        activities: Array.isArray(parsed.activities) ? parsed.activities : [],
        history: Array.isArray(parsed.history) ? parsed.history : [],
        memories: Array.isArray(parsed.memories) ? parsed.memories : [],
        lastActivityUpdateDate: parsed.lastActivityUpdateDate || null,
      };
    } catch {
      return structuredClone(defaultState);
    }
  }

  let state = loadState();
  let currentSection = "add-activity";
  let pendingMemoryImageData = null;
  let activeViewingMemoryId = null;
  let inactivityTimerId = null;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      showToast("Storage limit reached — try a smaller memory image.", true);
      console.error("Failed to save state:", err);
    }
  }

  // --------------------------------------------------------------------------
  // XP, Level & Progress Computations
  // --------------------------------------------------------------------------
  function getLevelInfo(xp = state.xp) {
    const level = Math.floor(xp / 10) + 1;
    const xpIntoLevel = xp % 10;
    const xpToNext = 10 - xpIntoLevel;
    const progressPct = (xpIntoLevel / 10) * 100;
    return { level, xp, xpIntoLevel, xpToNext, progressPct };
  }

  function getTodayMins(activity, today = toLocalDateStr()) {
    return Number((activity.dailyLogs && activity.dailyLogs[today]) || 0);
  }

  function getWeeklyMins(activity, today = toLocalDateStr()) {
    const { start, end } = getWeekBounds(today);
    const logs = activity.dailyLogs || {};
    let sum = 0;
    for (const [dateStr, mins] of Object.entries(logs)) {
      if (dateStr >= start && dateStr <= end) {
        sum += Number(mins) || 0;
      }
    }
    return sum;
  }

  function getTotalWeeklyPendingMins() {
    const today = toLocalDateStr();
    return state.activities.reduce((acc, act) => {
      const weeklyDone = getWeeklyMins(act, today);
      const pending = Math.max(0, Number(act.weeklyGoal) - weeklyDone);
      return acc + pending;
    }, 0);
  }

  function getFavTask() {
    const today = toLocalDateStr();
    let best = null;

    for (const act of state.activities) {
      const logs = Object.values(act.dailyLogs || {}).map(Number).filter((n) => n > 0);
      if (logs.length === 0) continue;

      const avgDailyRatio =
        logs.reduce((sum, m) => sum + m / Math.max(1, act.dailyGoal), 0) / logs.length;
      const weeklyRatio = getWeeklyMins(act, today) / Math.max(1, act.weeklyGoal);
      const goalsHit = logs.filter((m) => m >= act.dailyGoal).length;
      const score = avgDailyRatio * 60 + Math.min(weeklyRatio, 1.5) * 40 + goalsHit * 12;

      if (!best || score > best.score) {
        best = {
          activity: act,
          score,
          efficiencyPct: Math.round(avgDailyRatio * 100),
          goalsHit,
        };
      }
    }
    return best;
  }

  function evaluateBadges() {
    const today = toLocalDateStr();
    const { level } = getLevelInfo();

    const anyDailyGoalHit = state.activities.some((a) =>
      Object.values(a.dailyLogs || {}).some((m) => m >= a.dailyGoal)
    );
    const anyWeeklyGoalHit = state.activities.some(
      (a) => getWeeklyMins(a, today) >= a.weeklyGoal
    );
    const anyExtraMins = state.activities.some(
      (a) => getWeeklyMins(a, today) > a.weeklyGoal
    );
    const distinctLoggedDays = new Set(
      state.activities.flatMap((a) =>
        Object.entries(a.dailyLogs || {})
          .filter(([, mins]) => mins > 0)
          .map(([d]) => d)
      )
    ).size;

    return [
      {
        id: "first-spark",
        icon: "✦",
        name: "First Spark",
        desc: "Add your first activity",
        unlocked: state.activities.length >= 1,
      },
      {
        id: "daily-crusher",
        icon: "⚡",
        name: "Daily Crusher",
        desc: "Complete a daily goal (+2 XP)",
        unlocked: anyDailyGoalHit,
      },
      {
        id: "weekly-champ",
        icon: "🏆",
        name: "Weekly Champion",
        desc: "Complete a weekly goal (+5 XP)",
        unlocked: anyWeeklyGoalHit,
      },
      {
        id: "overachiever",
        icon: "🔥",
        name: "Extra Mile",
        desc: "Log Extra mins past a weekly goal",
        unlocked: anyExtraMins,
      },
      {
        id: "level-two",
        icon: "♛",
        name: "Level 2 Ascendant",
        desc: "Reach 10 XP (Level 2+)",
        unlocked: level >= 2,
      },
      {
        id: "memory-keeper",
        icon: "📸",
        name: "Memory Keeper",
        desc: "Save a Favourite Memory",
        unlocked: state.memories.length >= 1,
      },
      {
        id: "streak-master",
        icon: "💎",
        name: "Consistency Gem",
        desc: "Log activities on 3+ days",
        unlocked: distinctLoggedDays >= 3,
      },
    ];
  }

  // --------------------------------------------------------------------------
  // DOM References
  // --------------------------------------------------------------------------
  const dom = {
    sections: document.querySelectorAll(".app-section"),
    desktopNavItems: document.querySelectorAll("#main-nav .nav-item"),
    mobileNavItems: document.querySelectorAll("#mobile-nav .mobile-nav-item"),

    // XP Header & Mobile
    headerLevelBadge: document.getElementById("header-level-badge"),
    headerXpText: document.getElementById("header-xp-text"),
    headerXpFill: document.getElementById("header-xp-fill"),
    headerXpNext: document.getElementById("header-xp-next"),
    mobileLevelChip: document.getElementById("mobile-level-chip"),

    // Section 1
    addForm: document.getElementById("add-activity-form"),
    actName: document.getElementById("act-name"),
    actDailyGoal: document.getElementById("act-daily-goal"),
    actWeeklyGoal: document.getElementById("act-weekly-goal"),
    actDate: document.getElementById("act-date"),
    actDesc: document.getElementById("act-description"),
    presetChips: document.querySelectorAll(".preset-chip"),

    // Section 2
    dailySearchInput: document.getElementById("daily-search-input"),
    dailyGrid: document.getElementById("daily-activities-grid"),
    todayDateLabel: document.getElementById("today-date-label"),
    todayTotalMins: document.getElementById("today-total-mins"),
    todayGoalsHit: document.getElementById("today-goals-hit"),

    // Section 3
    weeklyGrid: document.getElementById("weekly-goals-grid"),
    weekRangePill: document.getElementById("week-range-pill"),

    // Section 4
    dashLevel: document.getElementById("dash-level"),
    dashXp: document.getElementById("dash-xp"),
    dashXpFill: document.getElementById("dash-xp-fill"),
    dashXpFoot: document.getElementById("dash-xp-foot"),
    dashFavTask: document.getElementById("dash-fav-task"),
    dashFavMeta: document.getElementById("dash-fav-meta"),
    dashTotalMins: document.getElementById("dash-total-mins"),
    dashTotalSessions: document.getElementById("dash-total-sessions"),
    badgesGrid: document.getElementById("badges-grid"),
    badgesCountPill: document.getElementById("badges-count-pill"),
    memoriesList: document.getElementById("memories-list"),
    addMemoryBtn: document.getElementById("add-memory-btn"),
    viewHistoryBtn: document.getElementById("view-history-btn"),

    // Update Modal
    updateModal: document.getElementById("update-modal"),
    updateForm: document.getElementById("update-activity-form"),
    updateId: document.getElementById("update-activity-id"),
    updateTitle: document.getElementById("update-modal-title"),
    updateDailyRatio: document.getElementById("update-daily-ratio"),
    updateWeeklyRatio: document.getElementById("update-weekly-ratio"),
    updateTimeInput: document.getElementById("update-time-input"),
    updateDescText: document.getElementById("update-description-text"),
    extraMinsBox: document.getElementById("extra-mins-box"),
    extraMinsValue: document.getElementById("extra-mins-value"),

    // Edit Modal
    editModal: document.getElementById("edit-modal"),
    editForm: document.getElementById("edit-activity-form"),
    editId: document.getElementById("edit-activity-id"),
    editName: document.getElementById("edit-name"),
    editDailyGoal: document.getElementById("edit-daily-goal"),
    editWeeklyGoal: document.getElementById("edit-weekly-goal"),
    editDate: document.getElementById("edit-date"),
    editDesc: document.getElementById("edit-description"),
    deleteActivityBtn: document.getElementById("delete-activity-btn"),

    // Memory Modals
    memoryModal: document.getElementById("memory-modal"),
    addMemoryForm: document.getElementById("add-memory-form"),
    memoryNameInput: document.getElementById("memory-name-input"),
    memoryTextInput: document.getElementById("memory-text-input"),
    memoryImageInput: document.getElementById("memory-image-input"),
    memoryImagePreviewWrap: document.getElementById("memory-image-preview-wrap"),
    memoryImagePreview: document.getElementById("memory-image-preview"),
    clearMemoryImageBtn: document.getElementById("clear-memory-image"),

    viewMemoryModal: document.getElementById("view-memory-modal"),
    viewMemoryDate: document.getElementById("view-memory-date"),
    viewMemoryTitle: document.getElementById("view-memory-title"),
    viewMemoryImg: document.getElementById("view-memory-img"),
    viewMemoryText: document.getElementById("view-memory-text"),
    deleteMemoryBtn: document.getElementById("delete-memory-btn"),

    // History Modal
    historyModal: document.getElementById("history-modal"),
    historyFilterInput: document.getElementById("history-filter-input"),
    historyTimeline: document.getElementById("history-timeline"),

    // Smart Alert
    smartAlertBanner: document.getElementById("smart-alert-banner"),
    smartAlertText: document.getElementById("smart-alert-text"),
    smartAlertGo: document.getElementById("smart-alert-go"),
    smartAlertDismiss: document.getElementById("smart-alert-dismiss"),
    checkAlertBtn: document.getElementById("check-alert-btn"),
    mobileAlertBtn: document.getElementById("mobile-alert-btn"),

    // Coach
    coachOverlay: document.getElementById("coach-overlay"),
    coachSpotlight: document.getElementById("coach-spotlight"),
    coachCard: document.getElementById("coach-card"),
    coachTitle: document.getElementById("coach-step-title"),
    coachCaption: document.getElementById("coach-step-caption"),
    coachCounter: document.getElementById("coach-step-counter"),
    coachPrevBtn: document.getElementById("coach-prev-btn"),
    coachNextBtn: document.getElementById("coach-next-btn"),
    coachSkipBtn: document.getElementById("coach-skip-btn"),
    replayCoachBtn: document.getElementById("replay-coach-btn"),
    mobileCoachBtn: document.getElementById("mobile-coach-btn"),

    toastContainer: document.getElementById("toast-container"),
  };

  // --------------------------------------------------------------------------
  // Navigation & Modals
  // --------------------------------------------------------------------------
  function switchSection(sectionKey) {
    currentSection = sectionKey;

    dom.sections.forEach((sec) => {
      sec.classList.toggle("active", sec.id === `section-${sectionKey}`);
    });
    dom.desktopNavItems.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.section === sectionKey);
    });
    dom.mobileNavItems.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.section === sectionKey);
    });

    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function openModal(modalEl) {
    modalEl.classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function closeModal(modalEl) {
    modalEl.classList.add("hidden");
    const anyOpen = document.querySelector(".modal-backdrop:not(.hidden)");
    if (!anyOpen) {
      document.body.style.overflow = "";
    }
  }

  // --------------------------------------------------------------------------
  // Toasts
  // --------------------------------------------------------------------------
  function showToast(message, isLevelUp = false) {
    const toast = document.createElement("div");
    toast.className = `toast${isLevelUp ? " level-up" : ""}`;
    toast.textContent = message;
    dom.toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(8px)";
      toast.style.transition = "all 0.25s ease";
      setTimeout(() => toast.remove(), 260);
    }, 3600);
  }

  // --------------------------------------------------------------------------
  // Rendering
  // --------------------------------------------------------------------------
  function renderHeaderXP() {
    const { level, xp, xpToNext, progressPct } = getLevelInfo();
    dom.headerLevelBadge.textContent = `LVL ${level}`;
    dom.headerXpText.textContent = `${xp} XP`;
    dom.headerXpFill.style.width = `${progressPct}%`;
    dom.headerXpNext.textContent = `${xpToNext} XP to Level ${level + 1}`;
    dom.mobileLevelChip.textContent = `LVL ${level} · ${xp} XP`;
  }

  function renderDailyTracker() {
    const today = toLocalDateStr();
    const query = dom.dailySearchInput.value.trim().toLowerCase();
    dom.todayDateLabel.textContent = formatPrettyDate(today);

    const totalToday = state.activities.reduce(
      (sum, act) => sum + getTodayMins(act, today),
      0
    );
    const goalsHit = state.activities.filter(
      (act) => getTodayMins(act, today) >= act.dailyGoal
    ).length;

    dom.todayTotalMins.textContent = `${totalToday} mins`;
    dom.todayGoalsHit.textContent = `${goalsHit} / ${state.activities.length}`;

    const filtered = state.activities.filter((act) =>
      act.name.toLowerCase().includes(query)
    );

    if (state.activities.length === 0) {
      dom.dailyGrid.innerHTML = `
        <div class="luxury-card empty-state">
          <span class="empty-emoji">✦</span>
          <h3>No activities yet</h3>
          <p>Start in <strong>Add new Activity</strong> to create your first habit and begin earning XP.</p>
          <button type="button" class="btn btn-gold" data-jump-add="true">Add new Activity</button>
        </div>
      `;
      const jumpBtn = dom.dailyGrid.querySelector("[data-jump-add]");
      if (jumpBtn) {
        jumpBtn.addEventListener("click", () => switchSection("add-activity"));
      }
      return;
    }

    if (filtered.length === 0) {
      dom.dailyGrid.innerHTML = `
        <div class="luxury-card empty-state">
          <span class="empty-emoji">🔍</span>
          <h3>No matching activities</h3>
          <p>No activity matched "<strong>${escapeHtml(query)}</strong>". Try another search term.</p>
        </div>
      `;
      return;
    }

    dom.dailyGrid.innerHTML = filtered
      .map((act) => {
        const todayMins = getTodayMins(act, today);
        const weeklyMins = getWeeklyMins(act, today);
        const dailyPct = Math.min(100, Math.round((todayMins / Math.max(1, act.dailyGoal)) * 100));
        const weeklyPct = Math.min(100, Math.round((weeklyMins / Math.max(1, act.weeklyGoal)) * 100));
        const extraMins = Math.max(0, weeklyMins - act.weeklyGoal);

        return `
          <article class="luxury-card activity-card">
            <div class="activity-card-top">
              <h3 class="activity-name">${escapeHtml(act.name)}</h3>
              <span class="activity-date-pill">${escapeHtml(act.date || today)}</span>
            </div>
            <p class="activity-desc">${escapeHtml(act.description || "No description provided.")}</p>

            <div class="progress-block">
              <div class="progress-meta">
                <span>Daily Goal</span>
                <strong>${todayMins} / ${act.dailyGoal} mins (${dailyPct}%)</strong>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width: ${dailyPct}%"></div>
              </div>
            </div>

            <div class="progress-block">
              <div class="progress-meta">
                <span>Weekly Goal</span>
                <strong>${weeklyMins} / ${act.weeklyGoal} mins (${weeklyPct}%)</strong>
              </div>
              <div class="progress-track">
                <div class="progress-fill weekly" style="width: ${weeklyPct}%"></div>
              </div>
            </div>

            <div class="activity-badges-row">
              ${todayMins >= act.dailyGoal ? `<span class="status-chip">✓ Daily Hit (+2 XP)</span>` : ""}
              ${weeklyMins >= act.weeklyGoal ? `<span class="status-chip">★ Weekly Hit (+5 XP)</span>` : ""}
              ${extraMins > 0 ? `<span class="status-chip extra">🔥 +${extraMins} Extra mins</span>` : ""}
            </div>

            <div class="activity-card-actions">
              <button type="button" class="btn btn-gold btn-sm" data-action="update" data-id="${act.id}">Update</button>
              <button type="button" class="btn btn-outline btn-sm" data-action="edit" data-id="${act.id}">Edit</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderWeeklyGoals() {
    const today = toLocalDateStr();
    const { start, end } = getWeekBounds(today);
    dom.weekRangePill.textContent = `${formatPrettyDate(start)} — ${formatPrettyDate(end)}`;

    if (state.activities.length === 0) {
      dom.weeklyGrid.innerHTML = `
        <div class="luxury-card empty-state">
          <span class="empty-emoji">◎</span>
          <h3>Weekly rings await</h3>
          <p>Add an activity and log minutes in <strong>Daily tracker</strong> to see circular progress rings animate.</p>
        </div>
      `;
      return;
    }

    const radius = 62;
    const circumference = 2 * Math.PI * radius;

    dom.weeklyGrid.innerHTML = state.activities
      .map((act, idx) => {
        const weeklyMins = getWeeklyMins(act, today);
        const pct = Math.min(100, Math.round((weeklyMins / Math.max(1, act.weeklyGoal)) * 100));
        const offset = circumference - (pct / 100) * circumference;
        const extraMins = Math.max(0, weeklyMins - act.weeklyGoal);
        const gradId = `ringGrad-${idx}`;

        return `
          <article class="luxury-card weekly-ring-card">
            <div class="ring-wrap">
              <svg class="ring-svg" viewBox="0 0 152 152" aria-hidden="true">
                <defs>
                  <linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stop-color="#fce29a" />
                    <stop offset="55%" stop-color="#34d399" />
                    <stop offset="100%" stop-color="#38bdf8" />
                  </linearGradient>
                </defs>
                <circle class="ring-bg" cx="76" cy="76" r="${radius}" />
                <circle
                  class="ring-progress"
                  cx="76"
                  cy="76"
                  r="${radius}"
                  stroke="url(#${gradId})"
                  stroke-dasharray="${circumference}"
                  stroke-dashoffset="${offset}"
                />
              </svg>
              <div class="ring-center">
                <span class="ring-percent">${pct}%</span>
                <span class="ring-sub">Weekly</span>
              </div>
            </div>

            <h3 class="weekly-card-title">${escapeHtml(act.name)}</h3>
            <div class="weekly-card-stats">${weeklyMins} / ${act.weeklyGoal} mins</div>
            ${
              extraMins > 0
                ? `<span class="status-chip extra">🔥 ${extraMins} Extra mins</span>`
                : `<span class="activity-date-pill">${Math.max(0, act.weeklyGoal - weeklyMins)} mins left</span>`
            }
          </article>
        `;
      })
      .join("");
  }

  function renderDashboard() {
    const { level, xp, xpToNext, progressPct } = getLevelInfo();
    dom.dashLevel.textContent = `Level ${level}`;
    dom.dashXp.textContent = `${xp} XP`;
    dom.dashXpFill.style.width = `${progressPct}%`;
    dom.dashXpFoot.textContent = `${xpToNext} XP to reach Level ${level + 1}`;

    // Fav task
    const fav = getFavTask();
    if (fav) {
      dom.dashFavTask.textContent = fav.activity.name;
      dom.dashFavMeta.textContent = `${fav.efficiencyPct}% avg goal efficiency · ${fav.goalsHit} daily goals hit`;
    } else {
      dom.dashFavTask.textContent = "No activity logged yet";
      dom.dashFavMeta.textContent = "Log progress in Daily tracker to crown your fastest task";
    }

    // Total mins & sessions
    const totalMins = state.activities.reduce((sum, act) => {
      const actSum = Object.values(act.dailyLogs || {}).reduce((s, n) => s + (Number(n) || 0), 0);
      return sum + actSum;
    }, 0);
    const logSessions = state.history.filter((h) => h.minsAdded > 0).length;
    dom.dashTotalMins.textContent = `${totalMins} mins`;
    dom.dashTotalSessions.textContent = `${logSessions} logged sessions from Day 1`;

    // Badges
    const badges = evaluateBadges();
    const unlockedCount = badges.filter((b) => b.unlocked).length;
    dom.badgesCountPill.textContent = `${unlockedCount} / ${badges.length} Unlocked`;
    dom.badgesGrid.innerHTML = badges
      .map(
        (b) => `
        <div class="badge-tile ${b.unlocked ? "unlocked" : ""}">
          <span class="badge-icon">${b.icon}</span>
          <span class="badge-name">${escapeHtml(b.name)}</span>
          <span class="badge-desc">${escapeHtml(b.desc)}</span>
        </div>
      `
      )
      .join("");

    // Memories
    if (state.memories.length === 0) {
      dom.memoriesList.innerHTML = `
        <div class="empty-memories">
          No memories saved yet. Click <strong>Add memory</strong> to preserve your favourite moments.
        </div>
      `;
    } else {
      dom.memoriesList.innerHTML = state.memories
        .slice()
        .reverse()
        .map(
          (mem) => `
          <button type="button" class="memory-chip-btn" data-memory-id="${mem.id}">
            <span class="memory-chip-left">
              <span>${mem.imageData ? "🖼️" : "✨"}</span>
              <span class="memory-chip-title">${escapeHtml(mem.name)}</span>
            </span>
            <span class="memory-chip-date">${escapeHtml(mem.date)}</span>
          </button>
        `
        )
        .join("");
    }
  }

  function renderHistoryTimeline() {
    const filter = dom.historyFilterInput.value.trim().toLowerCase();
    const items = state.history
      .slice()
      .reverse()
      .filter((entry) => {
        if (!filter) return true;
        return (
          entry.activityName.toLowerCase().includes(filter) ||
          entry.date.toLowerCase().includes(filter) ||
          (entry.note || "").toLowerCase().includes(filter)
        );
      });

    if (items.length === 0) {
      dom.historyTimeline.innerHTML = `
        <div class="empty-memories">No history entries found yet from Day 1.</div>
      `;
      return;
    }

    dom.historyTimeline.innerHTML = items
      .map(
        (entry) => `
        <div class="history-item">
          <div class="history-item-main">
            <strong>${escapeHtml(entry.activityName)}</strong>
            <span>${escapeHtml(entry.note || (entry.minsAdded > 0 ? `Logged ${entry.minsAdded} mins` : "Activity created"))}</span>
          </div>
          <div class="history-item-meta">
            <span class="history-date">${escapeHtml(entry.date)}</span>
            ${entry.xpEarned > 0 ? `<span class="history-xp">+${entry.xpEarned} XP</span>` : ""}
          </div>
        </div>
      `
      )
      .join("");
  }

  function renderAll() {
    renderHeaderXP();
    renderDailyTracker();
    renderWeeklyGoals();
    renderDashboard();
  }

  // --------------------------------------------------------------------------
  // Smart Alert System
  // --------------------------------------------------------------------------
  function checkSmartAlert({ forceShow = false } = {}) {
    const today = toLocalDateStr();
    const pendingMins = getTotalWeeklyPendingMins();
    const hasActivities = state.activities.length > 0;
    const updatedToday = state.lastActivityUpdateDate === today;

    if (!hasActivities) {
      if (forceShow) {
        showToast("Add an activity first so Smart Alert can track your pending goals!");
      }
      dom.smartAlertBanner.classList.add("hidden");
      return;
    }

    if (pendingMins > 0 && (!updatedToday || forceShow)) {
      dom.smartAlertText.textContent = `Your Still Sleeping? Your Goals Are Pending by ${pendingMins} mins, Wakee uppp`;
      dom.smartAlertBanner.classList.remove("hidden");
    } else {
      dom.smartAlertBanner.classList.add("hidden");
      if (forceShow && pendingMins === 0) {
        showToast("All weekly goals are complete — zero pending minutes! 🎉");
      }
    }
  }

  function resetInactivitySmartAlert() {
    if (inactivityTimerId) clearTimeout(inactivityTimerId);
    // If user leaves the page open for 90s without updating any activity and has pending goals, wake them up!
    inactivityTimerId = setTimeout(() => {
      const pendingMins = getTotalWeeklyPendingMins();
      if (state.activities.length > 0 && pendingMins > 0) {
        dom.smartAlertText.textContent = `Your Still Sleeping? Your Goals Are Pending by ${pendingMins} mins, Wakee uppp`;
        dom.smartAlertBanner.classList.remove("hidden");
      }
    }, 90000);
  }

  // --------------------------------------------------------------------------
  // Activity Actions (Add, Update + XP, Edit, Delete)
  // --------------------------------------------------------------------------
  function handleAddActivity(e) {
    e.preventDefault();
    const name = dom.actName.value.trim();
    const dailyGoal = Number(dom.actDailyGoal.value);
    const weeklyGoal = Number(dom.actWeeklyGoal.value);
    const date = dom.actDate.value || toLocalDateStr();
    const description = dom.actDesc.value.trim();

    if (!name || dailyGoal <= 0 || weeklyGoal <= 0) {
      showToast("Please fill in Activity Name, Daily Goal, and Weekly Goal.");
      return;
    }

    const newAct = {
      id: uid(),
      name,
      dailyGoal,
      weeklyGoal,
      date,
      description,
      createdAt: new Date().toISOString(),
      dailyLogs: {},
      dailyXpAwarded: {},
      weeklyXpAwarded: {},
    };

    state.activities.push(newAct);
    state.history.push({
      id: uid(),
      date,
      timestamp: new Date().toISOString(),
      activityId: newAct.id,
      activityName: newAct.name,
      minsAdded: 0,
      xpEarned: 0,
      note: `Created activity (Daily: ${dailyGoal}m, Weekly: ${weeklyGoal}m)`,
    });

    saveState();
    renderAll();
    dom.addForm.reset();
    dom.actDate.value = toLocalDateStr();
    showToast(`Added "${name}" to Daily tracker!`);
    switchSection("daily-tracker");
  }

  function openUpdateModal(activityId) {
    const act = state.activities.find((a) => a.id === activityId);
    if (!act) return;

    const today = toLocalDateStr();
    const todayMins = getTodayMins(act, today);
    const weeklyMins = getWeeklyMins(act, today);

    dom.updateId.value = act.id;
    dom.updateTitle.textContent = act.name;
    dom.updateDailyRatio.textContent = `${act.dailyGoal} / ${todayMins} mins`;
    dom.updateWeeklyRatio.textContent = `${weeklyMins} / ${act.weeklyGoal} mins`;
    dom.updateDescText.textContent = act.description || "No description provided.";
    dom.updateTimeInput.value = "";

    // Extra mins ONLY visible when user has completed their weekly goal
    if (weeklyMins >= act.weeklyGoal) {
      const extraMins = weeklyMins - act.weeklyGoal;
      dom.extraMinsBox.classList.remove("hidden");
      dom.extraMinsValue.textContent = `${extraMins} mins`;
    } else {
      dom.extraMinsBox.classList.add("hidden");
      dom.extraMinsValue.textContent = "0 mins";
    }

    openModal(dom.updateModal);
    setTimeout(() => dom.updateTimeInput.focus(), 80);
  }

  function handleUpdateActivity(e) {
    e.preventDefault();
    const id = dom.updateId.value;
    const mins = Number(dom.updateTimeInput.value);
    const act = state.activities.find((a) => a.id === id);

    if (!act || !Number.isFinite(mins) || mins <= 0) {
      showToast("Please enter valid minutes greater than 0.");
      return;
    }

    const today = toLocalDateStr();
    const week = getWeekBounds(today);
    const prevLevel = getLevelInfo(state.xp).level;

    if (!act.dailyLogs) act.dailyLogs = {};
    if (!act.dailyXpAwarded) act.dailyXpAwarded = {};
    if (!act.weeklyXpAwarded) act.weeklyXpAwarded = {};

    act.dailyLogs[today] = (Number(act.dailyLogs[today]) || 0) + mins;
    state.lastActivityUpdateDate = today;

    const todayTotal = getTodayMins(act, today);
    const weeklyTotal = getWeeklyMins(act, today);
    let xpGained = 0;
    const notes = [`Logged +${mins} mins (Today: ${todayTotal}/${act.dailyGoal}m, Week: ${weeklyTotal}/${act.weeklyGoal}m)`];

    // +2 XP for completing daily goal
    if (todayTotal >= act.dailyGoal && !act.dailyXpAwarded[today]) {
      act.dailyXpAwarded[today] = true;
      xpGained += 2;
      notes.push("Daily goal completed (+2 XP)");
    }

    // +5 XP for completing weekly goal
    if (weeklyTotal >= act.weeklyGoal && !act.weeklyXpAwarded[week.key]) {
      act.weeklyXpAwarded[week.key] = true;
      xpGained += 5;
      notes.push("Weekly goal completed (+5 XP)");
    }

    if (weeklyTotal > act.weeklyGoal) {
      notes.push(`Extra mins: ${weeklyTotal - act.weeklyGoal}m`);
    }

    state.xp += xpGained;

    state.history.push({
      id: uid(),
      date: today,
      timestamp: new Date().toISOString(),
      activityId: act.id,
      activityName: act.name,
      minsAdded: mins,
      xpEarned: xpGained,
      note: notes.join(" · "),
    });

    const newLevel = getLevelInfo(state.xp).level;

    saveState();
    renderAll();
    dom.smartAlertBanner.classList.add("hidden");
    resetInactivitySmartAlert();
    closeModal(dom.updateModal);

    if (newLevel > prevLevel) {
      showToast(`♛ LEVEL UP! You reached Level ${newLevel} (${state.xp} XP)!`, true);
    } else if (xpGained > 0) {
      showToast(`Updated "${act.name}" (+${mins}m) & earned +${xpGained} XP!`);
    } else if (weeklyTotal >= act.weeklyGoal) {
      showToast(`🔥 +${mins} mins added! Extra mins total: ${weeklyTotal - act.weeklyGoal}m`);
    } else {
      showToast(`Logged +${mins} mins for "${act.name}"!`);
    }
  }

  function openEditModal(activityId) {
    const act = state.activities.find((a) => a.id === activityId);
    if (!act) return;

    dom.editId.value = act.id;
    dom.editName.value = act.name;
    dom.editDailyGoal.value = act.dailyGoal;
    dom.editWeeklyGoal.value = act.weeklyGoal;
    dom.editDate.value = act.date || toLocalDateStr();
    dom.editDesc.value = act.description || "";

    openModal(dom.editModal);
  }

  function handleEditActivity(e) {
    e.preventDefault();
    const id = dom.editId.value;
    const act = state.activities.find((a) => a.id === id);
    if (!act) return;

    const name = dom.editName.value.trim();
    const dailyGoal = Number(dom.editDailyGoal.value);
    const weeklyGoal = Number(dom.editWeeklyGoal.value);
    const date = dom.editDate.value || toLocalDateStr();
    const description = dom.editDesc.value.trim();

    if (!name || dailyGoal <= 0 || weeklyGoal <= 0) {
      showToast("Please enter valid activity details.");
      return;
    }

    act.name = name;
    act.dailyGoal = dailyGoal;
    act.weeklyGoal = weeklyGoal;
    act.date = date;
    act.description = description;

    saveState();
    renderAll();
    closeModal(dom.editModal);
    showToast(`Saved changes to "${name}".`);
  }

  function handleDeleteActivity() {
    const id = dom.editId.value;
    const act = state.activities.find((a) => a.id === id);
    if (!act) return;

    state.activities = state.activities.filter((a) => a.id !== id);
    saveState();
    renderAll();
    closeModal(dom.editModal);
    showToast(`Removed "${act.name}".`);
  }

  // --------------------------------------------------------------------------
  // Favourite Memories
  // --------------------------------------------------------------------------
  function compressImageToDataURL(file, maxDim = 820) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL("image/jpeg", 0.8));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function handleMemoryImageSelect(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      pendingMemoryImageData = await compressImageToDataURL(file);
      dom.memoryImagePreview.src = pendingMemoryImageData;
      dom.memoryImagePreviewWrap.classList.remove("hidden");
    } catch {
      showToast("Could not load that image file.");
    }
  }

  function clearPendingMemoryImage() {
    pendingMemoryImageData = null;
    dom.memoryImageInput.value = "";
    dom.memoryImagePreview.src = "";
    dom.memoryImagePreviewWrap.classList.add("hidden");
  }

  function handleSaveMemory(e) {
    e.preventDefault();
    const name = dom.memoryNameInput.value.trim();
    const text = dom.memoryTextInput.value.trim();

    if (!name) {
      showToast("Please enter a Memory Name.");
      return;
    }
    if (!text && !pendingMemoryImageData) {
      showToast("Write a memory or attach an image to save.");
      return;
    }

    state.memories.push({
      id: uid(),
      name,
      text,
      imageData: pendingMemoryImageData,
      date: toLocalDateStr(),
    });

    saveState();
    renderDashboard();
    dom.addMemoryForm.reset();
    clearPendingMemoryImage();
    closeModal(dom.memoryModal);
    showToast(`Saved memory "${name}" to your DashBoard!`);
  }

  function openViewMemory(memoryId) {
    const mem = state.memories.find((m) => m.id === memoryId);
    if (!mem) return;
    activeViewingMemoryId = mem.id;
    dom.viewMemoryDate.textContent = formatPrettyDate(mem.date);
    dom.viewMemoryTitle.textContent = mem.name;
    dom.viewMemoryText.textContent = mem.text || "";

    if (mem.imageData) {
      dom.viewMemoryImg.src = mem.imageData;
      dom.viewMemoryImg.classList.remove("hidden");
    } else {
      dom.viewMemoryImg.src = "";
      dom.viewMemoryImg.classList.add("hidden");
    }

    openModal(dom.viewMemoryModal);
  }

  function handleDeleteMemory() {
    if (!activeViewingMemoryId) return;
    state.memories = state.memories.filter((m) => m.id !== activeViewingMemoryId);
    activeViewingMemoryId = null;
    saveState();
    renderDashboard();
    closeModal(dom.viewMemoryModal);
    showToast("Memory deleted.");
  }

  // --------------------------------------------------------------------------
  // Coach Intro Guide (🐱)
  // --------------------------------------------------------------------------
  const coachSteps = [
    {
      section: "add-activity",
      selector: ".brand",
      mobileSelector: ".brand-compact",
      title: "Meow! I'm Coach 🐱",
      caption:
        "Welcome to FitStreak! I'll guide you through all 4 luxury sections and show you how to earn XP, level up, and crush every weekly goal.",
    },
    {
      section: "add-activity",
      selector: "#add-activity-form",
      title: "1. Add new Activity",
      caption:
        "Create any habit or workout here with its Name, Daily Goal, Weekly Goal, Date, and Description — or tap a Quick Luxury Preset to start fast!",
    },
    {
      section: "daily-tracker",
      selector: "#section-daily-tracker .section-header",
      title: "2. Daily tracker & Search",
      caption:
        "All your activities live here! Use the search bar to find any activity by name, click Update to log today's minutes (and unlock Extra mins once your weekly goal is met), or Edit any activity anytime.",
    },
    {
      section: "weekly-goals",
      selector: "#section-weekly-goals .section-header",
      title: "3. Weekly Goals Rings",
      caption:
        "Every minute you log in Daily tracker automatically fills these luxury circular progress rings toward your weekly target!",
    },
    {
      section: "dashboard",
      selector: ".dashboard-kpi-grid",
      title: "4. DashBoard, XP & Fav Task",
      caption:
        "Track your Level (2 XP per daily goal, 5 XP per weekly goal, 10 XP = Level Up!) and see your Fav Task — the activity you crush with the highest speed and efficiency.",
    },
    {
      section: "dashboard",
      selector: "#memory-panel",
      title: "Badges, History & Favourite Memory",
      caption:
        "Collect luxury Badges, click View History to inspect your journey from Day 1 with dates, and save Favourite Memories with text or photos right onto your DashBoard!",
    },
    {
      section: "add-activity",
      selector: "#check-alert-btn",
      mobileSelector: "#mobile-alert-btn",
      title: "Smart Alert System 🔔",
      caption:
        "If you haven't updated your activities, Smart Alert wakes you up with the exact minutes remaining on your weekly goals. You're all set — let's build your streak! 🐱✨",
    },
  ];

  let coachIndex = 0;

  function positionCoachStep(step) {
    const isMobile = window.innerWidth <= 768;
    const selector = isMobile && step.mobileSelector ? step.mobileSelector : step.selector;
    const target = document.querySelector(selector);

    if (!target) {
      dom.coachSpotlight.style.opacity = "0";
      return;
    }

    target.scrollIntoView({ behavior: "smooth", block: "center" });

    setTimeout(() => {
      const rect = target.getBoundingClientRect();
      const pad = 8;
      dom.coachSpotlight.style.opacity = "1";
      dom.coachSpotlight.style.top = `${Math.max(8, rect.top - pad)}px`;
      dom.coachSpotlight.style.left = `${Math.max(8, rect.left - pad)}px`;
      dom.coachSpotlight.style.width = `${Math.min(window.innerWidth - 16, rect.width + pad * 2)}px`;
      dom.coachSpotlight.style.height = `${Math.min(window.innerHeight - 16, rect.height + pad * 2)}px`;

      const cardW = Math.min(400, window.innerWidth - 28);
      const cardH = dom.coachCard.offsetHeight || 220;
      let top = rect.bottom + 18;
      if (top + cardH > window.innerHeight - 16) {
        top = Math.max(16, rect.top - cardH - 18);
      }
      if (top + cardH > window.innerHeight - 16) {
        top = Math.max(16, (window.innerHeight - cardH) / 2);
      }
      let left = rect.left;
      if (left + cardW > window.innerWidth - 14) {
        left = window.innerWidth - cardW - 14;
      }
      left = Math.max(14, left);

      dom.coachCard.style.top = `${top}px`;
      dom.coachCard.style.left = `${left}px`;
    }, 180);
  }

  function renderCoachStep() {
    const step = coachSteps[coachIndex];
    switchSection(step.section);
    dom.coachTitle.textContent = step.title;
    dom.coachCaption.textContent = step.caption;
    dom.coachCounter.textContent = `${coachIndex + 1} / ${coachSteps.length}`;
    dom.coachPrevBtn.disabled = coachIndex === 0;
    dom.coachPrevBtn.style.opacity = coachIndex === 0 ? "0.4" : "1";
    dom.coachNextBtn.textContent =
      coachIndex === coachSteps.length - 1 ? "Finish ✨" : "Next →";

    positionCoachStep(step);
  }

  function startCoachTour() {
    coachIndex = 0;
    dom.coachOverlay.classList.remove("hidden");
    renderCoachStep();
  }

  function endCoachTour() {
    dom.coachOverlay.classList.add("hidden");
    localStorage.setItem(COACH_SEEN_KEY, "1");
    switchSection("add-activity");
  }

  // --------------------------------------------------------------------------
  // Security / Escaping Helper
  // --------------------------------------------------------------------------
  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  // --------------------------------------------------------------------------
  // Event Wiring
  // --------------------------------------------------------------------------
  function initEvents() {
    // Navigation
    [...dom.desktopNavItems, ...dom.mobileNavItems].forEach((btn) => {
      btn.addEventListener("click", () => switchSection(btn.dataset.section));
    });

    // Presets in Section 1
    dom.presetChips.forEach((chip) => {
      chip.addEventListener("click", () => {
        dom.actName.value = chip.dataset.preset;
        dom.actDailyGoal.value = chip.dataset.daily;
        dom.actWeeklyGoal.value = chip.dataset.weekly;
        dom.actDesc.value = chip.dataset.desc;
        if (!dom.actDate.value) dom.actDate.value = toLocalDateStr();
        showToast(`Preset "${chip.dataset.preset}" loaded!`);
      });
    });

    // Add Activity
    dom.addForm.addEventListener("submit", handleAddActivity);

    // Search Daily Tracker
    dom.dailySearchInput.addEventListener("input", renderDailyTracker);

    // Card button delegation (Update & Edit)
    dom.dailyGrid.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "update") openUpdateModal(id);
      if (action === "edit") openEditModal(id);
    });

    // Live preview for Extra mins inside Update modal if weekly goal is already complete
    dom.updateTimeInput.addEventListener("input", () => {
      const act = state.activities.find((a) => a.id === dom.updateId.value);
      if (!act) return;
      const weeklyMins = getWeeklyMins(act);
      const entered = Math.max(0, Number(dom.updateTimeInput.value) || 0);
      const projectedWeekly = weeklyMins + entered;
      if (weeklyMins >= act.weeklyGoal) {
        dom.extraMinsBox.classList.remove("hidden");
        dom.extraMinsValue.textContent = `${projectedWeekly - act.weeklyGoal} mins`;
      }
    });

    // Update & Edit Form submissions
    dom.updateForm.addEventListener("submit", handleUpdateActivity);
    dom.editForm.addEventListener("submit", handleEditActivity);
    dom.deleteActivityBtn.addEventListener("click", handleDeleteActivity);

    // Memory actions
    dom.addMemoryBtn.addEventListener("click", () => openModal(dom.memoryModal));
    dom.memoryImageInput.addEventListener("change", handleMemoryImageSelect);
    dom.clearMemoryImageBtn.addEventListener("click", clearPendingMemoryImage);
    dom.addMemoryForm.addEventListener("submit", handleSaveMemory);

    dom.memoriesList.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-memory-id]");
      if (btn) openViewMemory(btn.dataset.memoryId);
    });
    dom.deleteMemoryBtn.addEventListener("click", handleDeleteMemory);

    // History modal
    dom.viewHistoryBtn.addEventListener("click", () => {
      dom.historyFilterInput.value = "";
      renderHistoryTimeline();
      openModal(dom.historyModal);
    });
    dom.historyFilterInput.addEventListener("input", renderHistoryTimeline);

    // Close modals via close buttons or backdrop click
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const modal = document.getElementById(btn.dataset.closeModal);
        if (modal) closeModal(modal);
      });
    });

    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeModal(backdrop);
      });
    });

    // Smart Alert buttons
    dom.smartAlertGo.addEventListener("click", () => {
      dom.smartAlertBanner.classList.add("hidden");
      switchSection("daily-tracker");
    });
    dom.smartAlertDismiss.addEventListener("click", () => {
      dom.smartAlertBanner.classList.add("hidden");
    });
    dom.checkAlertBtn.addEventListener("click", () => checkSmartAlert({ forceShow: true }));
    dom.mobileAlertBtn.addEventListener("click", () => checkSmartAlert({ forceShow: true }));

    // Coach controls
    dom.replayCoachBtn.addEventListener("click", startCoachTour);
    dom.mobileCoachBtn.addEventListener("click", startCoachTour);
    dom.coachPrevBtn.addEventListener("click", () => {
      if (coachIndex > 0) {
        coachIndex -= 1;
        renderCoachStep();
      }
    });
    dom.coachNextBtn.addEventListener("click", () => {
      if (coachIndex < coachSteps.length - 1) {
        coachIndex += 1;
        renderCoachStep();
      } else {
        endCoachTour();
      }
    });
    dom.coachSkipBtn.addEventListener("click", endCoachTour);

    window.addEventListener("resize", () => {
      if (!dom.coachOverlay.classList.contains("hidden")) {
        positionCoachStep(coachSteps[coachIndex]);
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach(closeModal);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Bootstrap
  // --------------------------------------------------------------------------
  function init() {
    dom.actDate.value = toLocalDateStr();
    initEvents();
    renderAll();

    // Launch Coach automatically on first visit
    if (!localStorage.getItem(COACH_SEEN_KEY)) {
      setTimeout(startCoachTour, 400);
    } else {
      checkSmartAlert({ forceShow: false });
    }

    resetInactivitySmartAlert();
  }

  init();
})();
