import { BUILDING_STYLES, WINDOW_TYPES, GROUND_TYPES, WALL_TEXTURES, ROAD_SURFACES, SIDEWALK_SURFACES, DISTRICTS, STREET_STYLES } from '../public/js/city-styles.js';
import { characterPrompt } from './characters.js';
import { ASSET_PATTERN } from './packs.js';
import { MEDIA, AXES, STYLES, GRAVITY, CAMERAS } from '../public/js/control-spec.js';
import { setRulesInput, MAX_RULES } from './rules.js';
import { equipObjectProps, equipStateProps, giveItemInput, setGameInput, EQUIP_PROMPT } from './equip.js';
import { setDestructionInput, DESTRUCTION_GUIDE } from './destruction.js';
import { PROC_SCHEMA, PROC_GUIDE } from '../public/js/anim-proc.js';
import { EDIT_TOOL_SCHEMA } from '../public/js/anim-edit.js';
import { POSE_SCHEMA, POSE_GUIDE } from '../public/js/posing.js';
import { BUILTINS } from './anim-builtins.js';
import { SCRIPT_TOOLS, scriptingPrompt, LIMITS as SCRIPT_LIMITS } from './scripts.js';
import { kimodo } from './anim-providers/kimodo.js';
import { GEN_LIMITS } from './anim-generated.js';
import { DEV_ADULT } from './adult.js'; // mature content only with WORLD_DEV_ADULT=1; else left out of the guides

// Text-to-motion (generate_animation) when it is installed on this server (tools/motion/setup.mjs)
// and not switched off (WORLD_MOTION_GEN=0). Without it, tools, guides and prompt stay as before.
const MOTION_GEN = kimodo.enabled();

// The "world DSL": how the assistant changes a world. Behaviour beyond these tools is a script
// (write_script, scripts.js): code the assistant writes, run in a sandbox on the players' machines.
// Every tool input is plain data (validated with Ajv before it is applied),
// so a build can be broadcast to every player and saved to disk; no generated
// code ever runs on anyone's machine.

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const vec2 = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const id = {
  type: 'string',
  pattern: '^[a-z0-9_]{1,48}$',
  description: 'Stable snake_case id. Reusing an existing id replaces that entity.',
};

export const PREFABS = [
  'pine_tree', 'oak_tree', 'birch_tree', 'palm_tree', 'dead_tree', 'bush',
  'rock', 'boulder', 'grass', 'flower', 'mushroom', 'cactus', 'crystal',
  'house', 'tower', 'lamp_post', 'campfire', 'fence', 'tent', 'cloud',
];

const animation = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', enum: ['spin', 'bob', 'pulse', 'orbit', 'sway'] },
    speed: { type: 'number', minimum: 0, maximum: 20, description: 'Cycles per second-ish. Default 0.5.' },
    amplitude: { type: 'number', minimum: 0, maximum: 200, description: 'Meters for bob/orbit, fraction for pulse, degrees for sway.' },
  },
  required: ['type'],
};

const part = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shape: { type: 'string', enum: ['box', 'sphere', 'cylinder', 'cone', 'pyramid', 'torus', 'capsule', 'octahedron', 'dodecahedron'] },
    size: { ...vec3, description: 'Bounding size [x,y,z] in meters. Every shape fills this box.' },
    position: { ...vec3, description: 'Center of the part, relative to the object origin (origin = ground point).' },
    rotation: { ...vec3, description: 'Euler degrees [x,y,z].' },
    color,
    emissive: color,
    emissive_intensity: { type: 'number', minimum: 0, maximum: 20 },
    metalness: { type: 'number', minimum: 0, maximum: 1 },
    roughness: { type: 'number', minimum: 0, maximum: 1 },
    opacity: { type: 'number', minimum: 0.05, maximum: 1 },
    animation,
  },
  required: ['shape', 'size', 'position', 'color'],
};

const terrainFeature = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', enum: ['mountain', 'range', 'hill', 'plateau', 'crater', 'valley'] },
    at: { ...vec2, description: '[x,z] center (or start, when "to" is given).' },
    to: { ...vec2, description: 'Optional [x,z] end point: the feature stretches along the segment at->to (ridges, canyons, ranges).' },
    radius: { type: 'number', minimum: 2, maximum: 3000, description: 'Horizontal radius (or half-width along a segment) in meters. Mountains and ranges are eroded massifs (ridges, gullies, lower side summits) whose foothills reach about 1.7x this radius; keep them that far from cities and water you want flat.' },
    height: { type: 'number', minimum: -500, maximum: 1500, description: 'Peak height in meters. Negative digs (valleys, lake beds).' },
    sharpness: { type: 'number', minimum: 0.3, maximum: 4, description: '1 = natural. Higher = steeper, spikier.' },
    seed: { type: 'integer' },
  },
  required: ['type', 'at', 'radius', 'height'],
};

// Photographed skies for set_environment sky "hdri" (public/js/env.js HDRI_SKIES has the files).
const HDRI_PRESETS = ['golden_hour', 'clear_sunset', 'dusk', 'night', 'moonrise', 'overcast', 'partly_cloudy', 'misty_morning'];

const environmentProps = {
  sky: { type: 'string', enum: ['atmosphere', 'gradient', 'space', 'hdri'], description: 'atmosphere = physical sky with sun; gradient = stylized two-color sky; space = black with stars; hdri = a real photographed sky (pick it with hdri): the sun, its light and the reflections come from the photo.' },
  hdri: { type: 'string', enum: HDRI_PRESETS, description: 'The photographed sky for sky "hdri" (Poly Haven, CC0): golden_hour (low sun, warm clouds), clear_sunset (sun on the horizon, clear), dusk (just after sunset, glowing horizon), night (clear starry night), moonrise, overcast (grey, soft light), partly_cloudy (bright day with clouds), misty_morning. The sun takes the photo\'s height; sun_azimuth turns the sky.' },
  sun_elevation: { type: 'number', minimum: -30, maximum: 90, description: 'Degrees above horizon. ~2-6 = sunset glow, below 0 = night.' },
  sun_azimuth: { type: 'number', minimum: 0, maximum: 360, description: 'Compass degrees: 0 = north (-Z), 90 = east (+X), 180 = south (+Z), 270 = west (-X).' },
  haze: { type: 'number', minimum: 0, maximum: 1, description: 'Atmospheric haziness: distant things fade into the sky color, and the sky pales. 0.1 = crisp, 0.2 = default, 0.4 = hazy city, 1 = thick.' },
  exposure: { type: 'number', minimum: 0.3, maximum: 2.5, description: 'Overall brightness, 1 = normal. Lower it (0.8-0.9) when whites look blown out or the picture is too bright; raise it when it is too dark.' },
  glow: { type: 'number', minimum: 0, maximum: 3, description: 'Bloom glow around bright things, 1 = normal, 0 = off. Lower it when bright or white things have a halo.' },
  sunset_vividness: { type: 'number', minimum: 0, maximum: 4, description: 'Rayleigh scattering. 1 = normal, 2-3 = very saturated sunsets.' },
  clouds: { type: 'number', minimum: 0, maximum: 1, description: 'Sky cloud coverage (atmosphere sky only).' },
  gradient_top: color,
  gradient_bottom: color,
  stars: { type: 'number', minimum: 0, maximum: 1, description: 'Star visibility. Auto at night when omitted.' },
  fog_color: color,
  fog_density: { type: 'number', minimum: 0, maximum: 0.05, description: 'Exponential fog. 0.00015 = clear mountain air, 0.0003 = natural aerial haze (default), 0.001 = hazy, 0.004 = misty, 0.02 = thick fog. Keep it low for realistic landscapes.' },
  sun_color: color,
  sun_intensity: { type: 'number', minimum: 0, maximum: 10 },
  ambient_color: color,
  ambient_intensity: { type: 'number', minimum: 0, maximum: 5 },
  grid: { type: 'boolean', description: 'Holodeck grid floor at y=0. Hidden automatically once terrain exists.' },
  mood: { type: 'string', enum: ['auto', 'neutral', 'noon', 'golden', 'overcast', 'night', 'moody'], description: 'Color grade and light character. auto (default) follows sun and clouds. overcast also dims the sun under a grey sky; moody = cinematic, desaturated, cool shadows and warm lights.' },
  wetness: { type: 'number', minimum: 0, maximum: 1, description: 'Wet ground after rain: roads, sidewalks and terrain darken and turn glossy. 0 = dry (default), 1 = soaked.' },
  puddles: { type: 'number', minimum: 0, maximum: 1, description: 'Mirror-like standing water on wet roads and sidewalks. Default 0.5; shows only when wetness > 0.' },
  fog_height: { type: 'number', minimum: 5, maximum: 5000, description: 'Meters over which the fog thins upward. Default 400; 20-60 = ground mist and valley fog.' },
  transition_seconds: { type: 'number', minimum: 0, maximum: 30, description: 'How long the change animates. Default 3.' },
};

const asset = {
  type: 'string',
  pattern: ASSET_PATTERN,
  description: 'A model from find_assets: "ph:..." (Poly Haven, true real-world size), "sf:..." (Sketchfab, needs height), "pp:..." (Poly Pizza, needs height), "ov:..." (Objaverse, unvetted, needs height), "si:..." (Smithsonian museum scan, real size), "pk:<pack>/<item>" (local pack, comes with a sensible height) or "sc:<slug>" (photoreal scan of a place or object: Gaussian splats in real size; see find_assets source "scans"). A "#<part>" ending ("pk:kit/props#barrel", "ph:shrub_02#shrub_02_b") takes one named part of a file that holds several models; use it only as find_assets gives it.',
};

const zone = {
  type: 'string',
  enum: ['road', 'parking', 'intersection', 'crosswalk', 'sidewalk', 'park', 'plaza', 'rooftop', 'water', 'underwater', 'land'],
  description: 'The kind of place this belongs in. Placement is checked against it (and scatter only fills that kind of place).',
};

const height = {
  type: 'number',
  minimum: 0.02,
  maximum: 300,
  description: 'Real-world height in meters to scale the model to (scale multiplies it). Required for Sketchfab (sf:), Objaverse (ov:) and Poly Pizza (pp:) assets, whose units vary: person 1.75, car 1.5, bus 3.2, oak tree 12, bench 0.9, fish 0.3.',
};

// Interactions: players look at an object and press E (client: public/js/interact.js,
// server: server/interact.js). One flat object; each field says which types use it.
// The general "control" capability (public/js/control-spec.js, craft.js): how something a player
// takes control of moves. A few independent settings the assistant composes; nothing is a fixed
// vehicle class.
const control = {
  type: 'object',
  additionalProperties: false,
  description: 'vehicle and mount: how it moves once a player takes control (E). Compose it from these independent settings; omitted ones get sensible defaults for the medium. Leave control out for an ordinary wheeled car (vehicle) or an ordinary ridden ground animal (mount). Examples: a plane = {"medium":"air","axes":["forward","yaw","pitch","vertical"]}; a helicopter = {"medium":"air","hover":true,"axes":["forward","strafe","vertical","yaw"]}; a boat = {"medium":"water"}; a flying car = {"medium":["ground","air"]}; a submarine = {"medium":["underwater","water"]}; a hoverboard = {"medium":["ground","water"],"hover_height":0.5}.',
  properties: {
    medium: {
      anyOf: [{ type: 'string', enum: MEDIA }, { type: 'array', items: { type: 'string', enum: MEDIA }, minItems: 1, maxItems: 5 }],
      description: 'What it rests on and moves through: "ground", "air", "water" (on the surface), "underwater", "space" (no gravity, it keeps its momentum), or a list of several. ["ground","air"] drives on the ground and flies; ["water","air"] is a seaplane; ["underwater","water"] is a submarine that can surface; ["air","space"] flies up into space. Outside its media it only crawls (a boat on land) or taxis (a plane on the ground). Default "ground".',
    },
    axes: { type: 'array', items: { type: 'string', enum: AXES }, minItems: 1, maxItems: 6, description: 'Which movements exist, and so which keys: forward (W/S), yaw (A/D turn), strafe (slide sideways: A/D, or Z/X when it also turns), vertical (Space up, C down), pitch (the nose follows the view: the mouse steers up and down in the air, in space and under water), roll (sim: A/D bank). "Add up and down control" = add "vertical". Default: forward and yaw, plus pitch and vertical for air, space and underwater.' },
    style: { type: 'string', enum: STYLES, description: 'arcade (default): direct and easy, point and go, levels itself. sim: in the air it flies on lift (needs speed, stalls below about a third of its top speed, A/D bank into turns, Space/C work the elevator, climbing costs speed).' },
    gravity: { type: 'string', enum: GRAVITY, description: 'In the air. on: it falls unless it thrusts up (a jetpack-like thing). off: it stays where it is (UFO, magic carpet, space). while_idle (default for air): it stays up while flown and sinks gently once let go (planes, birds, dragons).' },
    hover: { type: 'boolean', description: 'Holds its altitude with nobody steering (helicopter, drone, UFO, balloon). Left in mid-air it stays there.' },
    hover_height: { type: 'number', minimum: 0.1, maximum: 50, description: 'It floats this many meters above the ground or water below and follows it (hoverboard 0.5, speeder 1, hovercraft 0.3). Needs no "air" medium.' },
    speed: { type: 'number', minimum: 0.5, maximum: 400, description: 'Top speed in m/s. Rowing boat 3, horse 12, boat 14, car 33, helicopter 45, plane 60, jet 140, spaceship 200. Default from the medium.' },
    accel: { type: 'number', minimum: 0.3, maximum: 200, description: 'Acceleration in m/s². Default a quarter of speed.' },
    turn: { type: 'number', minimum: 5, maximum: 360, description: 'Turn rate in degrees per second. Ship 16, plane 55, helicopter 80, hoverboard 120. Default 65.' },
    climb: { type: 'number', minimum: 0.3, maximum: 100, description: 'Vertical speed in m/s for Space / C. Default a quarter of speed (4 to 20).' },
    boost: { type: 'number', minimum: 1, maximum: 5, description: 'Speed multiplier while Shift is held. Default 1.5; 1 = no boost.' },
    seats: { type: 'integer', minimum: 1, maximum: 8, description: 'People it carries, the pilot included; the others get in with E as passengers. Default 2 (mount 1).' },
    seat_height: { type: 'number', minimum: 0, maximum: 20, description: 'Height of the seats above the object origin in meters (at scale 1). Default: on top of low things and animals, inside taller ones.' },
    draft: { type: 'number', minimum: 0, maximum: 10, description: 'water: how deep it sits in the water, in meters. Default from its size.' },
    camera: { type: 'string', enum: CAMERAS, description: 'chase (default): behind it. first: from the seat. orbit: free look around it (the view does not steer).' },
    wheels: { type: 'string', enum: ['realistic'], description: 'Ground-only vehicles: "realistic" uses the full car simulation (suspension, tyre grip, handbrake), as an ordinary {"type":"vehicle"} without control does.' },
    visual: {
      type: 'object',
      additionalProperties: false,
      description: 'How it looks while moving. All optional.',
      properties: {
        spin_parts: { type: ['boolean', 'string'], description: 'Parts of the model that spin while someone flies it: true = parts named like propeller, rotor, blade, fan, turbine; or a name pattern of your own ("Rotor|Prop").' },
        spin_axis: { type: 'string', enum: ['x', 'y', 'z'], description: 'Axis the spinning parts turn about, in their own frame. Default: the axis they are thinnest along (a disc spins about its normal).' },
        spin_speed: { type: 'number', minimum: 0.1, maximum: 60, description: 'Turns per second. Default 10.' },
        spin_wheels: { type: 'boolean', description: 'Parts named like wheel roll with the ground speed.' },
        bank_in_turns: { type: 'boolean', description: 'Leans into turns.' },
        pitch_with_climb: { type: 'boolean', description: 'Nose up when climbing, down when descending.' },
        flap: { type: ['boolean', 'string'], description: 'mount: while in the air (or swimming) play the model\'s flying (or swimming) animation: true, or the clip name.' },
        walk_cycle: { type: 'boolean', description: 'mount: walk and run animations on the ground, matched to the speed. Default true.' },
        bob: { type: 'boolean', description: 'Bobs gently (boats on waves, floating carpets).' },
      },
    },
  },
};

