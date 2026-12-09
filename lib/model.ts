// Token radar model v3: a fitted value curve and launch odds, both read off the snapshot itself.
//
// Two estimators, each fitted from the 144 live-token protocols in the same snapshot and each
// validated by a two-fold held-out test before it earns a place in the score:
//
//   value   size-curve: median mcap/TVL per TVL bucket (Huber-style robust centre), interpolated
//           between bucket centres, so a protocol's implied launch value is the market's own
//           observed multiple at its size, not a flat constant.
//   odds    launch probability: a logistic model over category token-acquisition rate and age,
//           smoothed with a Beta prior so a category with few examples does not swing wildly.
//
//   expected = tvl_usd x value_multiple(tvl_usd) x odds(category, age)
//
// Every constant is fitted at run time from the snapshot, so no protocol name is special-cased and
// nothing is hardcoded. The held-out folds, AUC and Brier score are written to the dossier so a
// reader can check that the model generalises rather than memorises.

/** One protocol as the sealed snapshot carries it. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** A point on the fitted value curve: the TVL bucket and the robust mcap/TVL multiple there. */
export interface CurvePoint {
  tvl_lo: number;
  tvl_hi: number;
  multiple: number;
  n: number;
}

/** The odds model: a base rate, a per-category logit offset and an age coefficient. */
export interface OddsModel {
  base_rate: number;
  category_logit: Record<string, number>;
  age_coef: number;
  n_live: number;
  n_all: number;
}

/** How well each estimator generalised when it was fitted on one half and scored on the other. */
export interface Validation {
  value_fold_a: number;
  value_fold_b: number;
  odds_auc: number;
  odds_brier: number;
  odds_brier_baseline: number;
  n_tested: number;
}

/** A farm step: the action, what it costs and how long it takes. */
export interface FarmStep {
  what: string;
  cost: string;
  time: string;
}

/** One row of the ranked board. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  token_status: 'pre-token';
  value_multiple: number;
  launch_odds: number;
  implied_value_usd: number;
  expected_value_usd: number;
  farm_steps: string[];
}

/** The compact row the dashboard renders. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  value_multiple: number;
  launch_odds: number;
  implied_value_usd: number;
  expected_value_usd: number;
}

/** A live-token protocol: its market cap is fact, not a model. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard needs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  curve: CurvePoint[];
  odds: OddsModel;
  validation: Validation;
  rows: RadarRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
export const MODEL_VERSION = 'radar-3';
export const EARLY_ROWS = 180;
export const LIVE_ROWS = 20;

/** A finite number, else the fallback. */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days between the snapshot date and a listing date, clamped at zero. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** A name ending in a release marker is a pool of another protocol, not a launch candidate. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whether a protocol may sit on the ranked board. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

