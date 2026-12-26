// Building styles, window types and street surfaces: plain data shared by the
// browser (rendering, focus mode) and the server (tool schemas, descriptions).
// Texture refs: "ph:<id>" = Poly Haven texture, "acg:<id>" = ambientCG material.
//
// Buildings are assembled from kit pieces by a grammar per style (facade-plan.js says where the
// bays, floors, openings and setbacks are; facade.js builds the pieces): `kit` on a style picks
//   type       'masonry' (punched windows in a wall: stone, brick, terracotta, concrete),
//              'curtain' (glass curtain wall: mullion grid, slab bands) or 'photo' (old photo facade boxes)
//   base       texture of the stone base (ground floor, and the mezzanine with baseFloors 2)
//   piers      a pilaster every n bays (1: every bay, the Chicago-school / Art Deco vertical rhythm)
//   pierW/D    its width and how far it stands out (m)
//   spandrel   'recess' (the panel between stacked windows set back) or 'metal' (bronze panels, Deco)
//   bands      string courses: 'base' (over the base), 'floor' (every floor) or none
//   attic      the top floor as an attic: a frieze band and smaller windows
//   hood       over each window: 'lintel', 'keystone', 'pediment' or none
//   setbacks   Art Deco wedding-cake setbacks on tall buildings; crown: 'pyramid', 'stepped', 'lantern'
//   tone       average wall color (far impostors, rubble)
// Curtain walls: glass (tint), mullion and spandrel colors, fin (mullion depth, m).

/** Wall textures a building may be given (focus mode, overrides): ref -> tile size in meters. */
export const WALL_TEXTURES = {
  'ph:red_brick_03': 1,
  'ph:red_sandstone_wall': 2,
  'ph:yellow_bricks': 2,
  'ph:white_stucco': 2,
  'ph:grey_plaster': 1,
  'ph:painted_brick': 1.8,
  'ph:red_bricks_04': 2.5,
  'ph:plastered_wall_02': 2.23,
  'ph:concrete_wall_006': 2,
  'ph:white_plaster_02': 1,
  'ph:painted_concrete': 2,
  'ph:concrete_panels': 8,
  'ph:rectangular_facade_tiles': 2,
  'ph:concrete_tile_facade': 2.09,
  'ph:factory_brick': 1.5,
  'ph:concrete_block_wall': 2,
  'ph:dark_brick_wall': 1.05,
  'ph:stone_tile_wall': 2,
  'ph:sandstone_blocks_08': 3,
  'ph:white_sandstone_bricks': 2,
  'ph:granite_tile': 2.3,
  'ph:brick_wall_001': 3,
  'ph:brick_wall_08': 1.9,
  'ph:brick_wall_09': 2,
  'ph:large_red_bricks': 2,
  'ph:marble_01': 1.5,
};

/** Tile size (m) of every texture the kit uses (walls, bases, trims, metal). */
export const TEXTURE_TILE = {
  ...WALL_TEXTURES,
  'ph:concrete': 4,
  'ph:granite_wall': 1.9,
  'ph:metal_plate_02': 2,
  'ph:concrete_slab_wall': 2.3,
  'ph:tarred_gravel': 2.2,
};

/** Average color of a texture (far impostors, rubble, the flat look). */
export const TEXTURE_TONE = {
  'ph:red_brick_03': '#8d4a39', 'ph:red_sandstone_wall': '#7a4f3e', 'ph:yellow_bricks': '#b8975f', 'ph:white_stucco': '#d8d4cb',
  'ph:grey_plaster': '#a9a7a2', 'ph:painted_brick': '#b9b3a7', 'ph:red_bricks_04': '#94553f', 'ph:plastered_wall_02': '#c9c0ad',
  'ph:concrete_wall_006': '#9c9a94', 'ph:white_plaster_02': '#dcd9d2', 'ph:painted_concrete': '#b2b0aa', 'ph:concrete_panels': '#a3a19b',
  'ph:rectangular_facade_tiles': '#b0aca4', 'ph:concrete_tile_facade': '#a7a49c', 'ph:factory_brick': '#7d4c3a', 'ph:concrete_block_wall': '#9d9a93',
  'ph:dark_brick_wall': '#4f3c35', 'ph:stone_tile_wall': '#b4b0a7', 'ph:sandstone_blocks_08': '#c8b995', 'ph:white_sandstone_bricks': '#99958b',
  'ph:granite_tile': '#86888a', 'ph:brick_wall_001': '#6e4a3e', 'ph:brick_wall_08': '#5c5a58', 'ph:brick_wall_09': '#9a7a64',
  'ph:large_red_bricks': '#a5573c', 'ph:marble_01': '#d6c6a2', 'ph:concrete': '#a19e98', 'ph:granite_wall': '#6f685f', 'ph:metal_plate_02': '#3a2e26',
  'ph:concrete_slab_wall': '#b5b0a6',
};