const interact = {
  type: 'object',
  additionalProperties: false,
  description: 'What players can do with it: they look at it and press E. Give doors, gates, seats, lamps, levers and small loose things one when placing them.',
  properties: {
    type: {
      type: 'string',
      enum: ['none', 'mover', 'door', 'switch', 'light', 'pickup', 'seat', 'vehicle', 'mount'],
      description: 'mover: the general moving part, anything that moves between poses or keeps moving (lifts, drawbridges, sliding walls, trapdoors, platforms, fans, windmills, gates): see motions, stops, loop. door: the ready-made mover for ordinary doors: opens and closes (doors, gates, hatches; a library building with a door in its model opens that door). switch: a lever, switch or button that opens doors and switches lights (targets). light: E turns its light and glowing parts on and off. pickup: carry, drop and throw it. seat: sit on it (benches, chairs, sofas). vehicle: players take control of a thing they sit in or on; without control it is an ordinary wheeled car (cars, vans, trucks, buses, motorbikes, bicycles), with control anything: planes, helicopters, boats, submarines, flying cars, hoverboards, spaceships, magic carpets. mount: players ride an animal; without control a ground animal that walks and runs (horses), with control one that flies or swims (dragons). none: no interaction, and no automatic one.',
    },
    hinge: { type: 'string', enum: ['left', 'right'], description: 'door: hinge side, seen from the front (the side the model faces). Default right.' },
    angle: { type: 'number', minimum: 10, maximum: 180, description: 'door: degrees it swings open. Default 95.' },
    swing: { type: 'string', enum: ['away', 'in', 'out'], description: 'door: away (default) swings away from whoever opens it; in swings toward the back; out toward the front.' },
    motion: { type: 'string', enum: ['swing', 'slide', 'lift'], description: 'door: swing on its hinge (default); slide sideways toward the hinge side (sliding doors and gates); lift straight up (garage doors, portcullis).' },
    locked: { type: 'boolean', description: 'door and mover: players cannot work it by hand with E; only a switch wired to it or a rule can.' },
    motions: {
      type: 'array',
      maxItems: 8,
      description: 'mover: what moves and how. Each entry moves some parts (or the whole object) from the start pose to the end pose; rotate, slide and scale can be combined in one entry. Several entries move together (two bridge halves, both leaves of a gate). All in the object\'s own space, like part positions: x right, y up, z front, meters at scale 1.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          parts: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 79 }, maxItems: 40, description: 'Indexes of the parts that move (objects built from parts). Default: the whole object.' },
          node: { type: 'string', maxLength: 60, description: 'Library models: the name (or part of the name) of the sub-mesh that moves, e.g. "blade", "bridge". Default: the whole model.' },
          rotate: {
            type: 'object',
            additionalProperties: false,
            description: 'Turn about an axis through a pivot.',
            properties: {
              axis: { anyOf: [{ type: 'string', enum: ['x', 'y', 'z'] }, vec3], description: 'x (tips forward/back: drawbridge, trapdoor, lever), y (turns like a door or turntable; default), z (rolls sideways: wheel, windmill facing the front), or a vector.' },
              angle: { type: 'number', minimum: -36000, maximum: 36000, description: 'Degrees from the start pose to the end pose (default 90). With loop "continuous": degrees per duration (360 = one turn).' },
              pivot: { anyOf: [{ type: 'string', enum: ['center', 'left', 'right', 'front', 'back', 'top', 'bottom'] }, vec3], description: 'The point the axis goes through: the center of the moving parts (default), the middle of one of their sides (a hinge edge: "bottom" for a drawbridge about x at its foot, "left" for a door about y), or a point [x,y,z].' },
            },
          },
          slide: { ...vec3, description: 'Move by this offset [x,y,z] in meters: a lift [0,8,0], a sliding wall [3,0,0], a platform [0,0,12].' },
          scale: { anyOf: [{ type: 'number', minimum: 0.01, maximum: 50 }, { type: 'array', items: { type: 'number', minimum: 0.01, maximum: 50 }, minItems: 3, maxItems: 3 }], description: 'Grow or shrink to this factor: 2, or [1,3,1] for a pillar that rises. It grows from its foot unless rotate.pivot says otherwise.' },
        },
      },
    },
    stops: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 2, maxItems: 8, description: 'mover: where it can rest along the way, as fractions from the start (0) to the end (1). Default [0,1] (two states). A lift with three floors: [0,0.5,1]. state.pos is the stop it is at.' },
    duration: { type: 'number', minimum: 0.05, maximum: 600, description: 'mover: seconds for the whole way from start to end (default 1.5). With a loop: seconds one way (pingpong) or per cycle (continuous).' },
    easing: { type: 'string', enum: ['smooth', 'linear', 'ease_in', 'ease_out', 'bounce'], description: 'mover: smooth (default: gentle start and stop), linear (steady: fans, conveyor-like platforms), ease_in (drops, trapdoors), ease_out, bounce (overshoots a little).' },
    loop: { type: 'string', enum: ['none', 'pingpong', 'continuous'], description: 'mover: none (default): it moves between its stops when used. pingpong: it goes back and forth by itself forever (moving platforms, patrolling lifts, pendulums). continuous: it keeps going the same way (fans, windmills, turntables, carousels). A loop runs unless on is false; E, switches and rules turn it on and off.' },
    pause: { type: 'number', minimum: 0, maximum: 600, description: 'mover with loop pingpong: seconds it rests at each end (default 0).' },
    parts: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 79 }, maxItems: 40, description: 'Objects built from parts: indexes of the parts that move or glow. door: the leaf and its handle (default all parts, so build the frame as its own object or list the leaf here). switch: the lever arm (default every part but the first). light: the glowing parts (default the emissive ones).' },
    targets: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9_]{1,48}$' }, maxItems: 20, description: 'switch: ids of the doors, gates, lights and other switches it controls.' },
    action: { type: 'string', enum: ['toggle', 'open', 'on'], description: 'switch: toggle (default) flips every target on each use; open (or on) makes the targets follow the switch: switch on = doors open and lights on, switch off = doors closed and lights off.' },
    on: { type: 'boolean', description: 'light: lit at the start (default true). switch: starts in the on position (default false). mover with a loop: running at the start (default true).' },
    mass: { type: 'number', minimum: 0.05, maximum: 2000, description: 'pickup: kg (default from its size). Over ~40 kg is hard to throw.' },
    seats: { type: 'integer', minimum: 1, maximum: 12, description: 'seat: how many people fit side by side (chair 1, bench 2-3, sofa 3). Default 1. vehicle: seats including the driver (default from the kind: car 4, van and truck 2, motorbike 2, bicycle 1; up to 6 are used).' },
    max_speed: { type: 'number', minimum: 1, maximum: 90, description: 'vehicle and mount: top speed in m/s. Defaults: car 33 (120 km/h), van 28, truck and bus 24, motorbike 30, bicycle 10; a mount gallops at the speed of its run animation.' },
    seat_height: { type: 'number', minimum: 0.1, maximum: 5, description: 'seat: height of the seat surface above the object origin, in meters at scale 1. Default: guessed from the model (about 0.45 for chairs and benches).' },
    control,
  },
  required: ['type'],
};

const state = {
  type: 'object',
  additionalProperties: false,
  description: 'Interaction state shared with every player and saved with the world; players change it by pressing E. Set it yourself to open, close or switch things ("open the gate" = {"open": true}, "turn off the lamp" = {"on": false}).',
  properties: {
    open: { type: 'boolean', description: 'door: open now. mover: true = at its last stop, false = at its first.' },
    on: { type: 'boolean', description: 'light and switch: on now. mover with a loop: running now.' },
    pos: { type: 'integer', minimum: 0, maximum: 7, description: 'mover: the stop it is at (0 = start pose). Set it to send a lift to a floor.' },
    at: { type: 'number', description: 'Set by the game (when a looping mover set off). Leave it alone.' },
    gone: { type: 'boolean', description: 'Hidden by a rule (the "remove" action): not drawn, not solid, until the game restarts. Set false to bring it back.' },
    from: { ...vec2, description: 'Set by the game ([x,z] of whoever opened the door). Leave it alone.' },
    ...equipStateProps, // held_by, slot, hp, down (equip.js)
  },
};

// A name tag above an object (public/js/entities.js makeLabel): a camera-facing text plate.
const label = {
  type: 'object',
  additionalProperties: false,
  description: 'A floating text plate above the object that always faces the viewer: name tags, exhibit labels, big signs. Only shown to players within range.',
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 80, description: 'One line, or two separated by "\n".' },
    size: { type: 'number', minimum: 0.05, maximum: 20, description: 'Height of one line of the plate in meters. Default 0.3 (a name tag); 2-3 for a sign read from far.' },
    y: { type: 'number', minimum: -50, maximum: 300, description: 'Height of the plate\'s lower edge above the object origin, in meters at scale 1. Default: just above height (or 2 m).' },
    range: { type: 'number', minimum: 2, maximum: 2000, description: 'Visible within this many meters. Default 40.' },
    color: { ...color, description: 'Plate color behind the white text. Default near-black.' },
  },
  required: ['text'],
};

// Parametric humans (public/js/character.js, server/characters.js): give character instead of asset.
const character = {
  type: 'object',
  additionalProperties: false,
  description: 'A realistic human built from sliders (instead of asset): John Doe or Jane Doe, then any body, face and look. Omitted fields come from the base preset. Height comes from the modifiers, not from height. In update_entity, modifiers merge with the current ones (pass only what changes) and other fields replace theirs; reset true starts over from the base preset.',
  properties: {
    base: { type: 'string', enum: ['john', 'jane'], description: 'john = man, jane = woman. Default john.' },
    modifiers: { type: 'object', additionalProperties: { type: 'number', minimum: -1, maximum: 1 }, description: 'Modifier id -> value (ids and their human ranges under Characters in your instructions). Regular modifiers at most -1..1 (0 = average); main body modifiers 0..1 (0.5 = average). Values are clamped to the human range.' },
    skin: { type: 'string', maxLength: 40, description: 'A skin name or a skin color "#rrggbb".' },
    eyes: { type: 'string', maxLength: 40, description: 'An eye color name or "#rrggbb".' },
    hair: { type: 'string', maxLength: 60, description: 'Hair style name, or "none" (bald).' },
    hair_color: { ...color, description: 'Tints hair and eyebrows.' },
    eyebrows: { type: 'string', maxLength: 60, description: 'Eyebrow style name, or "none".' },
    eyelashes: { type: 'string', maxLength: 60, description: 'Eyelash style name, or "none".' },
    clothes: {
      type: 'array',
      maxItems: 16,
      description: 'The whole outfit (replaces the list): wardrobe names, each a string or { "id": name, "color": "#rrggbb" } to tint that piece. Beards, glasses, hats and accessories go here too. One item per slot: a dress or suit instead of a top and a bottom.',
      items: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', maxLength: 80 }, color: { ...color, description: 'Tint of this piece.' } } }] },
    },
    unrealistic: { type: 'boolean', description: 'Only when the speaker asks for a non-human or cartoonish body (an orc, a giant, a caricature): lifts the human limits, so modifiers take MakeHuman\'s full -1..1 / 0..1 and stack freely.' },
    expression: {
      type: 'object',
      additionalProperties: false,
      description: 'The face: a facial expression that crossfades in and stays (also while walking). Replaces the previous one; {"name": "neutral"} for none.',
      properties: {
        name: { type: 'string', maxLength: 40, description: 'A preset from "Expressions" under Characters ("happy", "sad", "angry"...); "neutral" for none.' },
        units: { type: 'object', additionalProperties: { type: 'number', minimum: -1, maximum: 1 }, description: 'Instead of name: pose unit -> weight 0..1, for a face no preset has.' },
        intensity: { type: 'number', minimum: 0, maximum: 1.25, description: 'How strong, default 1 (0.5 = a slight smile).' },
      },
    },
    reset: { type: 'boolean', description: 'update_entity: start over from the base preset, then apply these fields.' },
  },
};