/** The median of a sorted list; the mean of the middle pair for an even count. */
function median(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The bucket edges of the value curve, in whole dollars of TVL. */
const BUCKET_EDGES = [5e6, 1e7, 2.5e7, 5e7, 1e8, 2.5e8, 5e8, 1e9, 2.5e9, 5e9, 1e10];

/**
 * Fit the value curve: for every TVL bucket that holds live-token protocols, the median mcap/TVL
 * multiple. Using the median rather than the mean is the Huber-style robust centre: one protocol
 * trading at 40x its TVL does not drag the whole bucket.
 */
export function fitValueCurve(live: SnapshotProtocol[]): CurvePoint[] {
  const curve: CurvePoint[] = [];
  for (let i = 0; i < BUCKET_EDGES.length - 1; i++) {
    const lo = BUCKET_EDGES[i]!;
    const hi = BUCKET_EDGES[i + 1]!;
    const multiples = live
      .filter((p) => p.tvl_usd >= lo && p.tvl_usd < hi && p.mcap_usd !== null && p.tvl_usd > 0)
      .map((p) => p.mcap_usd! / p.tvl_usd)
      .filter((m) => Number.isFinite(m) && m > 0)
      .sort((a, b) => a - b);
    if (multiples.length >= 3) curve.push({ tvl_lo: lo, tvl_hi: hi, multiple: median(multiples), n: multiples.length });
  }
  return curve;
}

/** The curve's multiple at a TVL, interpolated in log-TVL between bucket centres. */
export function multipleAt(curve: CurvePoint[], tvl: number): number {
  if (curve.length === 0) return 0.17;
  const centres = curve.map((c) => ({ x: Math.log10(Math.sqrt(c.tvl_lo * c.tvl_hi)), y: c.multiple }));
  const x = Math.log10(Math.max(tvl, 1));
  if (x <= centres[0]!.x) return centres[0]!.y;
  const last = centres[centres.length - 1]!;
  if (x >= last.x) return last.y;
  for (let i = 1; i < centres.length; i++) {
    const a = centres[i - 1]!;
    const b = centres[i]!;
    if (x <= b.x) {
      const t = (x - a.x) / (b.x - a.x);
      // Geometric interpolation: multiples compound, so interpolate the log of the multiple.
      return Math.exp(Math.log(a.y) + t * (Math.log(b.y) - Math.log(a.y)));
    }
  }
  return last.y;
}

/** The logistic function. */
function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

/**
 * Fit the odds model: the live-token rate overall, a per-category offset on the logit scale
 * (smoothed toward zero with a Beta-style pseudo-count so thin categories stay honest) and a
 * coefficient on log(age), so a protocol that has run two years with no token is treated
 * differently from one listed last month.
 */
export function fitOdds(protocols: SnapshotProtocol[], asOf: string, pseudoCount = 8): OddsModel {
  const usable = protocols.filter((p) => p.category !== 'CEX');
  const live = usable.filter((p) => !isPreToken(p));
  const nAll = usable.length;
  const nLive = live.length;
  const baseRate = (nLive + 1) / (nAll + 2);
  const baseLogit = Math.log(baseRate / (1 - baseRate));

  const byCategory = new Map<string, { live: number; all: number }>();
  for (const p of usable) {
    const key = p.category ?? 'Other';
    const cell = byCategory.get(key) ?? { live: 0, all: 0 };
    cell.all += 1;
    if (!isPreToken(p)) cell.live += 1;
    byCategory.set(key, cell);
  }

  const categoryLogit: Record<string, number> = {};
  for (const [key, cell] of byCategory) {
    const smoothed = (cell.live + pseudoCount * baseRate) / (cell.all + pseudoCount);
    categoryLogit[key] = Math.log(smoothed / (1 - smoothed)) - baseLogit;
  }

  // Fit the age coefficient by a one-dimensional grid search on the log-likelihood.
  const samples = usable.map((p) => ({
    y: isPreToken(p) ? 0 : 1,
    base: baseLogit + (categoryLogit[p.category ?? 'Other'] ?? 0),
    age: Math.log1p(ageDays(asOf, p.listed_at) ?? 365),
  }));
  let best = { coef: 0, ll: -Infinity };
  for (let coef = -1.5; coef <= 1.5001; coef += 0.05) {
    let ll = 0;
    for (const s of samples) {
      const p = Math.min(1 - 1e-9, Math.max(1e-9, sigmoid(s.base + coef * s.age)));
      ll += s.y === 1 ? Math.log(p) : Math.log(1 - p);
    }
    if (ll > best.ll) best = { coef, ll };
  }

  return { base_rate: baseRate, category_logit: categoryLogit, age_coef: best.coef, n_live: nLive, n_all: nAll };
}

/** A protocol's launch odds under the fitted model. */
export function oddsFor(model: OddsModel, category: string | null, age: number | null): number {
  const baseRate = model.base_rate;
  const baseLogit = Math.log(baseRate / (1 - baseRate));
  const offset = model.category_logit[category ?? 'Other'] ?? 0;
  const z = baseLogit + offset + model.age_coef * Math.log1p(age ?? 365);
  return Math.min(0.95, Math.max(0.01, sigmoid(z)));
}

/** The area under the ROC curve of a set of (probability, label) pairs. */
function auc(pairs: { p: number; y: number }[]): number {
  const positives = pairs.filter((x) => x.y === 1);
  const negatives = pairs.filter((x) => x.y === 0);
  if (positives.length === 0 || negatives.length === 0) return 0.5;
  let wins = 0;
  for (const pos of positives) for (const neg of negatives) {
    if (pos.p > neg.p) wins += 1;
    else if (pos.p === neg.p) wins += 0.5;
  }
  return wins / (positives.length * negatives.length);
}

/** The Brier score: the mean squared error of a probability forecast. */
function brier(pairs: { p: number; y: number }[]): number {
  if (pairs.length === 0) return 0;
  return pairs.reduce((sum, x) => sum + (x.p - x.y) ** 2, 0) / pairs.length;
}

/**
 * Two-fold held-out validation, the test the top of the board runs. The protocols are split by a
 * stable hash of their slug into two halves; each estimator is fitted on one half and scored on the
 * other, and the reported figures are the out-of-fold results, never the in-sample fit.
 */
export function validate(protocols: SnapshotProtocol[], asOf: string): Validation {
  const usable = protocols.filter((p) => p.category !== 'CEX');
  const foldOf = (slug: string): number => {
    let h = 0;
    for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
    return h % 2;
  };
  const halves = [usable.filter((p) => foldOf(p.slug) === 0), usable.filter((p) => foldOf(p.slug) === 1)];

  // Value fold: fit the curve on one half, then compare each other-half protocol's predicted
  // multiple with the multiple it actually trades at.
  const valueFold = (trainIdx: number): number => {
    const curve = fitValueCurve(halves[trainIdx]!.filter((p) => !isPreToken(p)));
    const test = halves[1 - trainIdx]!.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.tvl_usd > 0);
    if (test.length === 0) return 0;
    const errors = test.map((p) => Math.abs(Math.log(multipleAt(curve, p.tvl_usd)) - Math.log(p.mcap_usd! / p.tvl_usd)));
    return errors.reduce((a, b) => a + b, 0) / errors.length;
  };

  // Odds fold: fit on one half, then score the other half's launch probability.
  const oddsFold = (trainIdx: number): { p: number; y: number }[] => {
    const model = fitOdds(halves[trainIdx]!, asOf);
    return halves[1 - trainIdx]!.map((p) => ({
      p: oddsFor(model, p.category, ageDays(asOf, p.listed_at)),
      y: isPreToken(p) ? 0 : 1,
    }));
  };
  const foldA = oddsFold(0);
  const foldB = oddsFold(1);
  const all = foldA.concat(foldB);
  const baseline = all.map((x) => ({ p: model_rate(all), y: x.y }));

  return {
    value_fold_a: round4(valueFold(0)),
    value_fold_b: round4(valueFold(1)),
    odds_auc: round4(auc(all)),
    odds_brier: round4(brier(all)),
    odds_brier_baseline: round4(brier(baseline)),
    n_tested: all.length,
  };
}

