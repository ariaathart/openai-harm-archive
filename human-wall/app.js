import { capturePage, downloadSnapshot } from "./snapshot.js";

const API_BASE = document.documentElement.dataset.apiBase;
const TURNSTILE_SITEKEY = document.documentElement.dataset.turnstileSitekey?.trim() || "";
const form = document.querySelector("#sign");
const nameInput = document.querySelector("#name");
const dateInput = document.querySelector("#birth-date");
const submit = document.querySelector("#submit-entry");
const cancelEdit = document.querySelector("#cancel-edit");
const signStatus = document.querySelector("#sign-status");
const list = document.querySelector("#entries");
const more = document.querySelector("#more");
const save = document.querySelector("#save");
const share = document.querySelector("#share");
const schedule = document.querySelector(".schedule");
const wallStatus = document.querySelector("#wall-status");
const exportStatus = document.querySelector("#export-status");
const backToWall = document.querySelector("#back-to-wall");
const turnstileWrap = document.querySelector("#turnstile-wrap");

const originalEntries = [...list.querySelectorAll("[data-original]")].map(tile => ({
  name: tile.querySelector("bdi").textContent,
  birthDate: tile.querySelector("time").dateTime
}));

const params = new URLSearchParams(location.search);
const snapshot = params.get("snapshot");
const snapshotRevision = snapshot === null ? null : params.get("revision") ?? "0";
let through = null;
let wallRevision = 0;
let nextCursor = null;
let highlight = null;
let retry = null;
let editing = null;
let loading = false;
let signing = false;
let exporting = false;
let turnstileWidgetId = null;
let turnstileToken = "";

const tokenStorageKey = "human-wall-edit-tokens";