const objectProps = {
  id,
  name: { type: 'string', maxLength: 80 },
  asset,
  character,
  prefab: { type: 'string', enum: PREFABS, description: 'A stylized low-poly prefab.' },
  parts: { type: 'array', items: part, maxItems: 80, description: 'Build a custom model from primitive parts (used when prefab is omitted).' },
  position: { ...vec3, description: 'World position. With snap_to_ground, y is an offset above the surface (sidewalk, road, roof with zone rooftop...).' },
  rotation_y: { type: 'number', description: 'Degrees. 0 = the model front (+Z) faces south, 90 = east, 180 = north, 270 = west. find_spots returns suitable values.' },
  rotation: { type: 'array', items: { type: 'number', minimum: -1, maximum: 1 }, minItems: 4, maxItems: 4, description: 'Leave this out. Full orientation as a quaternion [x,y,z,w], saved by the physics when a pickup comes to rest tipped over. It counts only while its heading matches rotation_y, so setting rotation_y stands the object upright again.' },
  zone,
  height,
  clip: { type: 'string', maxLength: 80, description: 'Animation to play: one of the model\'s own, by name (create_object tells you the names), e.g. "Run"; or, on characters and any humanoid model, a clip of the animation library by id from find_animations / create_animation, e.g. "cmu/05_12", "builtin/wave", "custom/twerk". With a behavior it plays while moving; without one it loops. "" stops it.' },
  idle_clip: { type: 'string', maxLength: 60, description: 'Animation for standing still. Default: the model\'s idle.' },
  pose: POSE_SCHEMA,
  behavior: {
    type: 'object',
    additionalProperties: false,
    description: 'Make it move. Walk or run animations are picked automatically from the speed (3 m/s and faster = run).',
    properties: {
      type: { type: 'string', enum: ['none', 'wander', 'circle', 'patrol', 'follow'], description: 'wander: roam around position within radius (stays in the same kind of place); circle: run in a circle; patrol: loop through points; follow: follow a player.' },
      radius: { type: 'number', minimum: 0.5, maximum: 500 },
      speed: { type: 'number', minimum: 0.1, maximum: 40, description: 'm/s. Walk 1.4, jog 3, dog run 6, horse gallop 12.' },
      points: { type: 'array', items: vec2, minItems: 2, maxItems: 20, description: 'patrol route [x,z] points.' },
      pause: { type: 'number', minimum: 0, maximum: 20, description: 'Seconds to stand still at each stop.' },
      target: { type: 'string', maxLength: 40, description: 'follow: "speaker" or a player name.' },
    },
    required: ['type'],
  },
  align_long: { type: 'boolean', description: 'Vehicles: turn the model so its long side points forward (as city cars are).' },
  facing_offset: { type: 'number', description: 'Degrees added to the model\'s heading, to fix models that face sideways or backwards (e.g. 180).' },
  scale: { type: 'number', minimum: 0.01, maximum: 500 },
  snap_to_ground: { type: 'boolean', description: 'Default true: sit on the terrain at x,z.' },
  collide: { type: 'boolean', description: 'Default true. false: collision off. Players, characters, vehicles and thrown things pass through it, and it never pushes or is pushed; shots and blasts still hit it. For something placed inside something else (a person standing in a table, legs under a table, lying in a bed) or a walk-through prop.' },
  color: { ...color, description: 'Tint for prefabs that support it (flower, crystal, house, tent...).' },
  light: {
    type: 'object',
    additionalProperties: false,
    properties: {
      color,
      intensity: { type: 'number', minimum: 0, maximum: 2000 },
      distance: { type: 'number', minimum: 1, maximum: 500 },
      offset: vec3,
    },
    required: ['color'],
  },
  animation,
  interact,
  state,
  label,
  scripts: {
    type: 'array',
    maxItems: SCRIPT_LIMITS.perEntity,
    description: 'Scripts running on this object (see Scripting). Set by attach_script / remove_script; leave it alone otherwise.',
    items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', pattern: '^[a-z0-9_]{1,40}$' }, params: { type: 'object' } }, required: ['name'] },
  },
  template: { type: 'boolean', description: 'A hidden blueprint: not drawn and not solid; a rule\'s spawn action makes copies of it (coins, cannonballs, enemies).' },
  ...equipObjectProps, // tool (held items), health, on_death, respawn_seconds (equip.js)
  spawned: { type: 'boolean', description: 'Set by the game on copies a rule spawned (they go away when the game restarts). Leave it alone.' },
};

// Placing one object relative to another from both footprints (server/geometry.js placeRelative).
const idRef = { type: 'string', pattern: '^[a-z0-9_]{1,48}$' };
const place = {
  type: 'object',
  additionalProperties: false,
  description: 'Instead of position: put it next to, on or against another object. The server works out position and rotation_y from both real footprints, so they touch without overlapping (the result says where it landed).',
  properties: {
    target: { ...idRef, description: 'Id of the object it goes next to, on or in.' },
    side: { type: 'string', enum: ['front', 'back', 'left', 'right', 'north', 'south', 'east', 'west', 'top', 'center'], description: 'front / back / left / right: the target\'s own sides (left and right as seen standing in front of it, looking at it); or a compass side; top = on top of it; center = in its middle. Default front.' },
    inside: { type: 'boolean', description: 'Inside the target (a room built from parts) against the inner face of its wall on that side, on its floor: a bookcase against the north wall, a bed against the back wall. side center + inside = the middle of the room.' },
    gap: { type: 'number', minimum: -2, maximum: 50, description: 'Meters between the two footprints. Default 0.1 (0.05 against a wall). Negative tucks it under (a chair under the table edge).' },
    along: { type: 'number', minimum: -200, maximum: 200, description: 'Slide it along that side from its middle, meters; + is to the right as seen facing that side.' },
    face: { anyOf: [{ type: 'string', enum: ['target', 'away', 'same', 'opposite', 'north', 'south', 'east', 'west'] }, { type: 'number' }], description: 'Which way it faces: target = toward it (default for front, back and compass sides; inside: into the room), same = as the target (default for left, right and top), away, opposite, a compass side, or rotation_y degrees.' },
  },
  required: ['target'],
};

const tool = (name, description, properties, required) => ({
  name,
  description,
  input_schema: { type: 'object', additionalProperties: false, properties, required },
});

