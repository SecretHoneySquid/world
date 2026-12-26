// Built-in procedural animations: registry library "builtin" (ids "builtin/<key>"), written in
// the keyframe format of public/js/anim-proc.js. They play on any humanoid, need no download,
// and are the worked examples the assistant reads before it writes its own (create_animation).
//
// Reading them: x = the character's left, y = up, z = forward; a joint is [x, y, z] degrees
// relative to its parent, [0,0,0] = standing with the arms hanging. Limbs swing forward with
// x -, the left arm / leg goes out sideways with z +, the right with z -.

export const BUILTIN_LIBRARY = {
  id: 'builtin',
  name: 'Built-in gestures',
  author: 'this game',
  license: 'CC0',
  url: null,
  format: 'procedural',
};

export const BUILTINS = {
  wave: {
    name: 'wave',
    description: 'raises the right hand and waves hello',
    tags: ['wave', 'greet', 'hello', 'goodbye', 'hi', 'gesture'],
    kind: 'gesture',
    duration: 2.6,
    loop: false,
    keyframes: [
      { t: 0, pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], handR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
      // arm up and out to the right, forearm up, palm turned forward
      { t: 0.45, pose: { upperArmR: [0, 0, -115], lowerArmR: [0, 0, -45], handR: [0, -90, 0], chest: [0, 0, 3], head: [0, -6, 3] } },
      { t: 0.75, pose: { lowerArmR: [0, 0, -82] } },
      { t: 1.05, pose: { lowerArmR: [0, 0, -38] } },
      { t: 1.35, pose: { lowerArmR: [0, 0, -82] } },
      { t: 1.65, pose: { lowerArmR: [0, 0, -38] } },
      { t: 1.95, pose: { upperArmR: [0, 0, -115], lowerArmR: [0, 0, -70], handR: [0, -90, 0], chest: [0, 0, 3], head: [0, -6, 3] } },
      { t: 2.6, pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], handR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
    ],
  },

  clap: {
    name: 'clap',
    description: 'claps the hands in front of the chest',
    tags: ['clap', 'applaud', 'applause', 'cheer', 'bravo', 'gesture'],
    kind: 'gesture',
    duration: 1.0,
    loop: true,
    keyframes: [
      // elbows bent, forearms forward; the upper arms' yaw brings the palms together
      { t: 0, pose: { upperArmL: [-38, -14, 10], upperArmR: [-38, 14, -10], lowerArmL: [-92, 0, 0], lowerArmR: [-92, 0, 0], chest: [4, 0, 0], head: [6, 0, 0] } },
      { t: 0.17, easing: 'in', pose: { upperArmL: [-38, -40, 6], upperArmR: [-38, 40, -6] } },
      { t: 0.5, pose: { upperArmL: [-38, -14, 10], upperArmR: [-38, 14, -10], chest: [2, 0, 0] } },
      { t: 0.67, easing: 'in', pose: { upperArmL: [-38, -40, 6], upperArmR: [-38, 40, -6], chest: [4, 0, 0] } },
    ],
  },

  point: {
    name: 'point',
    description: 'points straight ahead with the right arm',
    tags: ['point', 'pointing', 'there', 'show', 'indicate', 'gesture'],
    kind: 'gesture',
    duration: 2.2,
    loop: false,
    keyframes: [
      { t: 0, pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
      { t: 0.4, pose: { upperArmR: [-86, 0, -4], lowerArmR: [-4, 0, 0], chest: [0, 8, 0], head: [-3, -4, 0] } },
      { t: 0.55, pose: { upperArmR: [-82, 0, -4] } },
      { t: 1.6, pose: { upperArmR: [-84, 0, -4], lowerArmR: [-4, 0, 0], chest: [0, 8, 0], head: [-3, -4, 0] } },
      { t: 2.2, pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
    ],
  },

  sit_ground: {
    name: 'sit on the ground',
    description: 'sits on the ground, knees up a little, leaning back on the hands',
    tags: ['sit', 'sitting', 'ground', 'floor', 'rest', 'seated', 'relax'],
    kind: 'sit',
    duration: 4,
    loop: true,
    keyframes: [
      // pelvis tipped back 12, thighs up past horizontal, shins down to the heels: the body
      // height comes from the legs (the seat and the feet both end up on the ground)
      {
        t: 0,
        pose: {
          hips: [-12, 0, 0], spine: [6, 0, 0], chest: [6, 0, 0], head: [4, 0, 0],
          upperLegL: [-98, 0, 9], upperLegR: [-98, 0, -9], lowerLegL: [44, 0, 0], lowerLegR: [44, 0, 0],
          upperArmL: [28, 0, 14], upperArmR: [28, 0, -14], lowerArmL: [-6, 0, 0], lowerArmR: [-6, 0, 0],
        },
      },
      { t: 2, pose: { spine: [7, 0, 0], chest: [8, 0, 0], head: [2, 6, 0] } },
    ],
  },

  jumping_jacks: {
    name: 'jumping jacks',
    description: 'jumping jacks: jumps the legs apart while the arms swing overhead, and back',
    tags: ['jumping', 'jacks', 'jump', 'exercise', 'workout', 'star', 'fitness', 'warm', 'up'],
    kind: 'action',
    duration: 1.0,
    loop: true,
    plant: 'both',
    keyframes: [
      { t: 0, hips: [0, 0, 0], pose: { upperArmL: [0, 0, 8], upperArmR: [0, 0, -8], upperLegL: [-8, 0, 0], upperLegR: [-8, 0, 0], lowerLegL: [16, 0, 0], lowerLegR: [16, 0, 0] } },
      { t: 0.25, hips: [0, 0.12, 0], pose: { upperLegL: [0, 0, 12], upperLegR: [0, 0, -12], lowerLegL: [0, 0, 0], lowerLegR: [0, 0, 0] } },
      { t: 0.5, hips: [0, 0, 0], pose: { upperArmL: [0, 0, 165], upperArmR: [0, 0, -165], upperLegL: [-8, 0, 22], upperLegR: [-8, 0, -22], lowerLegL: [16, 0, 0], lowerLegR: [16, 0, 0] } },
      { t: 0.75, hips: [0, 0.12, 0], pose: { upperLegL: [0, 0, 12], upperLegR: [0, 0, -12], lowerLegL: [0, 0, 0], lowerLegR: [0, 0, 0] } },
    ],
  },

  hip_shake: {
    name: 'hip shake dance',
    description: 'a dance loop: knees bent, the hips swing from side to side, arms bent and pumping',
    tags: ['dance', 'dancing', 'hip', 'hips', 'shake', 'groove', 'party', 'sway', 'booty'],
    kind: 'dance',
    duration: 1.0,
    loop: true,
    keyframes: [
      // the pelvis rolls 12 degrees each way; the thighs roll back the other way so the planted
      // feet stay apart, and the spine keeps the shoulders level
      {
        t: 0,
        pose: {
          hips: [4, 6, 12], spine: [2, -3, -7], chest: [0, -3, -5], head: [0, 0, -2],
          upperLegL: [-24, 0, 0], upperLegR: [-24, 0, -22], lowerLegL: [46, 0, 0], lowerLegR: [42, 0, 0],
          upperArmL: [-28, 0, 14], upperArmR: [-6, 0, -14], lowerArmL: [-95, 0, 0], lowerArmR: [-80, 0, 0],
        },
      },
      {
        t: 0.5,
        pose: {
          hips: [4, -6, -12], spine: [2, 3, 7], chest: [0, 3, 5], head: [0, 0, 2],
          upperLegL: [-24, 0, 22], upperLegR: [-24, 0, 0], lowerLegL: [42, 0, 0], lowerLegR: [46, 0, 0],
          upperArmL: [-6, 0, 14], upperArmR: [-28, 0, -14], lowerArmL: [-80, 0, 0], lowerArmR: [-95, 0, 0],
        },
      },
    ],
  },

  guitar_strum: {
    name: 'guitar strum',
    description: 'plays a guitar: the left hand holds the neck out to the side, the right hand strums across the body',
    tags: ['guitar', 'strum', 'play', 'music', 'instrument', 'bass', 'band', 'rock'],
    kind: 'action',
    duration: 1.2,
    loop: true,
    keyframes: [
      {
        t: 0,
        pose: {
          upperArmL: [-25, 0, 38], lowerArmL: [-105, 0, 0], handL: [0, 60, 0],
          upperArmR: [-12, 38, -22], lowerArmR: [-100, 0, 0],
          spine: [4, 0, 0], chest: [2, 0, 3], head: [10, 8, 0], hips: [0, 0, 2],
          upperLegL: [-6, 0, 6], upperLegR: [-6, 0, -6], lowerLegL: [12, 0, 0], lowerLegR: [12, 0, 0],
        },
      },
      { t: 0.15, easing: 'out', pose: { lowerArmR: [-74, 0, 0] } },
      { t: 0.45, pose: { lowerArmR: [-100, 0, 0], head: [6, 8, 0] } },
      { t: 0.6, easing: 'out', pose: { lowerArmR: [-74, 0, 0], chest: [2, 0, -3], hips: [0, 0, -2] } },
      { t: 0.75, pose: { lowerArmR: [-96, 0, 0] } },
      { t: 0.9, easing: 'out', pose: { lowerArmR: [-74, 0, 0], head: [10, 8, 0] } },
    ],
  },

  salute: {
    name: 'salute',
    description: 'a military salute: the right hand goes up to the brow, holds, and comes down',
    tags: ['salute', 'military', 'soldier', 'attention', 'respect', 'sir', 'gesture'],
    kind: 'gesture',
    duration: 2.4,
    loop: false,
    keyframes: [
      { t: 0, pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], handR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
      // upper arm out to the right just above horizontal, forearm folded back to the temple
      { t: 0.35, easing: 'out', pose: { upperArmR: [0, 15, -100], lowerArmR: [0, 0, -140], handR: [0, 0, 0], chest: [-3, 0, 0], head: [-2, 0, 0] } },
      { t: 1.7, pose: { upperArmR: [0, 15, -100], lowerArmR: [0, 0, -140], handR: [0, 0, 0], chest: [-3, 0, 0], head: [-2, 0, 0] } },
      { t: 2.15, easing: 'in', pose: { upperArmR: [0, 0, 0], lowerArmR: [0, 0, 0], handR: [0, 0, 0], chest: [0, 0, 0], head: [0, 0, 0] } },
    ],
  },
};
