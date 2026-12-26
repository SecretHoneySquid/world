// Bone maps for source skeletons whose names alone do not say enough: canonical part -> bone
// name (public/js/anim-core.js mapRig). A library.json names one with "skeleton": "<key>", or
// carries its own map as "skeleton": { "hips": "...", ... }. Rigs with Mixamo-, Unreal-,
// Rigify- or Quaternius-style names need no map.

export const SKELETONS = {
  // CMU mocap in B. Hahne's (cgspeed) MotionBuilder-friendly BVH conversion. "Neck" is CMU's
  // lowerneck, which sits at the thorax and belongs to the spine; the real neck is "Neck1".
  // Finger and thumb joints were never captured.
  cmu: {
    hips: 'Hips', neck: 'Neck1', head: 'Head',
    shoulderL: 'LeftShoulder', upperArmL: 'LeftArm', lowerArmL: 'LeftForeArm', handL: 'LeftHand',
    shoulderR: 'RightShoulder', upperArmR: 'RightArm', lowerArmR: 'RightForeArm', handR: 'RightHand',
    upperLegL: 'LeftUpLeg', lowerLegL: 'LeftLeg', footL: 'LeftFoot', toeL: 'LeftToeBase',
    upperLegR: 'RightUpLeg', lowerLegR: 'RightLeg', footR: 'RightFoot', toeR: 'RightToeBase',
  },
  // NVIDIA's 77-joint SOMA skeleton (Kimodo's BVH export, BONES-SEED). Its "Leg" is the thigh
  // and "Shin" the shin, which the name patterns would read the Mixamo way. Neck1 is the neck
  // (Neck2 sits between it and the head and is left out); Spine1, Spine2 and Chest are the spine.
  // A finger's "1" is its metacarpal, inside the palm: the fingers start at "2" (thumbs at 1,
  // as in other rigs).
  soma: {
    hips: 'Hips', neck: 'Neck1', head: 'Head',
    shoulderL: 'LeftShoulder', upperArmL: 'LeftArm', lowerArmL: 'LeftForeArm', handL: 'LeftHand',
    shoulderR: 'RightShoulder', upperArmR: 'RightArm', lowerArmR: 'RightForeArm', handR: 'RightHand',
    upperLegL: 'LeftLeg', lowerLegL: 'LeftShin', footL: 'LeftFoot', toeL: 'LeftToeBase',
    upperLegR: 'RightLeg', lowerLegR: 'RightShin', footR: 'RightFoot', toeR: 'RightToeBase',
    ...Object.fromEntries(
      ['L', 'R'].flatMap((s) => {
        const side = s === 'L' ? 'Left' : 'Right';
        return [
          ...[1, 2, 3].map((i) => [`thumb${s}${i}`, `${side}HandThumb${i}`]),
          ...['index', 'middle', 'ring', 'pinky'].flatMap((f) => [1, 2, 3].map((i) => [`${f}${s}${i}`, `${side}Hand${f[0].toUpperCase()}${f.slice(1)}${i + 1}`])),
        ];
      }),
    ),
  },
};

/** library.json for packs we know, written when a folder of that name has none. */
export const KNOWN_LIBRARIES = {
  ual1: {
    name: 'Universal Animation Library (Standard)',
    author: 'Quaternius',
    license: 'CC0',
    url: 'https://quaternius.itch.io/universal-animation-library',
    format: 'glb',
    priority: 80,
    aliases: { idle: 'Idle_Loop', walk: 'Walk_Loop', run: 'Jog_Fwd_Loop', jog: 'Jog_Fwd_Loop', sprint: 'Sprint_Loop', talk: 'Idle_Talking_Loop', sit: 'Sitting_Idle_Loop', dance: 'Dance_Loop' },
  },
  ual2: {
    name: 'Universal Animation Library 2 (Standard)',
    author: 'Quaternius',
    license: 'CC0',
    url: 'https://quaternius.itch.io/universal-animation-library-2',
    format: 'glb',
    priority: 75,
    aliases: {},
  },
  cmu: {
    name: 'CMU Graphics Lab Motion Capture Database',
    author: 'Carnegie Mellon University (BVH conversion by B. Hahne, cgspeed.com)',
    license: 'CMU',
    license_url: 'https://mocap.cs.cmu.edu/faqs.php',
    url: 'https://mocap.cs.cmu.edu/',
    credit: 'The data used in this project was obtained from mocap.cs.cmu.edu. The database was created with funding from NSF EIA-0196217.',
    format: 'bvh',
    skeleton: 'cmu',
    source: '../src/cmu',
    descriptions: '../src/cmu/cmu-mocap-index-text.txt',
    tpose_first_frame: true,
    fingers: false,
    priority: 40,
    aliases: {},
  },
};
