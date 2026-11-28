// Firefox background page (MV2, persistent): the player and the controller live in the same page.
// Firefox has no ttsEngine API; on Windows, Firefox's speechSynthesis uses the system SAPI voices instead.
import { broadcast } from "./shared/api.js";
import { createPlayer, handlePlayerCommand } from "./shared/player.js";
import { createController } from "./shared/controller.js";

const player = createPlayer((ev) => broadcast({ target: "event", ...ev }));
const controller = createController({ send: (m) => handlePlayerCommand(player, m) });
controller.listen();
controller.installMenus();
