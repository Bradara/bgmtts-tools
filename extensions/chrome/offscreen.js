// Chrome offscreen document: hosts the player (Web Worker + Web Audio). Only chrome.runtime is available here.
import { createPlayer, handlePlayerCommand } from "./shared/player.js";

const player = createPlayer((ev) => chrome.runtime.sendMessage({ target: "event", ...ev }).catch(() => {}));

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m?.target !== "player") return undefined;
  handlePlayerCommand(player, m).then(
    (result) => reply({ player: true, result }),
    (e) => reply({ player: true, thrown: true, error: e.message }));
  return true;
});