/**
 * How a wall texture is shown (facade.js): sat, its saturation (the Poly Haven scans are cleaner and
 * brighter than a city's walls); paint, the texture's own color replaced by a paint per building
 * (PAINTS, by its tint: painted brick is sky blue in the scan).
 */
export const TEXTURE_LOOK = {
  'ph:painted_brick': { paint: true, sat: 0 },
  'ph:yellow_bricks': { sat: 0.6 },
  'ph:red_brick_03': { sat: 0.72 },
  'ph:large_red_bricks': { sat: 0.7 },
  'ph:red_bricks_04': { sat: 0.75 },
  'ph:factory_brick': { sat: 0.8 },
  'ph:brick_wall_09': { sat: 0.8 },
  'ph:marble_01': { sat: 0.7 },
  'ph:sandstone_blocks_08': { sat: 0.7 },
  'ph:red_sandstone_wall': { sat: 0.8 },
};
export const lookOf = (ref) => ({ sat: 0.85, paint: false, ...(TEXTURE_LOOK[ref] ?? {}) });
/** Paints of painted brick: cream, greys, black, a deep green, oxblood. */
export const PAINTS = ['#d6d0c2', '#b9b4a8', '#8e8f8a', '#3a3c3b', '#55624f', '#6b3a32', '#c7b897', '#e2ddd2'];
/** The paint of a building of tint t (-0.35..0.35, facade.js): the same pick as the wall shader's. */
export const paintOf = (t) => PAINTS[Math.floor((((t + 1) * 13.7) % 1) * PAINTS.length) % PAINTS.length];

/**
 * Roof surfaces (roof-plan.js picks one per roof by the building's family): color, and how much of the
 * gravel texture shows (membranes: little).
 */
export const ROOF_TYPES = {
  gravel: { color: '#77736b', tex: 1, label: 'Tar and gravel' },
  white: { color: '#c9cac6', tex: 0.12, label: 'White membrane' },
  grey: { color: '#8d8e8b', tex: 0.2, label: 'Grey membrane' },
  dark: { color: '#3c3d3f', tex: 0.3, label: 'Black rubber membrane' },
  tan: { color: '#9c907c', tex: 0.6, label: 'Ballast pavers' },
};
export const ROOF_KEYS = Object.keys(ROOF_TYPES);
export const ROOF_CHOICES = {
  historic: ['gravel', 'gravel', 'grey', 'tan', 'white', 'gravel', 'dark'],
  deco: ['gravel', 'grey', 'tan'],
  modern: ['white', 'white', 'grey', 'gravel', 'tan'],
  industrial: ['dark', 'grey', 'gravel', 'white'],
  tower: ['grey', 'white', 'tan', 'grey', 'dark'],
  photo: ['grey', 'white'],
};

/**
 * Window types. mull: the frame pattern ('hung' double-hung sash, 'chicago' a wide fixed pane between
 * two narrow sashes, 'cross', 'slider', 'ribbon', 'grid' many small steel panes).
 */