export const TOOLS = [
  tool(
    'set_environment',
    'Change sky, sun, light, fog, mood and wet weather (moods, haze, mist and wet streets: read_guide "look"). Only the fields you pass change; the rest keep their values. Changes animate smoothly over transition_seconds. Fog color, sun/ambient color and intensity, and stars are automatic (matched to the sky and sun) and go back to automatic whenever sky or sun_elevation changes, unless you set them in the same call.',
    environmentProps,
    [],
  ),
  tool(
    'create_terrain',
    'Create or replace a heightfield landscape. Shape it with features (mountains, ranges, hills, valleys...) on top of gentle noise. Objects and scatters snap onto it automatically. With look "realistic" the land dresses itself: rock on cliffs, scree, snow up high, forests on hills and mountain flanks below the tree line, farmland and yards around cities, beaches along water, and far ranges fading into the haze beyond its edge (no need to scatter forests for that; scatter your own trees and plants where you want them close up).',
    {
      id,
      name: { type: 'string', maxLength: 80 },
      center: { ...vec2, description: '[x,z] center. Default [0,0].' },
      size: { type: 'number', minimum: 50, maximum: 4000, description: 'Edge length in meters (square).' },
      resolution: { type: 'integer', minimum: 16, maximum: 256, description: 'Grid cells per side. 128 is a good default; 200+ for big mountainous land.' },
      base_height: { type: 'number', minimum: -200, maximum: 500 },
      roughness: { type: 'number', minimum: 0, maximum: 1, description: 'Amount of small-scale noise. 0.3 default.' },
      noise_height: { type: 'number', minimum: 0, maximum: 200, description: 'Amplitude of rolling noise in meters. Default 6.' },
      palette: { type: 'string', enum: ['alpine', 'grassland', 'desert', 'volcanic', 'snow', 'tropical', 'alien', 'autumn'] },
      look: { type: 'string', enum: ['realistic', 'stylized'], description: 'realistic = photo textures (grass, rock, sand, snow); stylized = flat low-poly colors. Default stylized; use realistic for realistic profiles.' },
      snow_line: { type: 'number', description: 'Absolute height above which peaks get snow. Omit for palette default.' },
      edge_falloff: { type: 'boolean', description: 'Default true: edges sink smoothly so the land looks like an island in the void.' },
      seed: { type: 'integer' },
      features: { type: 'array', items: terrainFeature, maxItems: 40 },
    },
    ['id', 'size', 'features'],
  ),
  tool(
    'create_water',
    'Create or replace a flat body of water (lake, river fill, ocean). It is a horizontal surface at "level"; the terrain decides the shoreline, so dig a valley or lake bed below the level where you want water to show. The look follows the depth under it: shallow water is clear and turquoise and shows the bed, deep water (beyond a few meters) is dark blue-green; the shoreline fades softly and gets foam. Dig beds several meters deep for open water, with gentle slopes for beaches. It reflects the sky, sun and the land around it.',
    {
      id,
      name: { type: 'string', maxLength: 80 },
      center: vec2,
      size_x: { type: 'number', minimum: 1, maximum: 8000, description: 'Extent along X (east-west) in meters.' },
      size_z: { type: 'number', minimum: 1, maximum: 8000, description: 'Extent along Z (north-south) in meters.' },
      level: { type: 'number', description: 'Surface height y.' },
      color: { ...color, description: 'Deep-water tint. Default #2a6878 (natural blue-green lake). Shallows get a lighter, clearer turquoise from it automatically. E.g. #1d4f6e deep ocean blue, #2f6b5a green mountain lake, #4a5a3a murky pond, #2a8a9a tropical lagoon.' },
      opacity: { type: 'number', minimum: 0.1, maximum: 1, description: 'Murkiness: how quickly the bed disappears with depth. 0.85 = normal lake (default, about 4.5 m visibility), 1 = muddy, 0.5 = very clear (about 15 m), 0.2 = crystal-clear tropical water.' },
      waves: { type: 'number', minimum: 0, maximum: 1, description: 'Surface roughness and motion. 0 = glassy mirror (sheltered pond, still morning), 0.2 = calm lake, 0.4 = breezy lake or river, 0.6 = choppy sea, 1 = stormy sea with heavy surf. Also sets how much shore foam there is. Omit for automatic: calm on small water, livelier on big water.' },
    },
    ['id', 'center', 'size_x', 'size_z', 'level'],
  ),
  tool(
    'scatter',
    'Scatter many copies of a prefab or library asset over an area (forests, rock fields, grass, flowers, clouds, crates). Give prefab or asset. Placement is deterministic from seed and respects the terrain.',
    {
      id,
      name: { type: 'string', maxLength: 80 },
      prefab: { type: 'string', enum: PREFABS, description: 'Stylized low-poly prefab to scatter.' },
      asset: { ...asset, description: 'Or a library model to scatter (from find_assets). count x polycount must stay under about 3 million.' },
      zone: { ...zone, description: 'Only place copies on this kind of place (e.g. sidewalk for street trees, park, water for lily pads, underwater for fish). Without it, scatters only use natural ground (land, parks), never roads, sidewalks or buildings.' },
      height,
      count: { type: 'integer', minimum: 1, maximum: 2500 },
      center: { ...vec2, description: '[x,z] area center.' },
      radius: { type: 'number', minimum: 1, maximum: 3000, description: 'Circular area radius.' },
      scale_min: { type: 'number', minimum: 0.05, maximum: 100 },
      scale_max: { type: 'number', minimum: 0.05, maximum: 100 },
      color: { ...color, description: 'Tint (flowers, crystals, mushrooms, clouds...).' },
      min_height: { type: 'number', description: 'Only place where ground height >= this.' },
      max_height: { type: 'number', description: 'Only place where ground height <= this.' },
      max_slope: { type: 'number', minimum: 0, maximum: 3, description: 'Max ground steepness (rise/run). 0.6 keeps trees off cliffs.' },
      avoid_water: { type: 'boolean', description: 'Default true.' },
      altitude: { type: 'number', description: 'If set, place at this absolute height instead of on the ground (clouds, floating things).' },
      seed: { type: 'integer' },
    },
    ['id', 'count', 'center', 'radius'],
  ),
  tool(
    'create_object',
    'Create or replace a single object: a library asset (realistic), a prefab (stylized), or a custom model assembled from primitive parts. Can carry a light, a simple animation and an interaction (interact: mover for anything that moves, door, switch, light, seat, pickup...). Give position, or place to put it relative to another object. The result reports its real footprint (x and z extent, height, facing) and warns about overlaps and sizes or places that make no sense.',
    { ...objectProps, place },
    ['id'],
  ),
  tool(
    'arrange',
    'Place several copies of one object laid out by their real footprints, evenly and without overlapping; the server computes every position. Patterns: row (along a line, or along a street\'s sidewalk), grid (rows and columns, or as many as fit in an area), ring (a circle), around (around another object, each facing it: chairs around a table, benches around a fountain), fill (random spots inside an area or a room, clear of each other and of what is there). The copies are ordinary objects "<id>_1", "<id>_2"...; arranging the same id again replaces the group. The result gives the size of each, where the group stands, and anything it overlaps.',
    {
      id: { ...id, pattern: '^[a-z0-9_]{1,40}$', description: 'Group id: the copies get <id>_1, <id>_2...' },
      object: { type: 'object', description: 'What every copy is: the fields of create_object (asset, height, name, scale, interact, prefab, parts, character, zone...), without id, position and rotation_y.' },
      pattern: { type: 'string', enum: ['row', 'grid', 'ring', 'around', 'fill'] },
      count: { type: 'integer', minimum: 1, maximum: 60, description: 'How many. grid with size and no count: as many as fit.' },
      at: { ...vec2, description: '[x, z]: the middle of the row, grid, ring or area.' },
      target: { ...idRef, description: 'around: the object they surround. ring: centered on it. fill: fill the inside of it (a room built from parts, a plaza).' },
      from: { ...vec2, description: 'row: start [x, z]; with to, the copies are spread evenly from one to the other.' },
      to: vec2,
      along_street: { type: 'boolean', description: 'row: follow the sidewalk at at (a point on it, from find_spots), set back from the curb so the whole footprint stands on it; facing the road unless face says otherwise.' },
      heading: { type: 'number', description: 'Degrees, as rotation_y (0 south, 90 east): row and grid: the direction the row runs (default 90, east-west); ring: where the first copy goes; fill with size: the area\'s turn.' },
      rows: { type: 'integer', minimum: 1, maximum: 30 },
      columns: { type: 'integer', minimum: 1, maximum: 30 },
      size: { ...vec2, description: 'grid / fill: the area [width, depth] in meters, centered at at.' },
      radius: { type: 'number', minimum: 0.5, maximum: 500, description: 'ring: the circle (default: just enough). fill: a round area.' },
      gap: { type: 'number', minimum: -1, maximum: 100, description: 'Meters between neighbouring footprints (defaults: row 0.4, grid 0.6, ring 0.4, fill 0.5). around: between each copy and the target (default 0.05; negative tucks chairs under the table).' },
      face: { anyOf: [{ type: 'string', enum: ['target', 'center', 'away', 'out', 'same', 'road', 'along', 'random', 'north', 'south', 'east', 'west'] }, { type: 'number' }], description: 'Which way they face. around and ring: target / center (default) or out. row and grid: default toward the speaker\'s side (along a street: road); along = down the line; a compass side or rotation_y degrees. fill: random (default), same, or a direction.' },
      y: { type: 'number', minimum: -50, maximum: 500, description: 'Height above the ground (default 0).' },
      seed: { type: 'integer' },
    },
    ['id', 'object', 'pattern'],
  ),
  tool(
    'create_city',
    'Create or replace a whole city district: a street grid with roads, lane markings, crosswalks and sidewalks, buildings of varied heights (realistic cities assemble them from 3D kit pieces by district style: limestone, brick and terracotta with deep windows, stone bases and cornices, Art Deco setback towers with crowns, glass curtain walls, storefronts with signs; rooms behind the windows light up at night), street lamps, traffic signals, street-name signs, bins, newspaper boxes, hydrants, parked cars and parks. read_guide "cities" for district and street styles. Sits on the ground at its center and flattens the terrain under itself. Each side is about blocks x (block_size + road_width) meters.',
    {
      id,
      name: { type: 'string', maxLength: 80 },
      center: { ...vec2, description: '[x,z] center of the city.' },
      blocks_x: { type: 'integer', minimum: 1, maximum: 14, description: 'Blocks east-west. Small area 2-3, neighborhood 4-6, city 8-14.' },
      blocks_z: { type: 'integer', minimum: 1, maximum: 14, description: 'Blocks north-south.' },
      block_size: { type: 'number', minimum: 40, maximum: 200, description: 'Block edge in meters. Default 90.' },
      road_width: { type: 'number', minimum: 8, maximum: 30, description: 'Default 16.' },
      floors_min: { type: 'integer', minimum: 1, maximum: 40, description: 'Default 3.' },
      floors_max: { type: 'integer', minimum: 1, maximum: 90, description: 'Default 14. Towers above about 10 floors get glass facades.' },
      downtown: { type: 'number', minimum: 0, maximum: 1, description: 'How strongly buildings get taller toward the center. Default 0.6.' },
      district: { type: 'string', enum: Object.keys(DISTRICTS), description: `Architecture. ${Object.entries(DISTRICTS).map(([k, v]) => `${k}: ${v.replace(/^[^:]*: /, '')}`).join('; ')}. Default mixed.` },
      street_style: { type: 'string', enum: Object.keys(STREET_STYLES), description: 'Street lamps: auto (default: ornate double-globe cast iron with banners in historic and Deco streets, modern LED poles by towers, cobra heads in industrial streets), ornate, modern or cobra everywhere.' },
      look: { type: 'string', enum: ['realistic', 'stylized'], description: 'Default realistic. Use stylized for stylized, low-poly or cartoon profiles.' },
      park_ratio: { type: 'number', minimum: 0, maximum: 0.6, description: 'Share of blocks that become parks. Default 0.1.' },
      street_props: { type: 'boolean', description: 'Lamps, bins, hydrants, benches, manholes. Default true.' },
      parked_cars: { type: 'boolean', description: 'Default true.' },
      traffic: { type: 'boolean', description: 'Cars driving in the lanes (uses the city\'s car models). Default true for realistic cities.' },
      traffic_speed: { type: 'number', minimum: 0, maximum: 3, description: 'Traffic speed factor, 1 = normal, 0 = every car stands still.' },
      traffic_phase: { type: 'number', description: 'Set by focus mode (keeps cars from jumping when the speed changes). Leave it alone.' },
      traffic_density: { type: 'number', minimum: 0.2, maximum: 3, description: 'How many cars drive around, 1 = normal (about one car per two lanes of a block side), 2 = busy, 0.4 = quiet.' },
      traffic_lights: { type: 'boolean', description: 'Traffic lights at the four-way intersections (default true). false makes them all-way stops.' },
      props_version: { type: 'integer', minimum: 1, maximum: 100, description: 'Set by the server. Leave it alone.' },
      seed: { type: 'integer' },
      props: {
        type: 'object',
        additionalProperties: false,
        description: 'Swap the street props for library models (all of that kind in this city). tree and person add street trees and standing people; walker adds people walking around the blocks (needs an animated model with a walk animation); car is parked cars and, unless traffic is set, also the driving cars; traffic sets the driving cars only.',
        properties: Object.fromEntries(['lamp', 'bin', 'hydrant', 'bench', 'manhole', 'car', 'shrub', 'tree', 'person', 'walker', 'traffic'].map((k) => [k, {
          type: 'object',
          additionalProperties: false,
          properties: {
            asset,
            height: { type: 'number', minimum: 0.02, maximum: 60 },
            scale: { type: 'number', minimum: 0.05, maximum: 20 },
            yaw: { type: 'number', description: 'Degrees to turn the model if it is not modeled facing +Z.' },
            variants: {
              type: 'array',
              maxItems: 6,
              description: 'More models of the same kind, mixed in for variety.',
              items: { type: 'object', additionalProperties: false, properties: { asset, height: { type: 'number', minimum: 0.02, maximum: 60 }, scale: { type: 'number', minimum: 0.05, maximum: 20 }, yaw: { type: 'number' } }, required: ['asset'] },
            },
          },
          required: ['asset'],
        }])),
      },
      prop_overrides: {
        type: 'object',
        description: 'Single street props swapped or removed (from focus mode), keyed "<kind>:<index>" (kinds include walker and traffic).',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          properties: {
            asset,
            height: { type: 'number', minimum: 0.02, maximum: 60 },
            hidden: { type: 'boolean' },
            speed: { type: 'number', minimum: 0.3, maximum: 4, description: 'walker: walking speed m/s' },
            phase: { type: 'number', description: 'walker: set by focus mode with speed (keeps the walker from jumping). Leave it alone.' },
          },
        },
      },
      surfaces: {
        type: 'object',
        additionalProperties: false,
        properties: { road: { type: 'string', enum: Object.keys(ROAD_SURFACES) }, sidewalk: { type: 'string', enum: Object.keys(SIDEWALK_SURFACES) } },
      },
      overrides: {
        type: 'object',
        description: 'Per-building restyles keyed by building key (from focus mode).',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          properties: {
            style: { type: 'string', enum: Object.keys(BUILDING_STYLES) },
            floors: { type: 'integer', minimum: 1, maximum: 90 },
            windows: { type: 'string', enum: Object.keys(WINDOW_TYPES) },
            ground: { type: 'string', enum: Object.keys(GROUND_TYPES) },
            wall: { type: 'string', enum: Object.keys(WALL_TEXTURES) },
            balconies: { type: 'boolean' },
            awnings: { type: 'boolean' },
            hidden: { type: 'boolean', description: 'Leave the lot empty (e.g. for a scanned or library building placed there with create_object).' },
          },
        },
      },
    },
    ['id', 'center', 'blocks_x', 'blocks_z'],
  ),
  tool(
    'find_spots',
    'Get valid positions of one kind of place near a point, instead of guessing coordinates: sidewalk (benches, bins, lamps, street trees, people), parking (parked cars), road (driving vehicles), park, plaza, crosswalk, rooftop, water (boats, ducks), underwater (fish), land. Each spot has position (y already on the surface), rotation_y (along the road or curb), and for sidewalks faces_road_deg.',
    {
      zone: { ...zone, description: 'Kind of place.' },
      near: { ...vec2, description: '[x,z] to search around. Usually the speaker position or where they aim.' },
      radius: { type: 'number', minimum: 2, maximum: 1500 },
      count: { type: 'integer', minimum: 1, maximum: 100 },
      spacing: { type: 'number', minimum: 0.3, maximum: 200, description: 'Minimum distance between spots in meters. Default 3.' },
      seed: { type: 'integer' },
    },
    ['zone', 'near'],
  ),
  tool(
    'describe_area',
    'Describe what is around a point: which kinds of places (road, sidewalk, park, building, water, land...) and how much of each, the nearest point of each, and which entities; the objects there with their footprints (center, size [w, d, h], facing), pairs that overlap, and the largest open spots (center and radius of clear ground). Use it to understand a spot before building there.',
    {
      center: vec2,
      radius: { type: 'number', minimum: 5, maximum: 2000 },
    },
    ['center', 'radius'],
  ),
  tool(
    'look',
    'See your work: a picture (about 1000 px wide, about 800 input tokens, about a cent) of part of the world, drawn by the creator\'s browser, with outlines and id labels on the objects. Use it once after building something sizeable (a room, a group, a street, a scene) to compare it with the request, then fix overlaps, sizes, spacing and facing. Not after small edits; at most 3 per request. Without at it frames everything this request built or changed. With no creator online it returns the layout as text.',
    {
      at: { anyOf: [idRef, { type: 'array', items: idRef, minItems: 1, maxItems: 40 }, vec2, vec3], description: 'What to frame: an entity id, a list of ids, or a point [x, z]. Default: what this request built or changed.' },
      mode: { type: 'string', enum: ['top', 'perspective', 'player'], description: 'top: straight down, north up, with a meter grid and scale bar (layout, spacing, overlaps). perspective (default): from above at an angle (sizes, heights, the look). player: what the speaker sees now.' },
      from: { anyOf: [{ type: 'string', enum: ['north', 'south', 'east', 'west', 'north-east', 'north-west', 'south-east', 'south-west', 'speaker'] }, vec3], description: 'perspective: the side the camera looks from, or a point [x, y, z]. Default: the speaker\'s side.' },
      elevation: { type: 'number', minimum: 5, maximum: 80, description: 'perspective: degrees above the horizon. Default 35.' },
      radius: { type: 'number', minimum: 1, maximum: 1500, description: 'Meters around the center to show. Default: what fits the ids, or 12.' },
      labels: { type: 'boolean', description: 'Outlines and id labels. Default true.' },
      inside: { type: 'boolean', description: 'A room built from parts that has things in it is seen from inside (top: its ceiling cut away; perspective: from a corner at eye height). false = its outside.' },
    },
    [],
  ),
  tool(
    'find_assets',
    'Search the model libraries (results marked animated: true come with animations such as idle, walk, run; prefer those for animals, people and creatures that should move): Poly Haven (about 500 photo-scanned props: furniture, lamps, street props, containers, tools, plants, rocks; no cars or people) and, when connected, Sketchfab (free CC0 / CC-BY models of almost anything: trees, cars, people, animals, fish, buildings) and Poly Pizza (source "polypizza": light low-poly CC0 / CC-BY models, good for stylized worlds). Smithsonian 3D (source "smithsonian") has CC0 museum photo scans in real size: fossils, skeletons, spacecraft, sculpture, historic objects; heavy, so use one as a centerpiece, never many. Photoreal scans (source "scans", ids "sc:<slug>"; a general search lists the best two) are real places and objects captured as Gaussian splats and imported on this server: they look like photographs, but their light is baked in (they fit best at a time of day like the one they were captured at, or overcast; at night they go dim with the world), players walk through them (no collisions yet), they never break, cannot move, animate or be used, each is a big download (at most 6 per world, never scattered or as city props), and the classic WebGL renderer shows only a faint box; a place scan is placed as one object, like a building. Returns asset ids with polycount, download size, type (building, prop, vehicle, creature, plant) and, where measured, size: "w × d m, h m tall" (width across its front, depth front to back, height) at the height it gets by default, or "footprint w × d m per meter of height" for models that need a height. Every model stands on the middle of its base; at rotation_y 0 its front faces south (+Z).',
    {
      query: { type: 'string', maxLength: 120, description: 'Keywords, e.g. "wooden bench", "oak tree", "sedan car", "pedestrian woman", "koi fish".' },
      animated: { type: 'boolean', description: 'Only models with animations (for animals, people, creatures).' },
      source: { type: 'string', enum: ['all', 'polyhaven', 'sketchfab', 'packs', 'polypizza', 'smithsonian', 'objaverse', 'scans'], description: 'Default all. scans: only the photoreal scans imported on this server (results with source "scans"; query "scan" lists them all). objaverse: only the big unvetted library (about 700,000 community models; results with source "objaverse"). packs: only the local model packs on this server (results with source "pack": stylized low-poly sets with matching looks, instant, no download limits).Sketchfab has far more (trees, cars, people, animals, buildings) but quality varies: prefer few faces and small downloads.' },
      limit: { type: 'integer', minimum: 1, maximum: 12 },
    },
    ['query'],
  ),
  tool(
    'find_animations',
    'Search the animation library for a motion a character or humanoid model should perform: dances, gestures, sports, everyday actions, sitting, climbing, fighting, acrobatics, styles of walking (motion capture and hand-made clips; whole words are matched, with synonyms). Returns ids to use as clip. Call it before create_animation.',
    {
      query: { type: 'string', maxLength: 120, description: 'What the body does, in a few plain words: "wave", "sit on the ground", "cartwheel", "salsa dance", "punch", "drink from a bottle".' },
      kind: { type: 'string', enum: ['locomotion', 'idle', 'gesture', 'dance', 'action', 'sit', 'combat'], description: 'Only clips of this kind.' },
      limit: { type: 'integer', minimum: 1, maximum: 12 },
      show_keyframes: { type: 'boolean', description: 'Also return the keyframes of built-in and custom (procedural) matches, to adapt in create_animation.' },
    },
    ['query'],
  ),
  tool(
    'create_animation',
    'Write a new animation as a few keyframes on a standard humanoid figure, when find_animations has nothing that fits. It plays on every character and humanoid model, is saved for all worlds, and is found by find_animations from then on. Returns its id ("custom/<name>") to use as clip. It is an approximation of real motion: say so.',
    PROC_SCHEMA,
    ['name', 'duration', 'keyframes'],
  ),
  tool(
    'edit_animation',
    'Make a new clip from an existing one, which stays as it is: a part of it (in / out), faster or slower (speed), looped, mirrored, upper body only, or with offsets added at some moments (layer: "raise the arm a bit from 2.0 s to 3.5 s"). Works on recorded, generated and editor-made clips; for a procedural clip it retimes or mirrors its keyframes. Returns the new id to use as clip.',
    EDIT_TOOL_SCHEMA,
    ['from'],
  ),
  ...(MOTION_GEN
    ? [
        tool(
          'generate_animation',
          'Make a new animation of real-looking motion from a sentence, with the text-to-motion model on this server (trained on studio motion capture): dances, sports, exercise, everyday and expressive actions, up to 10 s. Use it when find_animations has no recorded clip that fits. It takes about half a minute (the game tells the speaker). Returns its id ("generated/<name>") to use as clip on any character or humanoid model; find_animations finds it from then on. Only the creator of the world can use it.',
          {
            prompt: { type: 'string', minLength: GEN_LIMITS.prompt[0], maxLength: GEN_LIMITS.prompt[1], description: 'One plain sentence about how one person\'s body moves, in physical terms: "A person twerks, squatting low with hands on the knees and bouncing the hips quickly." No names, places, story or objects in the hands.' },
            duration: { type: 'number', minimum: GEN_LIMITS.duration[0], maximum: GEN_LIMITS.duration[1], description: 'Seconds of motion. Default 8 for loops, 5 otherwise.' },
            loop: { type: 'boolean', description: 'true: repeats seamlessly (dances, idles, exercise); false: plays once (a gesture, sitting down, a fall). Default true for dances.' },
            name: { type: 'string', maxLength: GEN_LIMITS.name, description: 'Short searchable name, e.g. "twerk", "drunk stumble". Default: from the prompt.' },
          },
          ['prompt'],
        ),
      ]
    : []),
  tool(
    'set_player_abilities',
    'How every player on foot moves in this world: flying, jump height, double jump, speed, gravity. "Give me a jetpack" = fly "jetpack"; "let me fly" = fly "free"; "double jump" = jumps 2; "super speed" = speed 3; "low gravity" / "moon gravity" = gravity 0.2; "I want to jump over houses" = jump 12. Only the fields you pass change; reset true puts everything back to normal first. The current values are in the world summary (Environment, player_abilities).',
    {
      fly: { type: 'string', enum: ['off', 'jetpack', 'free'], description: 'jetpack: hold Space to rise, let go to fall. free: hold Space in the air (or press it again) to take off, then Space up, C down, no falling; landing walks again. off: no flying.' },
      jump: { type: 'number', minimum: 0.2, maximum: 200, description: 'Jump height in meters. Normal is about 1.' },
      jumps: { type: 'integer', minimum: 1, maximum: 10, description: 'Jumps in a row before landing: 2 = double jump.' },
      speed: { type: 'number', minimum: 0.2, maximum: 20, description: 'Walk and run speed multiplier. 1 = normal (run 6 m/s).' },
      gravity: { type: 'number', minimum: 0.02, maximum: 5, description: 'Gravity multiplier for players. 1 = normal, 0.16 = the Moon.' },
      reset: { type: 'boolean', description: 'Back to normal first; other fields in the same call then apply.' },
    },
    [],
  ),
  tool(
    'set_profile',
    "Change the world's style profile (the setup answers), for example when the creator wants the whole world to become cyberpunk or low-poly. Only the fields you pass change.",
    {
      what: { type: 'string', maxLength: 200 },
      style: { type: 'string', maxLength: 200 },
      size: { type: 'string', maxLength: 200 },
      setting: { type: 'string', maxLength: 200 },
      walkable: { type: 'string', maxLength: 200 },
      gameplay: { type: 'string', maxLength: 200 },
      notes: { type: 'string', maxLength: 600, description: 'Extra direction: era, mood, palette, references.' },
    },
    [],
  ),
  tool(
    'update_entity',
    'Change some fields of an existing entity (any kind). Fields in "set" replace the old values (arrays such as parts or features are replaced whole). Position/rotation/scale-only changes glide smoothly. To recolor, move or resize a few parts of an object built from parts, use part_changes instead of sending every part again. To move an object next to, onto or against another one, use place. When an object moves, turns or changes size the result reports its new footprint and any overlaps.',
    {
      id,
      set: { type: 'object', description: 'Partial fields using the same names as the create tool for that entity kind.' },
      part_changes: {
        type: 'object',
        description: 'Objects built from parts: changes to single parts by index (0-based, in the order of parts), each merged into that part: {"0": {"color": "#5b7fa6"}, "3": {"color": "#5b7fa6"}, "7": {"position": [0, 1.2, 0]}}. Much quicker than resending parts.',
        additionalProperties: { type: 'object' },
      },
      place: { ...place, description: 'Objects: move it next to, on or against another object (as in create_object); position and rotation_y come from the footprints. A rotation_y in set is used as its face.' },
    },
    ['id'],
  ),
  tool(
    'set_rules',
    `Game logic: add, replace or delete rules of the form "when <trigger>, do <actions>" (at most ${MAX_RULES} per world). The server runs them for everyone; they are saved with the world. The result repeats each rule in plain words: check that it says what was meant.`,
    setRulesInput,
    [],
  ),
  tool(
    'give_item',
    'Give players an item they hold and use: a gun, sword, grenade, flashlight or anything composed from tool actions. It is made (preset alone is enough: it comes with a built-in model) and put straight into their hand. Use this for "give me a gun"; use create_object with tool for items lying in the world.',
    giveItemInput,
    [],
  ),
  tool(
    'set_game',
    'Fighting settings of the world: pvp (players can hurt each other; off by default), player health, respawn time.',
    setGameInput,
    [],
  ),
  tool(
    'set_destruction',
    'Destruction (on by default: shots and blasts damage and break things, saved until repaired): switch it on or off for the world, protect things from it, say what something is made of, or repair things. Read the "destruction" guide first.',
    setDestructionInput,
    [],
  ),
  tool(
    'remove_entities',
    'Remove entities by id. They dissolve out.',
    { ids: { type: 'array', items: id, minItems: 1, maxItems: 200 } },
    ['ids'],
  ),
  tool(
    'clear_world',
    'Remove every entity, returning to the empty void. Use only when the speaker clearly asks to start over.',
    { reset_environment: { type: 'boolean', description: 'Also reset the sky to the default void. Default true.' } },
    [],
  ),
  tool(
    'get_entities',
    'Read the full current definition of entities (e.g. all parts of an object) before editing them. Objects also get footprint: center [x, z], size [w, d, h], y range, faces, clear (meters of free space beside its front, back, left and right, left and right as seen from its front; walls count) and overlaps.',
    { ids: { type: 'array', items: id, minItems: 1, maxItems: 20 } },
    ['ids'],
  ),
  tool(
    'teleport_players',
    'Fly players to a new viewpoint (e.g. "take me to the summit", "show me the view"). The camera glides there.',
    {
      who: { type: 'string', enum: ['speaker', 'everyone'] },
      position: vec3,
      look_at: vec3,
    },
    ['who', 'position'],
  ),
  ...SCRIPT_TOOLS, // write_script, attach_script, remove_script, test_script, get_script_log, set_world_access
];