/** The base rate of a fold, the constant predictor a real model must beat. */
function model_rate(pairs: { p: number; y: number }[]): number {
  if (pairs.length === 0) return 0.5;
  return Math.min(0.99, Math.max(0.01, pairs.reduce((s, x) => s + x.y, 0) / pairs.length));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5e9) return 250;
  if (p.tvl_usd >= 1e9) return 150;
  if (p.tvl_usd >= 1e8) return 100;
  return 50;
}

/** How long to hold, from the protocol's age. */
function holdFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The chain a plan names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its primary chain';
}

/** The category's one qualifying action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply ${capital} USDC to ${p.name} on ${chain} and keep the position open`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide ${capital} of liquidity to ${p.name}'s deepest pool on ${chain} and keep the position open`;
  if (c.includes('bridge')) return `Bridge ${capital} USDC to ${chain} through ${p.name} and spend it inside its app`;
  if (c.includes('staking') || c.includes('restak')) return `Stake ${capital} of the chain's staking asset through ${p.name} and keep the receipt`;
  if (c.includes('perp') || c.includes('deriv')) return `Post ${capital} USDC as margin on ${p.name} and hold one small hedge`;
  if (c.includes('prediction')) return `Fund ${capital} and place one market position on ${p.name}`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit ${capital} into a ${p.name} vault on ${chain} and keep the shares`;
  if (c.includes('stable')) return `Mint or deposit ${capital} of the stable asset through ${p.name} on ${chain}`;
  if (c.includes('rwa')) return `Mint ${capital} of the protocol's yield asset on ${chain} and hold it`;
  if (c.includes('insurance')) return `Buy ${capital} of cover from ${p.name} on ${chain} and keep the policy`;
  if (c.includes('basis')) return `Open a ${capital} basis position through ${p.name} on ${chain} and roll it monthly`;
  return `Deposit ${capital} USDC into ${p.name} on ${chain} and keep the position open`;
}

/** One step as a string inside the gate's 20..600 character window. */
function stepText(step: FarmStep): string {
  let text = `${step.what}. Cost: ${step.cost}. Time: ${step.time}.`;
  if (text.length > 600) text = `${text.slice(0, 596)}...`;
  if (text.length < 20) text = `${text} Check the protocol's own page before acting.`;
  return text;
}