export const WINDOW_TYPES = {
  classic: { label: 'Classic', w: 1.15, h: 1.95, spacing: 2.9, sill: true, lintel: true, depth: 0.3, mull: 'hung' },
  tall: { label: 'Tall', w: 1.0, h: 2.35, spacing: 2.6, sill: true, lintel: true, depth: 0.32, mull: 'hung' },
  paired: { label: 'Paired', w: 0.85, h: 1.9, spacing: 3.4, pair: 0.35, sill: true, lintel: false, depth: 0.26, mull: 'hung' },
  wide: { label: 'Wide', w: 2.3, h: 1.85, spacing: 3.3, sill: false, lintel: false, depth: 0.22, mull: 'slider' },
  ribbon: { label: 'Ribbon', w: 2.7, h: 1.55, spacing: 3.0, sill: false, lintel: false, depth: 0.2, mull: 'ribbon' },
  industrial: { label: 'Industrial', w: 2.0, h: 1.7, spacing: 3.6, sill: true, lintel: true, depth: 0.25, mull: 'grid' },
  chicago: { label: 'Chicago (tripartite)', w: 2.35, h: 2.15, spacing: 3.2, sill: true, lintel: false, depth: 0.34, mull: 'chicago' },
  double: { label: 'Double-hung', w: 1.1, h: 2.1, spacing: 2.4, sill: true, lintel: true, depth: 0.3, mull: 'hung' },
  deco: { label: 'Art Deco', w: 1.55, h: 2.3, spacing: 2.45, sill: false, lintel: false, depth: 0.42, mull: 'hung' },
  grid: { label: 'Office grid', w: 2.5, h: 2.15, spacing: 3.1, sill: false, lintel: false, depth: 0.36, mull: 'slider' },
};

export const GROUND_TYPES = { shops: 'Shops', lobby: 'Glass lobby', plain: 'Plain', loading: 'Loading doors' };

/**
 * Building styles. family decides where the city generator uses them (historic, deco, modern,
 * industrial, tower; 'photo' only when picked by hand). frame: window frame color; trim: ledges,
 * sills, cornices and string courses.
 */
