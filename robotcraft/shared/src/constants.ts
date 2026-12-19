/** Tunable game constants shared by server, client, and prompts. */

export const WORLD_SIZE = { x: 128, y: 48, z: 128 } as const;
export const CHUNK_SIZE = 16;
export const DEFAULT_SEED = 1337;

export const ROBOT_REACH = 4.5;
export const PLAYER_REACH = 5.0;
export const PLAYER_EYE_HEIGHT = 1.62;
export const PLAYER_HALF_WIDTH = 0.3;
export const PLAYER_HEIGHT = 1.8;
/** Horizontal allowance on top of PLAYER_HALF_WIDTH when checking block occupancy for placements. */
export const PLAYER_PLACE_MARGIN = 0.05;

export const MOVE_MAX_STEPS = 8;
export const ACTIONS_PER_TURN = 100;
export const OBSERVE_DEFAULT_RADIUS = 2;
export const OBSERVE_MAX_RADIUS = 4;
/** Players are reported to robots when within this many columns (Chebyshev). */
export const PLAYER_OBSERVE_RADIUS = 6;

export const PROMPT_MAX_LEN = 500;
export const SAY_MAX_LEN = 200;
export const ASK_MESSAGE_MAX_LEN = 300;
/** Action budget a robot gets when a teammate asks it for help via `ask_robot`. */
export const ASK_ROBOT_BUDGET = 30;
/** Max ask_robot requests a robot may make in a single turn. */
export const MAX_ASKS_PER_TURN = 6;
/** Max total actions teammates may spend across all ask_robot requests in one turn. */
export const MAX_TEAMMATE_ACTIONS_PER_TURN = 50;
export const CHAT_MAX_LEN = 1000;

/** Max horizontal speed the server accepts for a player_state report (sprint 5.6 + slack). */
export const MAX_PLAYER_SPEED = 6.4;
/** Extra distance of slack per player_state update to absorb latency jitter. */
export const PLAYER_STATE_SLACK = 0.75;

/** Simulation step used by the server to settle/validate player physics assumptions. */
export const GRAVITY = 28;
export const PLAYER_WALK_SPEED = 4.3;
export const PLAYER_SPRINT_SPEED = 5.6;
export const PLAYER_JUMP_SPEED = 8.4;

export const STARTER_INVENTORY: Record<string, number> = {
  wood_pickaxe: 1,
  planks: 32,
  cobblestone: 32,
  dirt: 16,
};

/** Order in which placeable blocks are laid out in the 9-slot hotbar. */
export const HOTBAR_ORDER: string[] = [
  "planks",
  "cobblestone",
  "dirt",
  "stone",
  "sand",
  "log",
  "leaves",
  "grass",
  "iron_ore",
  "stone_brick",
  "limestone",
  "slate",
  "gold",
  "glass_blue",
  "glass_red",
  "glass_gold",
  "glass_violet",
  "glass_green",
  "glass_white",
];

export interface RobotDef {
  id: string;
  name: string;
  color: string;
}

export const ROBOT_DEFS: RobotDef[] = [
  { id: "robot_1", name: "Rusty", color: "#ff8c42" },
  { id: "robot_2", name: "Bolt", color: "#4aa8ff" },
  { id: "robot_3", name: "Pip", color: "#b07cff" },
];

export const PLAYER_NAME = "Alex";
export const PLAYER_COLOR = "#7fd67f";