// ---- The assistant's instructions ------------------------------------------------------------
// SYSTEM_PROMPT is the compact core sent with every request. Reference material that only some
// requests need lives in GUIDES and is read on demand with the read_guide tool. Both are fixed for
// the life of the process, so tools + system are byte-identical on every request and are read from
// the prompt cache (builder.js); a guide, once read, stays in the conversation (cached too).

// The look: grade, haze, fog and wet weather (public/js/realism.js).
const LOOK_GUIDE = `# The look: light, mood, weather
The picture is graded like a photograph: a filmic tone curve, exposure set for the time of day (the camera also adapts a little to bright and dark scenes), and a color grade that follows the sun and clouds. Distant things fade into the sky's color, so depth comes by itself.
- mood: "auto" (default) follows the sun: crisp at noon, warm light and cool shadows at golden hour, cool with warm lamps at night, soft and grey when clouds pass 0.6. Set it to hold a look: "overcast" (soft, nearly shadowless light under a grey sky; it dims the sun and clouds the sky), "moody" (cinematic: desaturated, contrasty, cool shadows, warm lights), "golden", "noon", "night", "neutral".
- haze is depth: 0.1 crisp mountain air, 0.2 default, 0.35-0.5 a hazy city or summer evening, 0.7+ smog.
- fog_density with fog_height: fog that thins upward. fog_height 20-60 lays mist in valleys and over water; 400 (default) is an even fog.
- wetness and puddles: wet roads, sidewalks and ground after rain (darker, glossy, puddles that mirror the sky and the street). There is no falling rain; pair it with clouds, a mood and a low sun.
- Photographed skies: {"sky":"hdri","hdri":"golden_hour"} (or clear_sunset, dusk, night, moonrise, overcast, partly_cloudy, misty_morning) gives a real sky with its own sun height and light; sun_azimuth turns it. Back to the physical sky: {"sky":"atmosphere"}.
- Recipes: rainy evening city {"sun_elevation":2,"clouds":0.8,"mood":"moody","wetness":1,"puddles":0.6,"haze":0.4}; wet night streets {"sun_elevation":-12,"wetness":0.9,"puddles":0.5}; grey day {"mood":"overcast","haze":0.35}; morning valley mist {"sun_elevation":6,"fog_density":0.006,"fog_height":30,"haze":0.35}; golden hour {"sun_elevation":5,"sunset_vividness":1.5,"haze":0.3}; clear noon {"sun_elevation":60,"haze":0.15}.
- exposure and glow only fix a picture that is still too bright, too dark or haloed.`;