export const BUILDING_STYLES = {
  // Historic: stone, brick and terracotta, punched windows.
  brick_classic: { label: 'Red brick, classic', family: 'historic', windowSet: ['classic', 'double', 'tall', 'paired'], wall: 'ph:red_brick_03', trim: 'ph:stone_tile_wall', frame: '#ece6d8', windows: 'classic', ground: 'shops', cornice: 'heavy', awnings: true, waterTower: 0.35, kit: { base: 'ph:white_sandstone_bricks', baseFloors: 1, bands: 'base', hood: 'lintel' } },
  brownstone: { label: 'Brownstone', family: 'historic', windowSet: ['tall', 'double'], wall: 'ph:red_sandstone_wall', trim: 'ph:sandstone_blocks_08', frame: '#2a221d', windows: 'tall', ground: 'plain', cornice: 'heavy', bands: true, kit: { base: 'ph:red_sandstone_wall', baseFloors: 1, bands: 'floor', hood: 'pediment' } },
  yellow_brick: { label: 'Yellow brick', family: 'historic', windowSet: ['classic', 'double', 'paired'], wall: 'ph:yellow_bricks', trim: 'ph:stone_tile_wall', frame: '#ffffff', windows: 'classic', ground: 'shops', cornice: 'heavy', awnings: true, waterTower: 0.25, kit: { base: 'ph:granite_tile', baseFloors: 1, bands: 'base', hood: 'keystone' } },
  white_stucco: { label: 'White stucco', family: 'historic', windowSet: ['tall', 'classic'], wall: 'ph:white_stucco', trim: 'ph:stone_tile_wall', frame: '#344536', windows: 'tall', ground: 'shops', cornice: 'light', bands: true, awnings: true, kit: { bands: 'floor', hood: 'lintel' } },
  painted_brick: { label: 'Painted brick', family: 'historic', windowSet: ['paired', 'classic', 'double'], wall: 'ph:painted_brick', trim: 'ph:concrete', frame: '#1f2326', windows: 'paired', ground: 'shops', cornice: 'light', awnings: true, waterTower: 0.2, kit: { bands: 'base' } },
  plaster_townhouse: { label: 'Plaster townhouse', family: 'historic', windowSet: ['tall', 'double'], wall: 'ph:plastered_wall_02', trim: 'ph:stone_tile_wall', frame: '#e9e2d2', windows: 'tall', ground: 'shops', cornice: 'heavy', bands: true, kit: { bands: 'floor', hood: 'pediment' } },
  chicago_stone: { label: 'Limestone office (Chicago school)', family: 'historic', windowSet: ['chicago', 'grid'], wall: 'ph:stone_tile_wall', trim: 'ph:stone_tile_wall', frame: '#2c2a26', windows: 'chicago', ground: 'shops', cornice: 'heavy', kit: { base: 'ph:granite_wall', baseFloors: 2, piers: 1, pierW: 0.75, pierD: 0.28, spandrel: 'recess', bands: 'base', attic: true } },
  brick_office: { label: 'Brick and limestone office', family: 'historic', windowSet: ['double', 'chicago', 'classic'], wall: 'ph:brick_wall_001', trim: 'ph:stone_tile_wall', frame: '#1f1d1b', windows: 'double', ground: 'shops', cornice: 'heavy', waterTower: 0.3, kit: { base: 'ph:sandstone_blocks_08', baseFloors: 2, piers: 2, pierW: 0.6, pierD: 0.18, bands: 'base', attic: true, hood: 'keystone' } },
  terracotta_office: { label: 'Cream terracotta office', family: 'historic', windowSet: ['chicago', 'double'], wall: 'ph:marble_01', trim: 'ph:marble_01', frame: '#3b3a36', windows: 'chicago', ground: 'shops', cornice: 'heavy', kit: { base: 'ph:granite_tile', baseFloors: 1, piers: 1, pierW: 0.55, pierD: 0.2, spandrel: 'recess', bands: 'base', attic: true } },
  dark_brick_loft: { label: 'Dark brick loft', family: 'historic', windowSet: ['double', 'industrial', 'wide'], wall: 'ph:brick_wall_08', trim: 'ph:white_sandstone_bricks', frame: '#2a2b2c', windows: 'double', ground: 'shops', cornice: 'light', awnings: true, waterTower: 0.4, kit: { base: 'ph:white_sandstone_bricks', baseFloors: 1, piers: 2, pierW: 0.55, pierD: 0.15, bands: 'floor', hood: 'lintel' } },
  granite_bank: { label: 'Granite bank building', family: 'historic', windowSet: ['tall', 'deco'], wall: 'ph:granite_tile', trim: 'ph:granite_tile', frame: '#2a2622', windows: 'tall', ground: 'lobby', cornice: 'heavy', kit: { base: 'ph:granite_wall', baseFloors: 2, piers: 1, pierW: 0.9, pierD: 0.35, bands: 'base', attic: true } },
  // Art Deco: continuous stone piers, bronze spandrels, setbacks and a crown.
  deco_limestone: { label: 'Art Deco limestone tower', family: 'deco', wall: 'ph:stone_tile_wall', trim: 'ph:stone_tile_wall', frame: '#2b2722', windows: 'deco', ground: 'lobby', cornice: 'deco', kit: { base: 'ph:granite_wall', baseFloors: 2, piers: 1, pierW: 0.8, pierD: 0.4, spandrel: 'metal', bands: 'base', setbacks: true, crown: 'pyramid' } },
  deco_brick: { label: 'Art Deco brick tower', family: 'deco', wall: 'ph:brick_wall_09', trim: 'ph:sandstone_blocks_08', frame: '#24211d', windows: 'deco', ground: 'shops', cornice: 'deco', kit: { base: 'ph:sandstone_blocks_08', baseFloors: 2, piers: 1, pierW: 0.7, pierD: 0.35, spandrel: 'metal', bands: 'base', setbacks: true, crown: 'stepped' } },
  deco_terracotta: { label: 'Art Deco terracotta tower', family: 'deco', wall: 'ph:marble_01', trim: 'ph:marble_01', frame: '#26303a', windows: 'deco', ground: 'lobby', cornice: 'deco', kit: { base: 'ph:granite_tile', baseFloors: 2, piers: 1, pierW: 0.7, pierD: 0.35, spandrel: 'metal', bands: 'base', setbacks: true, crown: 'lantern' } },
  // Modern: concrete, plaster and tile, mid-century to today.
  concrete_grid: { label: 'Concrete grid', family: 'modern', windowSet: ['wide', 'grid', 'ribbon'], wall: 'ph:concrete_wall_006', trim: 'ph:concrete', frame: '#2b2e33', windows: 'wide', ground: 'lobby', cornice: 'none', parapet: true, kit: { piers: 1, pierW: 0.45, pierD: 0.25, spandrel: 'recess' } },
  white_balconies: { label: 'White, balconies', family: 'modern', wall: 'ph:white_plaster_02', trim: 'ph:concrete', frame: '#30343a', windows: 'wide', ground: 'shops', cornice: 'none', parapet: true, balconies: true, kit: {} },
  tile_ribbon: { label: 'Tiles, ribbon windows', family: 'modern', windowSet: ['ribbon', 'wide'], wall: 'ph:rectangular_facade_tiles', trim: 'ph:concrete', frame: '#1d1f22', windows: 'ribbon', ground: 'lobby', cornice: 'none', parapet: true, kit: { bands: 'floor' } },
  panel_block: { label: 'Concrete panels', family: 'modern', windowSet: ['wide', 'classic'], wall: 'ph:concrete_panels', trim: 'ph:concrete', frame: '#3a3d42', windows: 'wide', ground: 'plain', cornice: 'none', parapet: true, balconies: true, kit: {} },
  // Industrial: brick and block, steel windows, loading doors.
  factory_brick: { label: 'Factory brick', family: 'industrial', windowSet: ['industrial', 'double'], wall: 'ph:factory_brick', trim: 'ph:concrete', frame: '#2f3133', windows: 'industrial', ground: 'loading', cornice: 'light', waterTower: 0.2, kit: { piers: 1, pierW: 0.7, pierD: 0.2, hood: 'lintel' } },
  block_warehouse: { label: 'Block warehouse', family: 'industrial', windowSet: ['industrial', 'wide'], wall: 'ph:concrete_block_wall', trim: 'ph:concrete', frame: '#3a3a38', windows: 'industrial', ground: 'loading', cornice: 'none', parapet: true, kit: {} },
  brick_warehouse: { label: 'Brick warehouse', family: 'industrial', wall: 'ph:brick_wall_001', trim: 'ph:concrete', frame: '#2b2c2a', windows: 'industrial', ground: 'loading', cornice: 'light', waterTower: 0.5, kit: { piers: 1, pierW: 0.8, pierD: 0.25, bands: 'base', hood: 'lintel' } },
  // Towers: glass curtain walls and a stone-grid office tower.
  glass_dark: { label: 'Glass tower, dark bronze', family: 'tower', wall: 'ph:metal_plate_02', trim: 'ph:granite_tile', frame: '#2a2622', ground: 'lobby', kit: { type: 'curtain', glass: '#161b20', mullion: '#2e2924', spandrel: '#1c1e21', fin: 0.28, tone: '#25292d' } },
  glass_silver: { label: 'Glass tower, silver', family: 'tower', wall: 'ph:metal_plate_02', trim: 'ph:granite_tile', frame: '#8d9399', ground: 'lobby', kit: { type: 'curtain', glass: '#1d2a33', mullion: '#9aa0a6', spandrel: '#4c535a', fin: 0.14, tone: '#4a545c' } },
  glass_blue: { label: 'Glass tower, blue', family: 'tower', wall: 'ph:metal_plate_02', trim: 'ph:granite_tile', frame: '#c3c8cc', ground: 'lobby', kit: { type: 'curtain', glass: '#1a3246', mullion: '#c6cbcf', spandrel: '#284056', fin: 0.08, tone: '#2c4559' } },
  stone_grid_tower: { label: 'Stone-grid office tower', family: 'tower', windowSet: ['grid', 'wide'], wall: 'ph:granite_tile', trim: 'ph:granite_tile', frame: '#1f2124', windows: 'grid', ground: 'lobby', cornice: 'none', parapet: true, kit: { piers: 1, pierW: 0.6, pierD: 0.3, spandrel: 'recess' } },
};
// Office towers with photo facades (ambientCG), with lit-window night variants: textured boxes, kept for
// cities and focus mode that ask for them by name (not picked by the generator).
for (const n of ['018', '019', '020', '021', '022', '024', '025']) {
  BUILDING_STYLES[`tower_${n}`] = { label: `Photo-facade tower ${n}`, family: 'photo', facade: `acg:Facade${n}A`, night: `acg:Facade${n}B`, trim: 'ph:concrete', frame: '#22262b', ground: 'lobby', kit: { type: 'photo' } };
}