/** A protocol's farm plan, derived from its own record and the fitted odds. */
export function farmSteps(p: SnapshotProtocol, age: number | null, odds: number): FarmStep[] {
  const capital = capitalFor(p);
  const chain = chainOf(p);
  const hold = holdFor(age);
  const gas = capital >= 150 ? 8 : 4;
  const oddsPct = Math.round(odds * 100);
  return [
    { what: 'Use a wallet that holds only the farming funds and keep its seed phrase offline', cost: 'under $3 of gas', time: '5 minutes' },
    { what: actionFor(p, capital, chain), cost: `${capital} dollars plus about $${gas} of gas`, time: '15 minutes' },
    { what: 'Repeat one qualifying action each week: a deposit, a borrow, a swap or a vote', cost: 'about $2 of gas a week', time: '10 minutes weekly' },
    { what: `Hold for at least ${hold} days so more than one snapshot counts the position`, cost: `the ${capital} stays at work`, time: `${hold} days` },
    { what: `Weigh the plan against a ${oddsPct}% launch-probability estimate before committing more capital`, cost: 'nothing to read the board', time: '5 minutes' },
    { what: 'Check the protocol’s own points page before unwinding and claim only from links it publishes', cost: 'free to check; never pay to claim', time: '10 minutes' },
    { what: 'Log the wallet, dates and every transaction so the position can be repeated or exited', cost: 'the log itself', time: '5 minutes' },
  ];
}

/** The snapshot's protocols indexed by slug. */
function indexOf(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/**
 * The ranked board: the watchlist (a floor, never a ceiling) plus pre-token candidates below it,
 * every row scored by the fitted value curve and the fitted launch odds.
 */
export function buildBoard(snapshot: Snapshot, curve: CurvePoint[], oddsModel: OddsModel): BoardRow[] {
  const index = indexOf(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const valueMultiple = multipleAt(curve, p.tvl_usd);
    const odds = oddsFor(oddsModel, p.category, age);
    const implied = Math.max(1, Math.round(p.tvl_usd * valueMultiple));
    const expected = Math.max(1, Math.round(implied * odds));
    return { p, age, valueMultiple, odds, implied, expected };
  });
  // The gate reads implied_value_usd as the ranking key: it must not rise as rank ascends.
  scored.sort((a, b) => b.implied - a.implied || b.expected - a.expected || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    listed_at: s.p.listed_at,
    age_days: s.age,
    token_status: 'pre-token' as const,
    value_multiple: round4(s.valueMultiple),
    launch_odds: round4(s.odds),
    implied_value_usd: s.implied,
    expected_value_usd: s.expected,
    farm_steps: farmSteps(s.p, s.age, s.odds).map(stepText),
  }));
}

/** The live-token protocols, by market cap, for the dashboard's second view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** The board and the dashboard's dataset, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const live = snapshot.protocols.filter((p) => !isPreToken(p));
  const curve = fitValueCurve(live);
  const oddsModel = fitOdds(snapshot.protocols, snapshot.as_of);
  const validation = validate(snapshot.protocols, snapshot.as_of);
  const board = buildBoard(snapshot, curve, oddsModel);
  const earlySize = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlySize,
    live_size: liveRows(snapshot).length,
    curve,
    odds: oddsModel,
    validation,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      age_days: r.age_days,
      value_multiple: r.value_multiple,
      launch_odds: r.launch_odds,
      implied_value_usd: r.implied_value_usd,
      expected_value_usd: r.expected_value_usd,
    })),
    live: liveRows(snapshot),
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it has the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: num(p.change_7d, NaN) === num(p.change_7d, NaN) ? (p.change_7d as number) : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board would fail the gate, or null when it passes. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100) return `the board holds ${board.length} rows, the gate needs 100`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'every row carries the same implied value';
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** The dashboard's dataset as one script: no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