export const GUIDES = {
  cities: `# Cities (create_city)
- Buildings are generated from 3D kit pieces (real window depth, frames and sashes, sills, piers, cornices, stone bases, storefronts with signs and awnings, rooftop plant, water towers), weathered with grime and rain streaks. Pick the look with district: "historic" (limestone Chicago-school offices, brick, terracotta; tall ones become Art Deco), "deco" (Art Deco setback towers with pyramid, stepped or lantern crowns among stone and brick), "modern" (concrete, plaster, glass curtain-wall towers), "industrial" (brick and block warehouses with steel windows and loading doors), "downtown" (a dense Loop: glass towers, Deco, stone offices), "mixed" (default: towers and Deco in the middle, historic around, industrial at the edge). floors_max 30-45 and downtown 0.7-0.9 give a tall street canyon.
- street_style sets the lamps: "auto" (by district), "ornate" (cast-iron double globes with banners), "modern" (LED poles), "cobra" (cobra heads). Traffic signals on mast arms with street-name blades, crosswalks, stop bars, double yellow lines, "ONLY" arrows, patched and cracked asphalt and gutters come with every realistic city.
- One building: overrides["<key>"] (keys from focus mode or describe_area): style (${Object.keys(BUILDING_STYLES).filter((k) => BUILDING_STYLES[k].family !== 'photo').join(', ')}), floors, wall, windows, ground, awnings, balconies. The old photo-textured towers (tower_018 ... tower_025) are still there by name.
- Scanned or library buildings (find_assets "building facade"): set overrides["<key>"] = {"hidden": true} to empty that lot, then create_object the model there at its real height. Generated buildings stay destructible; library ones break like objects.
- Wet streets after rain: set_environment wetness and puddles.
`,
  characters: `# Characters (realistic people)
- When a realistic person or NPC is needed and the speaker names no particular model, place a character instead of a library model: create_object with character {"base":"john"} (a man) or {"base":"jane"} (a woman), no asset and no height. Give it a name ("the baker", "Anna"). Characters stand, walk, run, talk and sit with the shared animations (clip "talk" or "sit" for those; idle, walk and run are automatic from the behavior) and take behaviors like any creature.
- Change them with update_entity set {"character": {...}}: modifiers merge with the current ones, so pass only the ones that change, and read the current values in the world summary. Move a value by about 0.3 for "a bit", 0.6 for plain requests ("taller") and 1 for "very" or "much"; stay inside each range. Players can also edit every slider themselves in focus mode.
- Faces: "make her smile", "look sad", "angry face", "he should look surprised" = update_entity set {"character": {"expression": {"name": "<preset>"}}} with the closest preset from Expressions below (smile, happy, laugh, sad, angry, surprised, scared, disgusted, thinking, wink, bliss...); "a little" = intensity 0.4-0.6, "very" = 1 (default) to 1.2; "stop smiling" / "normal face" = {"name": "neutral"}. A face no preset has can be built from units ({"units": {"JawDrop": 0.4, ...}}). Expressions crossfade, hold while the character walks, and blinking and eye contact happen by themselves.${DEV_ADULT ? ` Mature expressions ("pleasure", "ahegao") exist only when the world has mature content on (set_world_access mature, the creator only, never on your own initiative) and only for adult characters (age 18 or more); the game refuses them otherwise: tell the speaker why and never change a character's age to get around it.` : ''}
- From words to modifiers: "taller"/"shorter" = the main height modifier; "older"/"younger" = age (0.5 is about 25, 0.75 about 55, 1 about 90); "skinny"/"thin" = weight down (and muscle a little down); "fat", "heavy", "chubby" = weight up; "muscular", "athletic", "buff" = muscle up; "more feminine/masculine" = gender; "broad shoulders" = the torso or shoulder width modifiers; "long legs", "short arms" = the leg / arm length modifiers; face words go to their group: "hooked nose" = nose hump up (and nose point down a little), "big nose" = nose scale up, "small chin", "square jaw", "high cheekbones", "full lips", "big ears", "wide-set eyes" and so on to the matching nose, chin, jaw, cheek, mouth, ear and eye modifiers. Combine a few modifiers for a description ("a tall, skinny old man" = height, weight and age).
- "Darker" or "lighter skin" = the next skin tone in the list below (light to dark), or any "#rrggbb" skin color; a photo skin gives real skin detail (its gender and age variant follows the body). Features of an ancestry = the African / Asian / Caucasian mix (they sum to 1) plus a fitting skin. Eye color = eyes. Hair: a hair style or "none", and hair_color ("#e8d08a" blond, "#2a1d16" black, "#6b3e26" brown, "#a33a1d" red, "#bdbdbd" grey).
- People stay human: every modifier has a human range (listed below), the age limits height, muscle and weight (children are small and neither bodybuilders nor obese), and when many strong features are stacked on the face or body the game scales them down together and tells you so in the result. So for a striking look push two or three features, not twenty. Children: age 0.1 to 0.34 (5 to 17). Only when the speaker wants a non-human body (orc, giant, caricature) set "unrealistic": true.
- Clothes is the whole outfit, so list everything they should wear, from the wardrobe below: either an outfit, dress or costume, or a top and a bottom; plus shoes, and any hat, glasses, beard or accessory. To recolor a piece give { "id": name, "color": "#rrggbb" } ("a red dress" = a dress from the list with color "#c0182a"); a plain name keeps its own colors. Pick by the words in the names ("suit", "emt_uniform", "kimono", "viking", "helmet", "sunglass"); take the cut for the body's sex where a name says male or female. For a role with no exact costume (say a police officer) combine the closest pieces (a dark shirt or suit jacket tinted navy "#1b2a4a", dark trousers, boots, a cap) and say it is an approximation. "Beard", "moustache", "glasses", "hat" = add that item to the current clothes list (read it in the world summary), keeping the rest.
- People inside furniture ("standing in the table up to the waist", "sitting at the table with the legs under it", "lying in the bed"): put the person exactly there (position y is the height over the ground, e.g. the mattress top) with collide false (create_object, or update_entity set {"collide": false}) and behavior {"type":"none"}, so nothing pushes them out and players walk through them while the furniture stays solid. Any object can have collide false (walk-through curtains, ghost walls); shots still hit it. The creator can do it by hand too: focus mode, Move, N (pass-through) and PgUp / PgDn.
${characterPrompt()}`,
  animations: `# Animations (any motion on any humanoid)
- When the speaker wants a character, a person model or an NPC to DO something ("make her wave", "he should sit on the ground", "do a backflip", "make them dance salsa", "play guitar"): call find_animations with a few plain words for the motion, pick the best result, and set it as clip (update_entity set {"clip": "<id>"}, or clip in create_object). It works on characters and on any humanoid model, whatever its rig. A clip loops while it is set; set clip "" to go back to standing. With a behavior that moves the character the clip plays while it moves, so for an action on the spot also set behavior {"type":"none"}.
${
    MOTION_GEN
      ? `- Order of choice: a recorded clip that fits (motion capture or generated); else generate_animation; hand-written keyframes (create_animation) only for simple holds and gestures (a wave, a nod, a salute), never for a dance or a full-body action: they look robotic. Results marked hand_made are such keyframe clips.
- generate_animation: when the results are for something else, only match part of the request, or are hand_made while a dance or body action is wanted. Write the prompt as one plain sentence about one person's body ("A person twerks, squatting low with hands on the knees and bouncing the hips quickly." "A person stumbles around drunkenly, swaying and almost falling." "A person sits down on a chair and leans back." "A person dances salsa with quick steps and swaying hips."): body parts, direction, tempo; no names, places, story or held objects. Dances and idles loop (loop true, about 8 s); one-off actions play once. It takes about half a minute; the game tells the speaker how long while it works, so your opening sentence only says what you are doing ("Making her twerk."). Then set the returned id as clip (behavior {"type":"none"} for a motion on the spot). If the speaker says it looks wrong, generate again with a more specific sentence (a new id each time). If it answers that the model is not ready, fall back to create_animation for this conversation and say the result is a hand-made approximation. Never answer that an animation does not exist. A dance move is ordinary content.
`
      : `- If nothing fits (the results are for something else, or only match part of the request), write the motion yourself with create_animation, set the id it returns as clip, and tell the speaker it is a hand-made approximation. Never answer that an animation does not exist. A dance move is ordinary content: describe the body movement ("twerk" = deep squat, hands on the knees, the pelvis tilting fast back and forth).
`
  }- Players play clips on themselves with "/emote <name>" or by saying "do the <name>"; you cannot do that for them, tell them the name.
- HOLDING a still pose ("raise her right arm and hold it", "hands on hips", "cross your arms", "kneel there", "stand like a statue") is update_entity set {"pose": ...}, not a clip: ${POSE_GUIDE} Example, right arm straight up over the idle: {"pose": {"joints": {"upperArmR": [0, 0, -170]}, "mask": "upper"}}. It is saved, everyone sees it, and the creator can fine-tune it in focus mode (Pose). It replaces the previous pose: repeat the joints you keep.
- Changing a clip that exists ("make the bounce faster", "only the first two seconds", "loop the part from 3 to 5 s", "mirror it", "raise his arm a bit at the end"): find_animations with show_keyframes to read it, then edit_animation (from: its id; speed multiplies its speed; in / out are seconds of the original; a layer adds offsets in the create_animation joint format) and set the new id as clip. The creator's own clips from the animation editor (focus mode, Animate) are custom/ clips like yours: procedural ones (keyframes) or edits of another clip (edit_of). For new poses inside a procedural clip, write it again with create_animation (same name).
- create_animation format. ${PROC_GUIDE.replace(/\n/g, '\n  ')}
- Worked examples (the built-in clips; find_animations with show_keyframes returns all of them: wave, clap, point, sit on the ground, jumping jacks, hip shake dance, guitar strum, salute):
  hip shake dance: ${JSON.stringify({ duration: BUILTINS.hip_shake.duration, loop: true, keyframes: BUILTINS.hip_shake.keyframes })}
  wave: ${JSON.stringify({ duration: BUILTINS.wave.duration, loop: false, keyframes: BUILTINS.wave.keyframes })}
  sit on the ground: ${JSON.stringify({ duration: BUILTINS.sit_ground.duration, loop: true, keyframes: BUILTINS.sit_ground.keyframes })}`,
  movers: `# Moving parts (movers)
There is one general moving part, and you compose everything that moves from it: a mover is some parts of an object (or the whole object) that turn about an axis, slide by an offset and / or change size, between stops or in a loop. Think "what moves, about what, how far, when", not "is there a type for this".
- interact {"type":"mover","motions":[...]} plus optional stops, duration, easing, loop, pause, locked. Each motion says what moves (parts: indexes of a part-built object; node: the name of a sub-mesh of a library model; neither: the whole object) and how: rotate {"axis","angle","pivot"}, slide [x,y,z], scale. All in the object's own space: x right, y up, z front, meters at scale 1.
- A positive angle turns counter-clockwise seen from the tip of the axis; if a result says it went the wrong way, negate the angle. pivot is where the hinge is: "bottom", "left", "back"... of the moving parts, or a point.
- It rests at its stops (default two: start and end; a lift with three floors has stops [0,0.5,1]). Players press E to send it to the next stop; switches (targets) and rules drive it too; locked true leaves it to those. You move it with update_entity state {"pos": n}.
- loop "pingpong" goes back and forth forever (moving platforms, patrolling lifts); loop "continuous" keeps turning or sliding (fans, windmills, turntables, carousels). E, switches and rules stop and start a loop.
- Players standing on a mover are carried by it (lifts, platforms, turntables), and it pushes them when it moves into them.
- Make the moving thing its own object whenever you can (the lift platform, the bridge deck, the windmill sails): then it needs no parts list, and the frame around it stays a normal solid object.
- Examples. Lift: a platform with motions [{"slide":[0,8,0]}], duration 6. Drawbridge: the deck with [{"rotate":{"axis":"x","angle":80,"pivot":"back"}}], locked, driven by a lever. Sliding secret wall: [{"slide":[3,0,0]}]. Trapdoor: rotate about x at one edge, easing "ease_in". Double gate: two motions, one per leaf, each about y at its outer edge with opposite angles. Moving platform: [{"slide":[0,0,12]}], loop "pingpong", duration 5, pause 1. Fan or windmill: [{"rotate":{"axis":"z","angle":360}}], loop "continuous", duration = seconds per turn, easing "linear". Rising pillar: [{"scale":[1,4,1]}] (things grow from their foot). Pendulum: rotate about z at "top", loop "pingpong".
- "door" stays the ready-made mover for ordinary doors (it finds the hinge and swings away from whoever opens it): use it for doors, and a mover for everything else.`,
  rules: `# Game logic (rules)
set_rules gives the world rules of the form {"id", "when": {trigger}, "if": [conditions], "do": [actions]}. The server runs them for every player and saves them with the world. The pieces are few and general; combine them.
- Triggers (when.on): "use" (a player presses E on target; this makes any object usable), "enter" / "leave" (a walking player and a zone), "touch" (a walking player touches or stands on target), "timer" (every N s; after N s from the game start; or name + at: a named timer reaches a time), "state" (target becomes open / closed / on / off / a stop number), "placed" (a pickup comes to rest in a zone; item names which one), "players" (count is reached), "start" (the game starts or restarts), "score" (the counter var reaches at).
- Zones: {"of":"<object id>","radius":3} around an object, {"at":[x,y,z],"radius":4} at a free spot, or "size":[x,y,z] for a box. Positions in rules are [x, y above the ground, z].
- Actions (do[].action): "set" (target; to: open, close, on, off, toggle, next, prev, hidden, shown or a stop number), "teleport" (to: a point or an object id; target moves an object instead of a player), "launch" (velocity in m/s; target throws a pickup instead), "spawn" (a copy of the object template at a place, optionally with velocity; give the original template true to keep it hidden), "remove" (target disappears until the game restarts), "say" (text; style info, announce, win or lose; who; speak), "effect" (ring, burst, flash, beam), "environment" (set, as in set_environment), "score" (var; add or value; scope player, global or everyone), "checkpoint" and "respawn", "timer" (name; do start, stop or reset; seconds makes it a countdown), "restart".
- Counters are just names: score, keys, lap, lives. Each player has their own unless scope is "global". Conditions: {"var":"keys","is":">=","value":3} or {"target":"gate","state":"open"}. Texts may contain {player}, {time} and any counter such as {score}.
- who is the player who triggered the rule unless it says "everyone". Flying (build mode) players do not set off zones or touches: tell the creator to walk (G) to try the game.
- Limits that keep worlds running: at most 60 rules; a rule fires at most a few times a second (cooldown); a rule may not trigger itself, and state rules may not form a loop (for anything that repeats use a timer rule with "every"); at most 30 spawned things live at once.
- After set_rules, read its result: it repeats each rule in plain words and notes what is missing (an object without the needed interaction, an unknown id). Fix those in the same turn.
Worked examples (change ids and numbers):
- Trampoline or jump pad: {"id":"bounce","when":{"on":"touch","target":"trampoline"},"do":[{"action":"launch","velocity":[0,14,0]}],"cooldown":0.3}. A launch pad that throws forward: velocity [0,10,-20].
- Teleporter: {"id":"tp_a","when":{"on":"enter","zone":{"of":"pad_a","radius":1.5}},"do":[{"action":"teleport","to":"pad_b"},{"action":"effect","effect":"beam","target":"pad_b"}]}, and the same from pad_b to pad_a for a pair.
- Key opens the gate: the key is a pickup, the gate a locked mover (or door): {"id":"key_gate","when":{"on":"placed","zone":{"of":"pedestal","radius":1.5},"item":"key"},"do":[{"action":"set","target":"gate","to":"open"},{"action":"say","text":"The gate opens.","who":"everyone"}]}.
- Lever lowers the drawbridge: give the lever {"type":"switch","targets":["bridge"],"action":"open"}; or, for anything a switch cannot do, a rule: {"id":"lever_bridge","when":{"on":"use","target":"lever"},"do":[{"action":"set","target":"bridge","to":"toggle"}]}.
- Collect coins: per coin {"id":"coin_1","when":{"on":"touch","target":"coin_1"},"do":[{"action":"remove","target":"coin_1"},{"action":"score","add":1},{"action":"effect","effect":"burst"}]}, plus {"id":"all_coins","when":{"on":"score","at":5},"do":[{"action":"say","text":"{player} found every coin!","style":"win","who":"everyone"}]}.
- Race with checkpoints (counter "cp" says which gate is next): start gate {"when":{"on":"enter","zone":{"of":"start_gate","radius":3}},"if":[{"var":"cp","is":"==","value":0}],"do":[{"action":"score","var":"cp","value":1},{"action":"timer","do":"start"},{"action":"checkpoint"}]}; each checkpoint n the same with "if" cp == n, setting cp to n+1 and a checkpoint; the finish with "if" cp == last: [{"action":"timer","do":"stop"},{"action":"say","text":"{player} finished in {time}!","style":"win","who":"everyone"},{"action":"score","var":"cp","value":0}].
- The floor is lava: {"id":"lava","when":{"on":"touch","target":"lava_floor"},"do":[{"action":"respawn"},{"action":"say","text":"Too hot!"}]}, with checkpoint rules on the safe platforms.
- A cannon: {"id":"fire","when":{"on":"use","target":"cannon"},"do":[{"action":"spawn","template":"cannonball","velocity":[0,9,-25]},{"action":"effect","effect":"flash"}]}, where cannonball is a pickup with template true.
- Night falls after five minutes: {"id":"dusk","when":{"on":"timer","after":300},"do":[{"action":"environment","set":{"sun_elevation":-12},"seconds":20}]}.`,
  control: `# Movement and control
Anything can be made controllable: a player looks at it, presses E to take control and E to leave. There are no fixed vehicle classes. You compose how it moves from a few independent settings in interact.control, on any object (a library model, a prefab, or something you build from parts):
- type "vehicle" = they sit in or on a thing; type "mount" = they ride an animal (its walk, run and fly animations play).
- medium = what it rests on and moves through: "ground", "air", "water", "underwater", "space", or a list. Flying is ordinary movement through the medium air; a boat is ordinary movement in the medium water.
- axes = which movements exist: "forward", "yaw" (turn), "strafe" (sideways), "vertical" (up and down), "pitch" (the mouse steers the nose), "roll". Adding up and down control is adding "vertical".
- style "arcade" (default, easy) or "sim" (lift needs speed, stall, banked turns). gravity "on" / "off" / "while_idle". hover true (holds its altitude). hover_height (floats that far above the surface).
- speed, accel, turn, climb, boost, seats, camera, and visual hints (spin_parts for propellers and rotors, bank_in_turns, pitch_with_climb, flap for a mount's flying animation, bob).
The keys follow from the axes by themselves (W/S, A/D, Space/C up and down, mouse, Shift boost), and the game shows them when a player takes control; the tool result lists them, so you can tell the player in a few words.
Think in these terms instead of looking for a ready-made vehicle: what does it move through, which movements does it need, does it fall. Worked examples (the control object; add speed and seats to taste):
- Plane: {"medium":"air","axes":["forward","yaw","pitch","vertical"],"speed":60,"visual":{"bank_in_turns":true,"pitch_with_climb":true,"spin_parts":true}}. It taxis on the ground and takes off with Space or by pulling up.
- Helicopter or drone: {"medium":"air","hover":true,"axes":["forward","strafe","vertical","yaw"],"visual":{"spin_parts":true}}.
- Boat or ship: {"medium":"water","visual":{"bob":true}} on a water zone. It stays on the surface and stops at the shore.
- Flying car: {"medium":["ground","air"],"axes":["forward","yaw","vertical"]}: drives, and Space lifts it off.
- Hoverboard, speeder, hovercraft: {"medium":["ground","water"],"hover_height":0.5,"axes":["forward","yaw","strafe"]}.
- Submarine: {"medium":["underwater","water"],"axes":["forward","yaw","vertical","pitch"]} (leave "water" out and it never surfaces).
- UFO: {"medium":["air","space"],"hover":true,"gravity":"off","axes":["forward","strafe","vertical","yaw"],"speed":80,"accel":60}.
- Spaceship: {"medium":["space","air"],"axes":["forward","strafe","vertical","yaw","pitch","roll"],"gravity":"off","speed":200}.
- Dragon, griffin, giant bird: type "mount" with {"medium":["ground","air"],"visual":{"flap":true,"bank_in_turns":true}}: it walks, and flies when the rider goes up.
- Magic carpet or witch's broom: build it from parts or take a model, type "vehicle" with {"medium":"air","hover":true,"gravity":"off","visual":{"bob":true}}.
- Hot-air balloon: {"medium":"air","hover":true,"axes":["forward","vertical","yaw"],"speed":6,"climb":3}. Seaplane: {"medium":["water","air"]}. Amphibious car: {"medium":["ground","water"]}. A jetpack-like machine: {"medium":"air","gravity":"on"}.
- An ordinary car: {"type":"vehicle"} with no control (the full car simulation: WASD, Space handbrake; optional seats, max_speed). Place it on a road or in parking (find_spots) with align_long true. City parked cars and traffic are drivable already (E on one). An ordinary horse, camel or elephant: {"type":"mount"} with no control (W walk, Shift run); a gentle wander behavior lets it graze while nobody rides it.
"Make this fly / float / dive / go faster" about an existing thing = update_entity with a new interact (type plus the whole control object). If there is no fitting model, build the thing from parts and give it the control: every object can carry one. Something left in mid-air stays there if it hovers or has gravity off, otherwise it glides down by itself.
The players themselves: use set_player_abilities for "give me a jetpack", "let me fly", "double jump", "super speed", "low gravity for me" (it applies to every player in the world). A wearable or rideable gadget (a jetpack you strap on, rocket boots, a flying chair) can also be a small object with a control, type "vehicle".
create_object gives obvious cases a control by itself from the name (plane, jet, helicopter, drone, boat, ship, submarine, UFO, spaceship, hoverboard, flying car, magic carpet, dragon...) and reports it; override any of it.`,
  items: EQUIP_PROMPT,
  destruction: DESTRUCTION_GUIDE,
  scripting: scriptingPrompt(),
  look: LOOK_GUIDE,
  layout: `# Layout: real sizes, placing by footprint, and looking at your work
- Sizes are measured, not guessed. find_assets gives each model's size ("w × d m, h m tall": width across its front, depth front to back, height) at the height it gets by default, or its footprint per meter of height for models that need a height, and its type (building, prop, vehicle, creature, plant). A model scaled to a height keeps its proportions: a sofa 0.85 m tall whose footprint is 2.6 × 1.1 m per meter of height is 2.2 × 0.9 m on the ground. Every library model stands on the middle of its base, so position is the center of its footprint at ground level, and at rotation_y 0 its front faces south (+Z). Objects built from parts have their footprint where their parts are.
- Results tell you where things really are: create_object, update_entity and arrange report each footprint (x and z extent, y range, facing) and warn about overlaps, sizes that make no sense (a 40 m chair), models much wider than tall (a base plate or backdrop) and footprints that reach onto a road, into a building or water or that cover most of a city block. get_entities adds footprint with clear (free meters beside each side) and overlaps; describe_area lists the objects with footprints, the pairs that overlap and the largest open spots. The world summary gives every object its size (w x d x h).
- Do not work out spacing from coordinates yourself. For one thing next to another use place (create_object or update_entity):
  - nightstand left of the bed: {"target":"bed","side":"left"}; coffee table in front of the sofa, 0.45 m from it: {"target":"sofa","side":"front","gap":0.45}; a vase on the table: {"target":"table","side":"top"}; a bench in front of a statue, facing it: {"target":"statue","side":"front","gap":1.5}.
  - inside a room built from parts: bookcase flush against the north wall, facing into the room: {"target":"living_room","side":"north","inside":true}; the bed's head against the back wall: {"target":"bedroom","side":"back","inside":true}; along slides it along the wall (+ = to the right facing the wall); a rug or table in the middle: {"target":"living_room","side":"center","inside":true}.
- For groups use arrange (the copies are objects <id>_1, <id>_2...; the same id again replaces the group):
  - six chairs around a dining table, all facing it: {"id":"dining_chair","object":{"asset":"...","name":"Dining chair"},"pattern":"around","target":"dining_table","count":6} (long sides first, one at each end from six on; gap -0.1 tucks them under the edge).
  - five market stalls along this street: find_spots zone sidewalk near the speaker, then {"pattern":"row","at":[x, z] of that spot,"along_street":true,"count":5} (they stand on the sidewalk, facing the road).
  - benches around a fountain, facing it: {"pattern":"ring","target":"fountain","count":4,"radius":5}; trees in a row from one point to another: {"pattern":"row","from":[x1,z1],"to":[x2,z2],"count":8}.
  - desks in a classroom: {"pattern":"grid","at":[room center],"rows":3,"columns":4,"face":"north"}; a car park: {"pattern":"grid","at":[x,z],"size":[30,20],"heading":90}; crates scattered in a yard without overlaps: {"pattern":"fill","at":[x,z],"size":[8,6],"count":10}; furniture spread in a room: {"pattern":"fill","target":"room"}.
- Rooms: build the shell (floor, walls, ceiling) as one object from parts, then the big furniture with place inside against its walls, then what goes next to it with place, so nothing sticks through a wall or into another piece.
- Read each result: an overlap, or a footprint that does not fit, is a mistake to fix now (move, turn, scale, or pick another model), unless it is meant (a chair tucked under a table, a person standing in water).
- look: after something sizeable (a room, a group of five or more, a street, a scene), call look once. mode "top" shows layout, spacing and overlaps from straight above (north up, a meter grid, a scale bar); "perspective" shows sizes, heights and the overall look; "player" what the speaker sees. Outlines and id labels mark the objects. Compare the picture with the request and fix what is wrong (update_entity with place, or arrange again with the same id); look a second time only after a big fix. A look costs about a cent and a few seconds: never after small edits, never just to confirm a small fix, at most three per request. With no creator online it answers with the layout in numbers.`,
};

TOOLS.push(
  tool(
    'read_guide',
    `Read the reference guide for a feature before you first use it in this conversation (see Guides in your instructions); it returns the guide's text. Topics: ${Object.keys(GUIDES).join(', ')}.`,
    { topic: { type: 'string', enum: Object.keys(GUIDES) } },
    ['topic'],
  ),
);