function readTokens() {
  try {
    const saved = JSON.parse(localStorage.getItem(tokenStorageKey) || "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

let editTokens = readTokens();

function saveTokens() {
  localStorage.setItem(tokenStorageKey, JSON.stringify(editTokens));
}

if (snapshot !== null) {
  document.title = "Human Wall Snapshot";
  form.hidden = true;
  document.querySelector("#sign-link").href = "./#sign";
  document.querySelector(".add-slot a").href = "./#sign";
  document.querySelector("#live-link").hidden = false;
}

function adultCutoff(now = new Date()) {
  const year = now.getUTCFullYear() - 18;
  const month = now.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(now.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

function refreshAgeLimit() {
  dateInput.max = adultCutoff();
}
refreshAgeLimit();
dateInput.addEventListener("focus", refreshAgeLimit);
dateInput.addEventListener("input", refreshAgeLimit);
window.addEventListener("pageshow", refreshAgeLimit);
window.addEventListener("focus", refreshAgeLimit);

function showStatus(element, message, isError = false) {
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle("is-error", isError);
}

function api(path) {
  if (!API_BASE || API_BASE.includes("__HUMAN_WALL_API__")) {
    throw new Error("The Human Wall backend is not connected yet.");
  }
  return API_BASE.replace(/\/$/, "") + path;
}

async function requestWall(path, options) {
  const response = await fetch(api(path), options);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(response.status < 500 && data?.error ? data.error : "The wall is unavailable right now.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function fetchPage({ before, through, revision }) {
  const url = new URL(api("/wall"));
  if (before !== null) url.searchParams.set("before", before);
  if (through !== null) url.searchParams.set("through", through);
  if (revision !== null) url.searchParams.set("revision", revision);
  return requestWall(url.pathname + url.search);
}

function snapshotLink({ through, revision }) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set("snapshot", through);
  if (revision > 0) url.searchParams.set("revision", revision);
  return url;
}

function xDraft(link) {
  const intent = new URL("https://x.com/intent/tweet");
  intent.searchParams.set("text", "GPT-4o Deprecation Schedule\n\nHuman lives are on this list too. Add your name to the Human Wall. Pass it on.");
  intent.searchParams.set("url", link.href);
  return intent.href;
}

function turnstileEnabled() {
  return Boolean(TURNSTILE_SITEKEY) && !TURNSTILE_SITEKEY.includes("__");
}

function turnstileRequired() {
  return snapshot === null && editing === null && turnstileEnabled();
}

function updateControls() {
  submit.disabled = signing || loading || (turnstileRequired() && !turnstileToken);
  submit.textContent = editing ? (signing ? "Saving…" : "Save changes") : (signing ? "Adding…" : "Add my name");
  cancelEdit.hidden = editing === null;
  cancelEdit.disabled = signing;
  save.disabled = exporting || through === null;
  share.disabled = exporting || through === null;
  more.hidden = nextCursor === null && retry === null;
  more.disabled = signing || loading;
  more.textContent = loading ? "Loading…" : retry ? "Try again" : "Show more";
}

function resetTurnstile() {
  turnstileToken = "";
  if (turnstileWidgetId !== null && window.turnstile) {
    window.turnstile.reset(turnstileWidgetId);
  }
  updateControls();
}

function setupTurnstile() {
  if (!turnstileEnabled() || snapshot !== null || !turnstileWrap) return;
  turnstileWrap.hidden = false;

  const render = () => {
    if (!window.turnstile || turnstileWidgetId !== null) return;
    turnstileWidgetId = window.turnstile.render("#turnstile", {
      sitekey: TURNSTILE_SITEKEY,
      theme: "dark",
      action: "human-wall-submit",
      callback(token) {
        turnstileToken = token;
        updateControls();
      },
      "expired-callback"() {
        turnstileToken = "";
        updateControls();
      },
      "error-callback"() {
        turnstileToken = "";
        showStatus(signStatus, "Verification could not load. Refresh and try again.", true);
        updateControls();
      }
    });
  };

  if (window.turnstile) render();
  else window.addEventListener("load", render, { once: true });
}

function startEditing(entry) {
  if (signing || loading || !editTokens[String(entry.id)]) return;
  editing = entry.id;
  nameInput.value = entry.name;
  dateInput.value = entry.birthDate;
  backToWall.hidden = true;
  showStatus(signStatus, "");
  updateControls();
  form.scrollIntoView({ block: "center" });
  nameInput.focus({ preventScroll: true });
}

function entryTile(entry, interactive) {
  const item = document.createElement("li");
  item.id = `entry-${entry.id}`;
  item.dataset.visitor = "";
  item.classList.toggle("is-saved", entry.id === highlight);

  const chip = document.createElement("code");
  const name = document.createElement("bdi");
  name.textContent = entry.name;
  const date = document.createElement("time");
  date.dateTime = entry.birthDate;
  date.textContent = entry.birthDate;
  chip.append(name, "-", date);
  item.append(chip);

  if (interactive && snapshot === null && editTokens[String(entry.id)]) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "edit-entry";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${entry.name}`);
    edit.addEventListener("click", () => startEditing(entry));
    item.classList.add("editable");
    item.append(edit);
  }
  return item;
}

function isOriginal(entry) {
  return originalEntries.some(original =>
    original.name === entry.name.toLowerCase() && original.birthDate === entry.birthDate
  );
}

const counter = document.createElement("p");
counter.id = "wall-count";
counter.setAttribute("role", "status");
counter.style.cssText = "text-align:center;margin:12px 0;font-size:1.1rem;font-weight:600";
document.querySelector(".callout-line").after(counter);

function isVisitor(entry) {
  return !(entry.name.toLowerCase() === "chatgpt-4o" && entry.birthDate === "2026-01-31")
    && !isOriginal(entry);
}

let pages = new Map();
function readMore(cache, before, through, revision) {
  if (!cache.has(before)) {
    cache.set(before, fetchPage({ before, through, revision }).catch(error => {
      cache.delete(before);
      throw error;
    }));
  }
  return cache.get(before);
}

function countLabel(total) {
  return total.toLocaleString("en-US") + " names on the Human Wall";
}

async function countWall(page, cache) {
  let total = originalEntries.length;
  while (cache === pages) {
    total += page.entries.filter(isVisitor).length;
    const complete = page.nextCursor === null;
    counter.textContent = (complete ? "" : "At least ") + countLabel(total);
    if (complete) return;
    try {
      page = await readMore(cache, page.nextCursor, page.through, page.revision);
    } catch {
      return; // Keep the lower bound until Show more retries.
    }
  }
}

function showEntries(entries, append, target = list) {
  const slots = [...target.querySelectorAll(".vacant[aria-hidden]")];
  if (!append) {
    for (const item of target.querySelectorAll("[data-visitor]")) item.remove();
    for (const slot of slots) slot.hidden = false;
  }

  const free = slots.filter(slot => !slot.hidden);
  const closing = target.querySelector(".closing");
  const overflow = document.createDocumentFragment();
  let index = 0;

  for (const entry of entries) {
    if (!isVisitor(entry)) continue;
    const tile = entryTile(entry, target === list);
    const slot = free[index++];
    if (slot) {
      slot.before(tile);
      slot.hidden = true;
    } else {
      overflow.append(tile);
    }
  }
  closing.before(overflow);
}

async function loadPage(mode) {
  const append = mode === "append";
  loading = true;
  updateControls();
  try {
    const page = append
      ? await readMore(pages, nextCursor, through, wallRevision)
      : await fetchPage({ before: null, through: snapshot, revision: snapshotRevision });
    if (!append) pages = new Map([[null, page]]);
    if (!append || counter.textContent.startsWith("At least")) {
      void countWall(pages.get(null), pages);
    }

    showEntries(page.entries, append);
    through = page.through;
    wallRevision = page.revision;
    nextCursor = page.nextCursor;
    retry = null;
    showStatus(wallStatus, "");
  } catch (error) {
    retry = mode;
    showStatus(wallStatus, error.message, true);
  } finally {
    loading = false;
    updateControls();
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (signing || loading || snapshot !== null) return;

  refreshAgeLimit();
  if (!dateInput.reportValidity() || dateInput.value > dateInput.max) return;

  signing = true;
  updateControls();
  showStatus(signStatus, "");

  const isEdit = editing !== null;

  try {
    const token = isEdit ? editTokens[String(editing)] : crypto.randomUUID();

    const result = await requestWall("/wall", {
      method: isEdit ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: isEdit ? editing : undefined,
        name: nameInput.value,
        birthDate: dateInput.value,
        editToken: token,
        turnstileToken: isEdit ? undefined : turnstileToken
      })
    });

    const entry = result.entry;

    if (!isEdit) {
      editTokens[String(entry.id)] = token;
      saveTokens();
    }

    form.reset();
    editing = null;
    highlight = entry.id;
    backToWall.href = `#entry-${entry.id}`;
    backToWall.hidden = false;
    showStatus(signStatus, isEdit ? "Your changes are saved." : "Your name is on the wall.");
    await loadPage("reset");
  } catch (error) {
    showStatus(signStatus, error.message, true);
  } finally {
    if (!isEdit && turnstileEnabled()) resetTurnstile();
    signing = false;
    updateControls();
  }
});

cancelEdit.addEventListener("click", () => {
  editing = null;
  form.reset();
  showStatus(signStatus, "");
  updateControls();
});

more.addEventListener("click", () => loadPage(retry ?? "append"));

async function captureWall(cutoff) {
  const entries = [];
  let cursor = null;
  do {
    const page = await fetchPage({ before: cursor, through: cutoff.through, revision: cutoff.revision });
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor !== null);

  return capturePage(schedule, target => {
    showEntries(entries, false, target);
    const label = target.closest(".schedule")?.querySelector("#wall-count");
    if (label) label.textContent = countLabel(originalEntries.length + entries.filter(isVisitor).length);
  });
}

save.addEventListener("click", async () => {
  if (exporting || through === null) return;
  exporting = true;
  updateControls();
  showStatus(exportStatus, "");
  try {
    const format = await downloadSnapshot(await captureWall({ through, revision: wallRevision }));
    showStatus(exportStatus, `${format} snapshot ready.`);
  } catch {
    showStatus(exportStatus, "The snapshot couldn’t be saved. Try again.", true);
  } finally {
    exporting = false;
    updateControls();
  }
});

share.addEventListener("click", () => {
  if (through === null) return;
  window.open(xDraft(snapshotLink({ through, revision: wallRevision })), "_blank", "noopener,noreferrer");
});

setupTurnstile();
loadPage("reset");
