// Browser-side glue shared by both extensions: context menus, keyboard commands and messages from the popup.
// `send(cmd)` delivers a command to the player (offscreen document in Chrome, same page in Firefox).

import { api, getSettings, MAX_TEXT, textFromTab } from "./api.js";

const MENU = { selection: "bgmtts-read-selection", page: "bgmtts-read-page", stop: "bgmtts-stop" };

export function createController({ send }) {
  let n = 0;

  async function speak(text, overrides = {}) {
    text = String(text || "").trim().slice(0, MAX_TEXT);
    if (!text) return { ok: false, error: "empty" };
    const s = { ...(await getSettings()), ...overrides };
    const id = overrides.id ?? `u${Date.now()}-${++n}`;
    const from = Math.max(0, Number(overrides.from) || 0);
    const r = await send({ cmd: "speak", id, text, from, voice: s.voice, speed: s.speed, volume: s.volume,
      stressModel: s.stressModel });
    return { id, ...(r || {}) };
  }

  async function readTab(tab, mode) {
    if (!tab?.id) return { ok: false, error: "no tab" };
    let text = "";
    try { text = await textFromTab(tab.id, mode); } catch (e) { return { ok: false, error: e.message }; }
    return speak(text);
  }

  async function installMenus() {
    await api.contextMenus.removeAll();
    api.contextMenus.create({ id: MENU.selection, title: "Прочети с BGMTTS", contexts: ["selection"] });
    api.contextMenus.create({ id: MENU.page, title: "Прочети страницата с BGMTTS", contexts: ["page"] });
    api.contextMenus.create({ id: MENU.stop, title: "Спри четенето (BGMTTS)", contexts: ["all"] });
  }

  async function onMessage(m) {
    switch (m.cmd) {
      case "speakText": return speak(m.text, { ...m.overrides, ...(m.from ? { from: m.from } : {}) });
      case "readTab": return readTab(m.tab, m.mode);
      case "stop":
      case "pause":
      case "resume":
      case "preload": return send({ ...m, stressModel: (await getSettings()).stressModel });
      case "getState":
      case "getDoc":
      case "models":
      case "downloadModel":
      case "cancelDownload":
      case "removeModel":
      case "synthTest":
        return send(m);
      default: throw new Error(`unknown command ${m.cmd}`);
    }
  }

  function listen() {
    api.contextMenus.onClicked.addListener((info, tab) => {
      if (info.menuItemId === MENU.selection) {
        // selectionText loses line breaks; prefer the page selection when we can read it
        readTab(tab, "selection").then((r) => { if (!r.ok && info.selectionText) speak(info.selectionText); });
      } else if (info.menuItemId === MENU.page) readTab(tab, "page");
      else if (info.menuItemId === MENU.stop) send({ cmd: "stop" });
    });
    api.commands.onCommand.addListener(async (command, tab) => {
      tab = tab || (await api.tabs.query({ active: true, currentWindow: true }))[0];
      if (command === "read-selection") readTab(tab, "selection");
      else if (command === "read-page") readTab(tab, "page");
      else if (command === "stop-reading") send({ cmd: "stop" });
      else if (command === "pause-resume") {
        const st = await send({ cmd: "getState" });
        send({ cmd: st?.state === "paused" ? "resume" : "pause" });
      }
    });
    api.runtime.onMessage.addListener((m, _sender, reply) => {
      if (m?.target !== "controller") return undefined;
      onMessage(m).then((r) => reply(r ?? { ok: true }), (e) => reply({ ok: false, error: e.message }));
      return true;
    });
  }

  return { speak, readTab, installMenus, listen, send };
}
