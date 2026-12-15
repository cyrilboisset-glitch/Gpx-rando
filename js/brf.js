// Profil BRouter « rando calme » : généré à partir du profil de randonnée de référence (brf-template.js)
// en réglant ses paramètres et en ajoutant une pénalité de fréquentation (routes passantes, GR très
// fréquentés) et une préférence de revêtement (dur / terre / mixte, sol détrempé).
import TEMPLATE from './brf-template.js';

/** Niveau → difficulté SAC maximale acceptée / préférée. */
const SAC = { facile: [1, 1], moyen: [2, 1], sportif: [3, 2], montagne: [3, 3] };

/**
 * Options :
 *  quiet     0–100 : sévérité contre les routes passantes et les GR fréquentés
 *  hard      0–100 | null : part de goudron souhaitée (100 = que du dur, 0 = que de la terre, null = indifférent)
 *  wet       bool : sol détrempé (évite la boue, les chemins argileux, le grade5)
 *  level     facile | moyen | sportif | montagne
 */
export function normalizeOptions(o = {}) {
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : lo));
  return {
    quiet: Math.round(clamp(o.quiet ?? 60, 0, 100) / 10) * 10,
    hard: o.hard == null ? null : Math.round(clamp(o.hard, 0, 100) / 25) * 25,
    wet: !!o.wet,
    noAsphalt: !!o.noAsphalt,
    forest: !!o.forest,
    level: SAC[o.level] ? o.level : 'moyen',
  };
}

export function profileKey(o) {
  const n = normalizeOptions(o);
  return `rc2-q${n.quiet}-h${n.hard ?? 'x'}-w${n.wet ? 1 : 0}-a${n.noAsphalt ? 1 : 0}-f${n.forest ? 1 : 0}-${n.level}`;
}

function sub(text, re, replacement) {
  if (!re.test(text)) throw new Error(`profil : ligne introuvable (${re})`);
  return text.replace(re, replacement);
}

export function buildProfileText(opts) {
  const o = normalizeOptions(opts);
  const q = o.quiet / 100;
  // Poids de la préférence de revêtement : hard=100 → pénalise la terre ; hard=0 → pénalise le goudron.
  const h = o.hard == null ? 0.5 : o.hard / 100;
  const wHard = o.hard == null ? 0 : Math.max(0, h - 0.5) * 2 * 1.4; // pénalité sur le dur (mode terre)
  const wSoft = o.hard == null ? 0 : Math.max(0, 0.5 - h) * 2 * 1.4; // pénalité sur la terre (mode goudron)
  // NB : « dur » pénalise donc la terre ; on nomme les poids par ce qu'ils PÉNALISENT.
  const penaltyOnSoil = wHard;
  const penaltyOnHard = o.noAsphalt ? Math.max(wSoft, 1.6) : wSoft; // « éviter le bitume »
  const [sacLimit, sacPref] = SAC[o.level];

  let t = TEMPLATE;
  t = sub(t, /^assign\s+iswet\s+0\b.*$/m, `assign   iswet                    ${o.wet ? 1 : 0}`);
  t = sub(t, /^assign\s+hiking_routes_preference\s+0\.20\b.*$/m, 'assign   hiking_routes_preference 0.0');
  if (o.forest) t = sub(t, /^assign\s+consider_forest\s*=\s*false\b.*$/m, 'assign   consider_forest        = true');
  t = sub(t, /^assign\s+SAC_scale_limit\s+3\b.*$/m, `assign   SAC_scale_limit          ${sacLimit}`);
  t = sub(t, /^assign\s+SAC_scale_preferred\s+1\b.*$/m, `assign   SAC_scale_preferred      ${sacPref}`);
  // Variables globales de « rando calme »
  t = sub(
    t,
    /^assign\s+shortest_way\s+0\b.*$/m,
    `assign   shortest_way             0
assign   quiet                    ${q.toFixed(2)}
assign   pen_on_soil              ${penaltyOnSoil.toFixed(2)}
assign   pen_on_hard              ${penaltyOnHard.toFixed(2)}
assign   wetmode                  ${o.wet ? 1 : 0}`
  );
  // Pénalité de fréquentation et de revêtement (s'ajoute au coût du tronçon).
  t = sub(
    t,
    /^assign\s+trafficpenalty\s*=\s*0.*$/m,
    `assign hardway
  if surface= then ( if highway=path|footway|bridleway|track|steps then tracktype=grade1 else true )
  else or ispaved surface=compacted|fine_gravel|cobblestone|sett

assign busyroad
  if highway=trunk|trunk_link|primary|primary_link then 14
  else if highway=secondary|secondary_link then 9
  else if highway=tertiary|tertiary_link then ( if issidewalk then 3 else 5 )
  else if highway=unclassified then 1.2
  else if highway=residential|living_street then 1.0
  else if highway=service then 0.2
  else 0

assign popularroute
  if or route_hiking_iwn=yes route_hiking_nwn=yes then 0.9
  else if route_hiking_rwn=yes then 0.35
  else 0

assign mudpenalty
  if not wetmode then 0
  else if surface=mud then 6
  else if tracktype=grade5 then 3
  else if smoothness=very_bad|horrible|very_horrible|impassable then 3
  else if smoothness=bad then 0.8
  else 0

assign surfpenalty
  if hardway then pen_on_hard else pen_on_soil

assign trafficpenalty = add ( multiply quiet add busyroad popularroute ) add mudpenalty surfpenalty`
  );
  return t;
}