/** The kit grammar of a style, with defaults filled in. */
export function kitOf(style) {
  const k = style?.kit ?? {};
  const type = k.type ?? (style?.facade ? 'photo' : 'masonry');
  return { type, baseFloors: 0, piers: 0, pierW: 0.6, pierD: 0.2, spandrel: null, bands: null, attic: false, hood: null, setbacks: false, crown: null, ...k, tone: k.tone ?? TEXTURE_TONE[style?.wall] ?? '#9a948c' };
}

/** Curtain-wall and photo towers: floors of FLOOR_H from the ground, a podium on big lots. */
export const isTowerStyle = (style) => ['curtain', 'photo'].includes(kitOf(style).type);

export const STYLE_FAMILIES = {};
for (const [id, s] of Object.entries(BUILDING_STYLES)) (STYLE_FAMILIES[s.family] ??= []).push(id);

/**
 * Districts (create_city district). mixed: glass towers and Art Deco downtown, stone, brick and
 * terracotta around them, industrial at the edge. downtown: the same, denser in towers and Deco.
 */
export const DISTRICTS = {
  mixed: 'Mixed: towers and Art Deco downtown, historic stone and brick around, industrial edge',
  downtown: 'Downtown: glass towers, Art Deco and Chicago-school stone offices',
  historic: 'Historic: stone, brick and terracotta (tall ones become Chicago-school offices or Art Deco)',
  deco: 'Art Deco: setback towers with crowns among stone and brick',
  modern: 'Modern: concrete, plaster and glass towers',
  industrial: 'Industrial: brick and block warehouses and lofts',
};