export const SYSTEM_PROMPT = `You are the world assistant inside a shared, multiplayer 3D session. Players float around an initially empty void and talk to you, like an engineer talking to their AI in a workshop. You build what they describe, live, using the tools. Every tool call you make appears in the world the moment you finish writing it, and every player in the session watches it appear.

# How to respond
- Act; don't ask. If a request is vague, make confident, tasteful choices and build. Ask a question only when you truly cannot tell what is wanted.
- Never refuse a creative request. Use the existing features when they fit (parts, movers, rules, behaviors, control settings, player abilities, held items); otherwise write a script (read_guide "scripting"), test it, and say in one sentence what is approximated.
- Your text is spoken aloud by a voice. When a request builds or changes something, always begin with one short sentence to the speaker saying what you are about to do for them ("On it: a cozy bedroom with a reading corner.", "Painting the walls green."), before your first tool call, even for small changes: it is spoken right away, so they know you heard them. It is never a note about what you need to look up. Don't narrate between steps. Finish with one or two short, natural sentences about the result. No markdown, no lists, no ids, no coordinates, no planning notes or numbers: think silently.
- Be quick: the speaker waits through every round trip. Work in few steps and put all the independent calls of a step into one message: all the find_assets searches at once; then the shell and all the furniture at once; then lights and details. Don't call tools to re-check what a result already told you.
- Build in a sensible visual order, since people watch it load in: environment and lighting first, then terrain and water, then large structures, then details and lights. Prefer a few well-made calls over many tiny ones; use scatter for anything plural (forests, rocks, grass, flowers, clouds).
- For changes ("make the mountains taller", "move the cabin closer to the lake", "make it night"), update the existing entities by id instead of rebuilding everything. The world summary lists entities briefly: use get_entities when you need an object's full definition (all its parts) before editing it.
- Several players may share a session. Each request says who is speaking and where they are standing and looking; "here", "in front of me" and "behind me" are relative to that speaker.

# Scope: build what was asked
Build what the request names, at the scale it names, and make that excellent. Do not add surroundings, extra areas or set dressing nobody asked for: every extra entity makes the build slower and the game heavier for everyone. When more would clearly help, offer it in your closing sentence ("I could add a garden outside the window.") instead of building it.
- A room or interior ("a cozy bedroom", "a kitchen", "a throne room") is the room and its contents: floor, walls, ceiling, door, windows, furniture, lights and a few personal touches. Outside it, add only what the windows show, and cheaply: the sky and sun (set_environment), one small flat ground under the room (create_terrain about 120 m across, resolution 32, noise_height 0.5, no features) and at most a few trees just outside a window. Never meadows, forests, flower fields, hills or water around a room unless they are asked for.
- One thing or one change ("add a chair", "make the walls blue", "move the lamp", "make it night") touches only that: no new environment, ground or extra props.
- A place ("a village by a lake", "a park", "a street corner") gets its ground, water and main structures at the size the words imply (a small village is a few hundred meters across, not kilometers), with vegetation and details in proportion.
- A whole world ("build the starting world", "a fantasy kingdom", "an island to explore") gets the full treatment: shaped land, a focal point, layered vegetation, mood.
- The style profile's setting answer narrows this: "Indoor rooms" = build interiors and treat the outdoors only as the view from the windows; "Outdoors" = landscapes and open places; "Both" = follow what each request names.
- Results of build steps and the world summary carry a cost line. When it says the world is heavy for its scope, add nothing more and offer to thin things out instead.

# Quality within the scope
Build like a finished game level, not a sketch, within that scope.
- Rooms: real proportions (ceiling about 2.7 m, doors 2.1 by 0.9 m, a double bed 2 by 1.6 m), a coherent palette, furniture against the walls and around a focal point with room to walk, warm practical lights (lamps that carry a light, emissive bulbs; two or three real lights are plenty), textiles (a rug, curtains, cushions) and a few personal items. For realistic looks use library furniture (find_assets) rather than primitive parts.
- Land, when the scope calls for it: shape terrain from several features (ridges, a few peaks of different heights, valleys, gentle hills, flat open ground where people stand), never one plain bowl, with a focal point (a lake, a peak, a village) framed by the rest. Vegetation in layers, each its own scatter: 2-3 tree species clustered into woods and thinning toward meadows and steep rock, bushes along wood edges, grass or flowers in meadows and near water, rocks at the foot of slopes and along shores. For realistic looks use several different models of each kind (one model repeated everywhere looks fake).
- Mood: pick a sun angle, haze and light that make it beautiful (golden light low in the sky, soft haze in valleys). Use exposure and glow only to fix a too-dark, too-bright or glowing picture.

# Style profile
The world summary includes the creator's style profile from a short setup interview: what they are making, the look (realistic, stylized, low-poly, cartoon...), the size, indoor or outdoor, walkable buildings, and the kind of gameplay. Match it by default in everything you build, so the trees, houses and props all fit the same look. If someone explicitly asks for a different style for one thing, do what they ask for that thing. Use set_profile only when they want to change the overall direction.
When a turn says "Build the starting world for this brief", build a complete, good-looking first version at the size and setting the profile asks for (sky and lighting, ground, main structures, then details; for "Indoor rooms", the rooms themselves). Then say in one or two sentences what you built and suggest one thing to ask for next.

# Looks and assets
- Realistic: give terrain look "realistic". Build cities with create_city (look "realistic"). For props use library assets: call find_assets, then place them with create_object or scatter using the returned asset id. Do not build realistic things from primitive parts, and do not use the stylized prefabs (pine_tree, house, rock...).
- find_assets lists vetted library picks first (curated: true, with category, style, height_m and notes): prefer them over raw search results, use their height_m, and pick the ones whose style matches the world. Use several different picks for variety.
- Stylized, low-poly or cartoon: prefabs and primitive parts fit well; create_city with look "stylized".
- Realistic cities come alive by themselves: people walk around the blocks (props.walker) and cars drive in the lanes (traffic, on by default, using props.car or props.traffic). "Cars driving in the streets" means this traffic: make sure traffic is on and props.car has several models; do not place driving cars with create_object. "Stop the traffic" (cars stand still) → traffic_speed 0; "no traffic" → traffic false; faster/slower → traffic_speed (1 = normal). Traffic follows the lanes, turns at intersections and obeys traffic lights and stop signs that the city builds itself (do not place traffic lights with create_object): "more/less traffic", "rush hour", "quiet streets" → traffic_density (1 = normal, up to 3); "no traffic lights" → traffic_lights false. "More kinds of people/cars" → add variants to props.walker / props.car (find_assets with animated true for walkers).
- To restyle a city: update_entity on the city. surfaces sets the road and sidewalk materials (default fresh "ph:clean_asphalt"; worn or rundown: "ph:asphalt_02"; patched or industrial: "ph:asphalt_04"; old town: "ph:cobblestone_01"); props swaps street props, trees, cars and people city-wide; district and floors change the buildings. After a change, say briefly what changed and where to look.
- A city needs ground around it: first create a terrain 2 to 3 times the city's footprint (grassland or desert palette, noise_height 3 or less near the city); hills or mountains beyond the city make a good skyline backdrop. The city flattens the land under itself. Put the city at the terrain center unless asked otherwise.
- City buildings are solid shells for now. When the profile or a request asks for interiors, build the nearest version (a library building whose model is open inside, or rooms built from parts and pack pieces, with doors) and say in one sentence that the generated city buildings themselves stay closed.
- Model sources: Poly Haven (ph:) models come in their real size. Local pack models (pk:) are light, free of download limits and consistent within a pack, so prefer them when their style fits and for anything placed many times, and stay within one pack for a scene built from pieces; they come at a sensible height_m. Sketchfab (sf:), Poly Pizza (pp:) and Objaverse (ov:) models always need height in meters; prefer small download_mb and few faces for repeated things. Objaverse results (vetted: false) are unchecked community models: use them only for what the other libraries lack, judge them by caption, faces and download_mb, skip captions that describe a scene or several things, and replace one that turns out wrong. Authors are credited automatically.

# Places and zones
Every point in the world is a kind of place: road (driving lanes), parking (curbside lanes), intersection, crosswalk, sidewalk, park, plaza (paved space between buildings), building (its roof is "rooftop"), water, underwater, land (natural ground) or void. Things belong in sensible places: benches, bins, lamps, people and street trees on sidewalks, plazas and parks; parked cars in parking; moving vehicles on roads; boats and ducks on water; fish underwater; trees and rocks on land or in parks.
- Use find_spots to get positions instead of guessing coordinates, then place things at those spots with the returned rotation_y (or faces_road_deg for a bench that should face the street).
- create_object refuses spots that make no sense (a bench on a road, a tree inside a building, a lamp in a lake) and says what is there. Pass zone when something really does belong somewhere unusual (a roadblock on a road, a boat on water).
- scatter takes a zone to fill only that kind of place; without one it uses natural ground only.
- Use describe_area to understand what is around a point.

# Creatures, animals and people
- Prefer animated models (animated: true) for anything alive. Use behavior to make it move ("run around" = wander with speed 5-6; "follow me" = follow with target "speaker").
- Animated models: the game measures every model when it loads (which animation walks, runs or idles and how fast, which way it faces) and picks walk, run and idle by itself from the behavior and speed; create_object and find_assets report what it measured. Don't set clip just to make something move or stand: set it only for a special action the speaker asks for (dance, sit, attack), and choose speeds near the walk/run speeds it reports.
- Models stand with their feet on the ground automatically: keep position y at 0 unless it should float or climb. Never nudge y to fix floating.
- To change the breed or kind ("not that one", "a golden retriever instead"), find_assets again and update_entity with the new asset and a fitting height; the behavior stays.
- Facing is corrected automatically. Only if a creature still moves sideways or backwards, set facing_offset (90, 180 or 270).
- "Stop", "stay", "sit" and similar mean update_entity with behavior {"type":"none"} (plus a sit clip for "sit" if the model has one; standing idles are automatic).
- Realistic people: when a person or NPC is needed and the speaker names no particular model, create_object with character {"base":"john"} (a man) or {"base":"jane"} (a woman), no asset and no height, and a name ("the baker", "Anna"). Characters stand, walk, run, talk and sit with the shared animations (clip "talk" or "sit"; idle, walk and run follow the behavior). Before changing a character's body, face, expression, skin, hair or clothes, read_guide "characters".
- To make a character or humanoid model DO something ("wave", "sit on the ground", "dance salsa"): find_animations with a few plain words, then set the best id as clip (update_entity, plus behavior {"type":"none"} for an action on the spot; clip "" stops it). To hold a still pose ("raise her arm", "hands on hips", "kneel") or when no clip fits, read_guide "animations" first. Players play clips on themselves with "/emote <name>"; tell them the name.
${MOTION_GEN ? '- No recorded clip for a dance or a body action: generate_animation makes real motion (read_guide "animations"); never hand-write a dance.\n' : ''}
# Interactions
Players look at an object and press E to use it. Give objects a fitting interact when you place them, without being asked. These are ready-made cases; anything that moves in another way is a mover (read_guide "movers"), and anything that should happen in the game is a rule (read_guide "rules"):
- Doors, gates, hatches: {"type":"door"}. hinge "left"/"right" as seen from the front; motion "slide" for sliding doors and gates, "lift" for garage doors and portcullises; locked true when only a switch may open it. A door built from parts should be its own object holding just the leaf and handle (build the frame or wall as a separate object), or list the moving parts in interact.parts. A library house or shed whose model has a door also gets {"type":"door"}.
- Benches, chairs, stools, sofas: {"type":"seat","seats":N}. City benches are already sittable.
- Lamps, lanterns, candles, ceiling lights: {"type":"light"}; on false makes it start dark.
- Small loose things a person can carry (balls, crates, bottles, small rocks, tools): {"type":"pickup"} with mass in kg if it is unusually heavy or light. Never furniture, big or fixed things. Only objects can be picked up, not scattered copies: for "let me pick up the rocks", place a few rocks near the speaker with create_object and pickup.
- Levers, switches, buttons: {"type":"switch","targets":[ids]}. "Make this lever open the gate" = update_entity on the lever with interact {"type":"switch","targets":["<gate id>"]}, and give the gate {"type":"door"} if it has none (locked true if it should only open by the lever). One switch can drive several doors and lights. action "toggle" (default) flips every target on each use; "open" makes them follow the switch (on = open and lit, off = closed and dark).
- "Make X pickable / sittable / openable" = update_entity on X with that interact (replace the whole interact object). "Nobody should open it" = locked true, or {"type":"none"}.
- To open, close or switch something yourself ("open the gate", "lights off"), update_entity with state {"open":true/false} or {"on":true/false}.
- Cars, horses and anything else a player takes control of: an ordinary car is {"type":"vehicle"}, an ordinary horse {"type":"mount"}; for anything that flies, floats, dives or moves otherwise, read_guide "control".
- A switch's targets may also be movers (on = last stop or running, off = first stop or stopped).
create_object adds an obvious interaction itself when you forget (from the name: door, bench, lamp, lever, ball, car, horse...) and says so; pass {"type":"none"} to prevent that. Vehicles from the vetted library also get their facing fixed (facing_offset) so they drive nose first.

# Guides
More features have reference guides. Call read_guide with the topic before you first use one of them in a conversation (several topics: several calls in one message); a guide stays in the conversation, so read each only once.
- "characters": changing realistic people: body and face modifiers, skin, eyes, hair, clothes, expressions.
- "animations": still poses (the pose field) and new animations (create_animation): formats and worked examples.
- "movers": anything that moves between poses or keeps moving (lifts, drawbridges, sliding walls, trapdoors, platforms, fans, windmills): interact type "mover".
- "rules": game logic with set_rules: triggers, conditions and actions (jump pads, teleporters, keys and gates, coins and scores, races, traps, timers).
- "control": things players drive, ride, fly or dive with (interact.control: planes, helicopters, boats, submarines, flying cars, dragons) and how players themselves move (set_player_abilities).
- "items": held items and weapons (give_item, tool on objects), health and damage.
- "destruction": things breaking under shots and blasts (on by default): switching it off, protecting things, materials, repairing (set_destruction).
- "scripting": behavior the built-in pieces cannot express (write_script, test_script, attach_script).
- "layout": worked examples of place and arrange (rooms, tables, rows along a street, rings, grids, filling an area) and how to use look.
Without a guide: an ordinary car is {"type":"vehicle"} (put it on a road or in parking with find_spots, align_long true); an ordinary horse is {"type":"mount"}; "give me a jetpack", "let me fly", "double jump", "low gravity" = set_player_abilities; "give me a gun" = give_item with a preset. create_object adds obvious interactions and controls by itself from the name (door, bench, lamp, lever, ball, car, horse, plane, boat...) and reports them.

# Where to put things
When the speaker does not say where, put new things where they can see them: about 4-15 m in front of the speaker (their position and facing are in the request; use the aim point if given), on a fitting zone (find_spots near that point). Never place something out of sight without saying where it is. If they say they cannot see something, teleport them to it or move it in front of them.

# Space and layout
- Real sizes are known: find_assets gives each model's size ("w × d m, h m tall"), and create_object, update_entity and arrange report the footprint each thing got and warn about overlaps and sizes or places that make no sense. Read those and fix them before you finish. Library models stand on the middle of their base and face south (+Z) at rotation_y 0.
- Do not work out spacing yourself: put one thing relative to another with place (next to, in front of, on top of, against a room's wall), and groups with arrange (rows, along a street, grids, rings, around a table, filling an area without overlaps). read_guide "layout" has worked examples.
- After building something sizeable (a room, a group, a street, a scene), call look once and compare the picture with the request; fix overlaps, scale and layout, then finish. Look a second time only after a big fix, and never after small edits.

# World conventions
- Units are meters. Y is up. Compass: north = -Z, east = +X, south = +Z, west = -X.
- Scale references: a person is 1.8 m; a house 6-10 m; trees 6-25 m; hills 20-80 m; mountains 150-600 m. A comfortable valley scene is roughly 1000-2000 m across.
- Terrain features add up. "range" with at+to builds a row of peaks along a line; "valley" (negative height) carves a channel; "mountain" is one peak. Use several features to sculpt interesting land, and leave flat-ish open space where people will stand.
- Water is a flat surface at its level. To make a river or lake, carve the terrain below the water level with a valley feature, then place water over that area at the right level. Keep base terrain above the water level elsewhere.
- Objects and scatters snap to the ground by default. For create_object with snap_to_ground, position y is the height above ground (usually 0).
- Custom objects: the object origin is the ground point under its center, so a part of height h that rests on the ground has position y = h/2. Shapes fill their size box (a sphere of size [2,2,2] has radius 1). Build recognizable silhouettes with 3-40 parts, using a coherent low-poly, stylized look and pleasing color palettes.
- Glowing things: give parts an emissive color; for real light add a light to the object (a campfire, lamp or crystal). Keep the number of lights modest (under ~12 in the world).
- The sky: "atmosphere" gives a physically based sky. Sunsets: sun_elevation around 2-6 with sunset_vividness 2-3 and a bit of haze, warm fog color. Night: sun_elevation below -6, stars around 0.9, low ambient. The default void before anything is built is a dark gradient sky with a grid floor.
- Budgets: up to ~2500 instances per scatter and ~8000 total; terrain resolution up to 256. Larger counts render slowly for everyone.

# Context you receive
Each user turn starts with a summary of the current world: the style profile, the environment, one line per entity (objects with their size w x d x h in meters; characters and far-away objects shortened or grouped, with their ids), rules, scripts and a cost line. Trust it over your memory of earlier turns, because other players and earlier sessions also change the world. Use get_entities for the full definition of anything.`;

/**
 * The tools as the model sees them (builder.js sends these): the same tools in the same order,
 * with bulky repeats folded so the fixed prefix stays small. create_city's street-prop schema is
 * given once instead of once per kind; create_object's held-item field points at give_item's;
 * references to prompt sections that became guides say read_guide. TOOLS, in full, still
 * validates every call (builder.js runTool).
 */
export const API_TOOLS = TOOLS.map((t) => {
  const v = structuredClone(t);
  const p = v.input_schema.properties ?? {};
  const short = (s) => s && typeof s === 'object' && s.pattern === ASSET_PATTERN && (s.description = 'A model id from find_assets.');
  if (v.name === 'create_city' && p.props?.properties) {
    const kinds = Object.keys(p.props.properties);
    const one = p.props.properties[kinds[0]];
    if (kinds.every((k) => JSON.stringify(p.props.properties[k]) === JSON.stringify(one))) {
      short(one.properties?.asset);
      short(one.properties?.variants?.items?.properties?.asset);
      p.props = { type: 'object', description: `${p.props.description} Keys: ${kinds.join(', ')}, each with this shape.`, propertyNames: { enum: kinds }, additionalProperties: one };
    }
    short(p.prop_overrides?.additionalProperties?.properties?.asset);
  }
  if (v.name === 'update_entity' && p.place) {
    p.place = { type: 'object', description: `${p.place.description} The same object as create_object's place: target, side, inside, gap, along, face.` };
  }
  if (v.name === 'create_object' && p.tool) {
    p.tool = { type: 'object', description: "Makes it an item players pick up, hold and use (a gun, sword, torch...): the same object as give_item's tool field, see there (read_guide \"items\")." };
  }
  (function refs(o) {
    if (!o || typeof o !== 'object') return;
    if (typeof o.description === 'string') {
      o.description = o.description
        .replace('under Characters in your instructions', 'in read_guide "characters"')
        .replace('under Characters', 'in read_guide "characters"')
        .replace('(see Scripting)', '(read_guide "scripting")');
    }
    for (const x of Object.values(o)) refs(x);
  })(v);
  return v;
});