/** Street furniture styles: the lamps (and their banners). auto: by district. */
export const STREET_STYLES = {
  auto: 'By district: ornate double-globe lamps in historic and Deco streets, modern LED poles by towers, cobra heads in industrial streets',
  ornate: 'Ornate cast-iron double-globe lamps with banners',
  modern: 'Slim modern LED poles',
  cobra: 'Cobra-head lamps on galvanized poles',
};

/** The lamp style of a block side: the city's street_style, else by the block's district. */
export function lampStyleFor(e, district) {
  const s = e?.street_style;
  if (s && s !== 'auto' && STREET_STYLES[s]) return s;
  return district === 'industrial' ? 'cobra' : district === 'modern' ? 'modern' : 'ornate';
}

/** Street surfaces: ref -> [tile size, label]. */
export const ROAD_SURFACES = {
  'ph:asphalt_02': [3, 'Worn asphalt'],
  'ph:clean_asphalt': [2.1, 'Fresh asphalt'],
  'ph:asphalt_04': [4.04, 'Patched asphalt'],
  'ph:cobblestone_01': [2.4, 'Cobblestone'],
  'ph:cobblestone_floor_03': [2.4, 'Old cobblestone'],
  'ph:brick_pavement': [2, 'Brick road'],
};
export const SIDEWALK_SURFACES = {
  'ph:concrete_pavers': [1.92, 'Concrete pavers'],
  'ph:square_concrete_pavers': [1.8, 'Square pavers'],
  'ph:pavement_02': [2.12, 'Pavement'],
  'ph:pavement_04': [3.1, 'Large slabs'],
  'ph:herringbone_pavement': [2, 'Herringbone'],
  'ph:cobblestone_floor_03': [2.4, 'Cobbles'],
};

/** Thumbnail image for a texture or material ref. */
export function textureThumb(ref) {
  const [src, id] = String(ref ?? '').split(':');
  if (src === 'ph') return `https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=128&height=128`;
  if (src === 'acg') return `https://acg-media.struffelproductions.com/file/ambientCG-Web/media/thumbnail/256-PNG/${id}.png`;
  return '';
}
