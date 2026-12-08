#!/usr/bin/env node
// Strict gatekeeper for episode_plan.json (pipeline/validate_plan.mjs)
// Usage:
//   node pipeline/validate_plan.mjs --plan work/<episode>/episode_plan.json --strict

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const menuShots = JSON.parse(readFileSync(join(root, "menu", "shots.json"), "utf8")).shots;
const validKeys = new Set(menuShots.map((s) => s.key));

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const planIdx = args.indexOf("--plan");
if (planIdx < 0 || !args[planIdx + 1]) {
  console.error("usage: node pipeline/validate_plan.mjs --plan <path/to/episode_plan.json> [--strict]");
  process.exit(1);
}

const planPath = resolve(args[planIdx + 1]);
if (!existsSync(planPath)) {
  console.error(`validate_plan: file not found -> ${planPath}`);
  process.exit(1);
}

const episodeDir = dirname(planPath);
const plan = JSON.parse(readFileSync(planPath, "utf8"));
const clips = Array.isArray(plan.clips) ? plan.clips : [];

const errors = [];
const warnings = [];

if (plan.resolution !== "1920x1080" || Number(plan.fps) !== 30) {
  errors.push(`resolution/fps must be 1920x1080 @ 30fps (got ${plan.resolution} @ ${plan.fps}fps)`);
}

if (clips.length === 0) {
  errors.push("episode_plan.json contains 0 clips");
}

let expectedCursor = 0.0;
let prevKey = "";
let peakCount = 0;
let lastPeakSec = -999.0;

for (let i = 0; i < clips.length; i++) {
  const c = clips[i];
  const label = c.clip_id || `clip_${i + 1}`;
  const st = Number(c.start_sec);
  const ed = Number(c.end_sec);
  const dur = Number(c.duration);

  if (!Number.isFinite(st) || !Number.isFinite(ed) || ed <= st) {
    errors.push(`${label}: invalid start_sec/end_sec (${st} -> ${ed})`);
  }
  if (Math.abs(st - expectedCursor) > 0.05) {
    errors.push(`${label}: timeline gap/overlap detected at ${st}s (expected ${expectedCursor.toFixed(3)}s)`);
  }
  if (Math.abs((ed - st) - dur) > 0.05) {
    errors.push(`${label}: duration (${dur}s) does not match end_sec - start_sec (${(ed - st).toFixed(3)}s)`);
  }
  expectedCursor = ed;

  if (!validKeys.has(c.shot_key)) {
    errors.push(`${label}: unknown shot_key "${c.shot_key}" (not in menu/shots.json)`);
  }
  if (c.shot_key === prevKey) {
    errors.push(`${label}: consecutive duplicate shot_key "${c.shot_key}"`);
  }
  prevKey = c.shot_key;

  if (c.is_impact || c.energy_level === "peak") {
    peakCount++;
    if (st - lastPeakSec < 20.0) {
      warnings.push(`${label}: peak impact shot is only ${(st - lastPeakSec).toFixed(1)}s after previous peak (recommended >= 25s)`);
    }
    lastPeakSec = st;
  }

  const totalFrames = Number(c.total_frames || c.props?.durationInFrames || 0);
  if (totalFrames < 45) {
    errors.push(`${label}: total_frames (${totalFrames}) is shorter than minimum 45f (1.5s)`);
  }

  const mediaUrls = c.props?.mediaUrls || [];
  for (const relMedia of mediaUrls) {
    if (!relMedia || relMedia.startsWith("http")) continue;
    const absMedia = resolve(episodeDir, relMedia);
    const studioPubMedia = resolve(root, "studio", "public", relMedia);
    if (!existsSync(absMedia) && !existsSync(studioPubMedia)) {
      errors.push(`${label}: missing image asset "${relMedia}"`);
    }
  }
  const vidUrl = c.props?.videoUrl;
  if (vidUrl && !vidUrl.startsWith("http")) {
    const absVid = resolve(episodeDir, vidUrl);
    const studioPubVid = resolve(root, "studio", "public", vidUrl);
    if (!existsSync(absVid) && !existsSync(studioPubVid)) {
      errors.push(`${label}: missing video asset "${vidUrl}"`);
    }
  }
}

// ───── V5 语义分级门禁（仅对经过 pipeline/semantic_pass.py 的 plan 生效；旧 plan 行为不变） ─────
if (plan.semantic_pass_version) {
  const rules = plan.semantic_rules || {};
  const COOLDOWN = Number(rules.cooldown ?? 4);
  const MAX_USES = Number(rules.max_uses ?? (clips.length > 30 ? 3 : 2));
  const MIN_READ = Number(rules.min_read_frames ?? 60);
  const lastSeen = new Map();
  const uses = new Map();
  let sCount = 0;
  clips.forEach((c, i) => {
    const label = c.clip_id || `clip_${i + 1}`;
    const k = c.shot_key;
    if (lastSeen.has(k) && i - lastSeen.get(k) < COOLDOWN) {
      (strict ? errors : warnings).push(`${label}: shot_key "${k}" reused within cooldown (${i - lastSeen.get(k)} < ${COOLDOWN} clips)`);
    }
    lastSeen.set(k, i);
    uses.set(k, (uses.get(k) || 0) + 1);
    const tier = c.props?.tier || c.tier;
    if (!["S", "A", "B", "C"].includes(tier)) {
      warnings.push(`${label}: missing/invalid semantic tier "${tier}"`);
    }
    if (tier === "S") {
      sCount++;
      const tf = Number(c.total_frames || c.props?.durationInFrames || 0);
      const bay = Number(c.props?.bayStartFrame);
      if (!Number.isFinite(bay)) {
        errors.push(`${label}: S tier without props.bayStartFrame`);
      } else if (tf - bay < MIN_READ) {
        errors.push(`${label}: S tier reading time ${(tf - bay)}f < ${MIN_READ}f (${(MIN_READ / 30).toFixed(1)}s) — 观众看不清`);
      }
      const hasFormula = Array.isArray(c.props?.formula?.lines) && c.props.formula.lines.length > 0;
      if (!(c.props?.mediaUrls || []).length && !c.props?.heroUrl && !hasFormula) {
        errors.push(`${label}: S tier without hero image (props.mediaUrls empty)`);
      }
      if (hasFormula) {
        const fl = c.props.formula.lines;
        const tf2 = Number(c.total_frames || c.props?.durationInFrames || 0);
        fl.forEach((ln, k) => {
          if (!ln.text || !Number.isFinite(Number(ln.f))) errors.push(`${label}: formula line ${k + 1} invalid`);
          else if (Number(ln.f) >= tf2 - 8) errors.push(`${label}: formula line ${k + 1} starts at ${ln.f}f, too late to be written (clip ${tf2}f)`);
        });
      }
      if (c.is_impact) {
        warnings.push(`${label}: S tier uses a peak impact shot (wasted under reading bay)`);
      }
    }
  });
  for (const [k, n] of uses) {
    if (n > MAX_USES) (strict ? errors : warnings).push(`shot_key "${k}" used ${n} times (> ${MAX_USES} per episode)`);
  }
  if (clips.length && sCount / clips.length > 0.5) {
    warnings.push(`S tier share ${(100 * sCount / clips.length).toFixed(0)}% > 50% — 画面会偏"幻灯片"，建议在 narrative.json 降级部分 S`);
  }
  console.log(`[validate_plan] V5 semantic: S${sCount} · cooldown ${COOLDOWN} · max_uses ${MAX_USES} · min_read ${MIN_READ}f`);
}

// ───── V5.1 文字完整性 / 图片槽位 / 品牌安全门禁（仅对 semantic_pass v5.1+ 的 plan 生效） ─────
if (plan.semantic_pass_version && plan.semantic_pass_version !== "v5.0") {
  const rules = plan.semantic_rules || {};
  const BAD_END = String(rules.bad_end_chars ?? "的了到超和与在是第");
  const TITLE_MAX = Number(rules.title_max ?? 8);
  const WALL = new Set(rules.decor_wallpaper_tiers || []);
  const UNSAFE = new Set(rules.brand_unsafe_shots || []);
  let director = {};
  try {
    const di = JSON.parse(readFileSync(join(root, "menu", "director-index.json"), "utf8"));
    for (const s of di.shots || []) director[s.key] = s;
  } catch (e) {
    warnings.push(`cannot read menu/director-index.json for slot checks (${e.message})`);
  }
  const cutNumber = (title, text) => {
    if (!title || !/\d$/.test(title)) return false;
    const t = String(text || "").replace(/\s+/g, "");
    let at = t.indexOf(title);
    while (at >= 0) {
      const nx = t.charAt(at + title.length);
      if (nx && /[\d.．]/.test(nx)) return true;
      at = t.indexOf(title, at + 1);
    }
    return false;
  };
  const titleProblem = (title, subtitle, text) => {
    if (!title || title.length < 2 || title.length > TITLE_MAX) return `length ${title ? title.length : 0} not in 2~${TITLE_MAX}`;
    if (BAD_END.includes(title.charAt(title.length - 1))) return `ends with dangling char "${title.charAt(title.length - 1)}"`;
    if (cutNumber(title, text)) return "number cut off";
    if (subtitle && (subtitle === title || subtitle.startsWith(title))) return "repeats subtitle";
    return "";
  };
  let titleBad = 0, denseBad = 0;
  clips.forEach((c, i) => {
    const label = c.clip_id || `clip_${i + 1}`;
    const p = c.props || {};
    const tp = titleProblem(String(p.anchorTitle || ""), String(p.subtitle || ""), c.text);
    if (tp) { titleBad++; errors.push(`${label}: anchorTitle "${p.anchorTitle}" ${tp}`); }
    if (!p.subtitle) warnings.push(`${label}: empty subtitle (shot may fall back to upstream demo text)`);
    const tier = p.tier || c.tier;
    if (tier === "S") {
      const hp = titleProblem(String(p.heroTitle || ""), "", c.text);
      if (hp) { titleBad++; errors.push(`${label}: heroTitle "${p.heroTitle}" ${hp}`); }
    }
    const shot = director[c.shot_key] || {};
    const decorLike = shot.asset === "icons" || shot.image_readability === "multi-decor";
    const dens = c.media_density || {};
    const media = p.mediaUrls || [];
    if (decorLike && !WALL.has(tier) && media.some((m) => dens[m] === "dense")) {
      denseBad++;
      errors.push(`${label}: dense infographic placed into ${shot.asset === "icons" ? "icon" : "multi-decor"} slots of "${c.shot_key}"`);
    }
    if (!decorLike && tier !== "S" && !WALL.has(tier) && c.hero_density === "dense" && media.length && dens[media[0]] === "dense"
        && !["hero-clear", "text-only"].includes(shot.image_readability)) {
      denseBad++;
      errors.push(`${label}: dense hero image in "${shot.image_readability}" shot "${c.shot_key}" (only hero-clear or S reading bay)`);
    }
    if (UNSAFE.has(c.shot_key)) errors.push(`${label}: shot "${c.shot_key}" is listed in brand_unsafe_shots`);
  });
  console.log(`[validate_plan] V5.1 text/slot/brand: title issues ${titleBad} · dense-in-decor ${denseBad} · unsafe ${clips.filter((c) => UNSAFE.has(c.shot_key)).length}`);
}

// ───── V5.2 实体级图文门禁（仅对含 entity_catalog 的 plan 生效） ─────
// 报错（ERROR）只针对 narrative.json 明确声明的实体（declared）；自动识别的实体只给 WARN。素材缺口不阻断渲染。
if (plan.entity_catalog) {
  const cat = plan.entity_catalog;
  const rules = plan.semantic_rules || {};
  const STRICT = new Set(rules.entity_strict_tiers || ["S", "A", "B"]);
  const TOL = Number(rules.card_sync_tol_frames ?? 30);
  // 一张图可以被叙事稿合法地同时声明给两个实体（如同一张合照兼顾商业发票 + 贸易合同），
  // 升级为一对多集合，避免用单一归属名误判另一个合法实体的"张冠李戴"
  const img2ents = {};
  for (const [name, v] of Object.entries(cat)) for (const im of v.images || []) (img2ents[im] ||= new Set()).add(name);
  let miscast = 0, missing = 0, offsync = 0;
  clips.forEach((c, i) => {
    const label = c.clip_id || `clip_${i + 1}`;
    const p = c.props || {};
    const tier = p.tier || c.tier;
    if (!STRICT.has(tier)) return;
    const ents = Array.isArray(c.entities) ? c.entities : [];
    const names = new Set(ents.map((e) => e.name));
    const rc = Array.isArray(p.rollcall) ? p.rollcall : [];
    const shown = [...(p.mediaUrls || []), ...(p.heroUrl ? [p.heroUrl] : []), ...rc.flatMap((x) => x.images || [])];
    for (const m of new Set(shown)) {
      const owners = img2ents[m];
      if (owners && ![...owners].some((o) => names.has(o))) {
        miscast++;
        const ownerLabel = [...owners].join("/");
        const isDeclared = [...owners].some((o) => cat[o]?.declared);
        (isDeclared ? errors : warnings).push(`${label}: image of "${ownerLabel}" shown but none of [${ownerLabel}] is mentioned in this clip (张冠李戴 / 预告)`);
      }
    }
    const bay = Number(p.bayStartFrame ?? -1);
    for (const e of ents) {
      const imgs = e.images || [];
      if (!imgs.length) continue;
      const declared = Boolean(e.declared || cat[e.name]?.declared);
      if (!imgs.some((m) => shown.includes(m))) {
        missing++;
        (declared ? errors : warnings).push(`${label}: "${e.name}" is mentioned but none of its images is on screen (说到未出现)`);
        continue;
      }
      if (rc.length && Number(e.f) >= bay) {
        const card = rc.find((x) => (x.images || []).some((m) => imgs.includes(m)));
        if (card && Math.abs(Number(card.f) - Number(e.f)) > TOL) {
          offsync++;
          (declared ? errors : warnings).push(`${label}: roll-call card "${e.name}" at ${card.f}f vs spoken at ${e.f}f (> ±${TOL}f)`);
        }
      }
    }
  });
  console.log(`[validate_plan] V5.2 entity: miscast ${miscast} · missing ${missing} · off-sync ${offsync} (errors only for narrative-declared entities)`);
}

// ───── V5.4 点菜覆盖门禁（仅含 selection_coverage 的 plan） ─────
if (plan.selection_coverage) {
  const cov = plan.selection_coverage;
  const used = new Set(clips.map((c) => c.shot_key));
  const listed = new Set((cov.uncovered || []).map((x) => x.key));
  for (const x of cov.uncovered || []) {
    if (!x.reason) errors.push(`selection: picked shot "${x.key}" not used and no reason given`);
    else warnings.push(`selection: picked shot "${x.key}" not used — ${x.reason}`);
  }
  if (Number(cov.covered) + listed.size !== Number(cov.picked)) {
    errors.push(`selection: coverage bookkeeping mismatch (${cov.covered} + ${listed.size} != ${cov.picked})`);
  }
  for (const b of cov.borrowed || []) warnings.push(`selection: ${b.clip} borrowed non-picked shot "${b.key}"`);
  const usedPicked = Object.keys(cov.uses || {}).filter((k) => used.has(k)).length;
  console.log(`[validate_plan] V5.4 selection: picked ${cov.picked} · on screen ${cov.covered} · not used ${listed.size} · borrowed ${(cov.borrowed || []).length} · distinct used ${usedPicked}`);
}

// ───── V10 图内句级标注门禁（仅含 props.heroMarks 的段；未声明 marks 的期数此段完全不执行） ─────
// cue 逐字时间轴与 pipeline/semantic_pass.py → cue_char_frame 同一算法；containRect / magnifySize /
// placeMagnifier 与 studio/src/components/HeroMarks.tsx 同一算法——三处改动必须同步。
const hmClips = clips.filter((c) => Array.isArray(c.props?.heroMarks) && c.props.heroMarks.length);
if (hmClips.length) {
  const rules = plan.semantic_rules || {};
  const LEAD = Number(rules.hero_mark_lead_frames ?? 4);
  const TOL = Number(rules.hero_mark_sync_tol_frames ?? 6);
  const GAP = Number(rules.hero_mark_min_gap_frames ?? 8);
  const MR = rules.hero_magnify || {};
  const MAG = { width: Number(MR.width ?? 520), maxH: Number(MR.max_h ?? 340), maxUpscale: Number(MR.max_upscale ?? 2.2) };
  const MIN_GAIN = Number(rules.hero_magnify_min_gain ?? 1.25);
  const STYLES = new Set(["spot", "box", "underline", "magnify"]);
  const KINDS = new Set(["point", "stack"]);
  const FPS = Number(plan.fps) || 30;
  // ReadingBay.tsx 卡片几何与安全区（屏幕坐标）
  const CARD = {
    "glass-card": { w: 1240, h: 698, left: 340, top: 134, safe: { x: 40, y: 96, w: 1840, h: 776 } },
    "split-panel": { w: 1188, h: 668, left: 72, top: 150, safe: { x: 40, y: 110, w: 1250, h: 750 } },
  };
  let subs = [];
  const gridPath = join(episodeDir, "timeline_grid.json");
  if (existsSync(gridPath)) {
    try { subs = JSON.parse(readFileSync(gridPath, "utf8")).subtitles || []; } catch (e) { warnings.push(`V10: cannot read timeline_grid.json (${e.message}), cue sync not re-checked`); }
  } else {
    warnings.push("V10: timeline_grid.json not found, cue sync not re-checked");
  }
  const CLEAN = new RegExp("[\\s，。！？；：、,.!?;:“”\"'（）()【】\\[\\]《》<>|/\\\\-]+", "g");
  const clean = (s) => String(s || "").replace(CLEAN, "");
  const findSub = (arr, sub) => {
    for (let i = 0; i + sub.length <= arr.length; i++) {
      let ok = true;
      for (let j = 0; j < sub.length; j++) if (arr[i + j] !== sub[j]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  };
  const cueCharFrame = (token, c) => {
    const st = Number(c.start_sec), ed = Number(c.end_sec);
    const tk = [...clean(token)];
    if (!tk.length) return null;
    const chars = [], times = [];
    for (const s of subs) {
      const s0 = Number(s.start || 0), s1 = Number(s.end || 0);
      if (s1 <= st || s0 >= ed) continue;
      const t = [...clean(s.text)];
      const n = Math.max(1, t.length);
      t.forEach((ch, k) => { chars.push(ch); times.push(s0 + ((s1 - s0) * k) / n); });
    }
    let at = findSub(chars, tk);
    if (at < 0) {
      const dg = [...clean((String(token).match(/\d+(?:\.\d+)?/g) || []).join(""))];
      at = dg.length >= 2 ? findSub(chars, dg) : -1;
    }
    if (at < 0) return null;
    return Math.max(0, Math.round((Math.max(times[at], st) - st) * FPS));
  };
  const containRect = (bw, bh, iw, ih) => { const s = Math.min(bw / iw, bh / ih); const w = iw * s, h = ih * s; return { x: (bw - w) / 2, y: (bh - h) / 2, w, h }; };
  const markRect = (cr, b) => ({ x: cr.x + b[0] * cr.w, y: cr.y + b[1] * cr.h, w: b[2] * cr.w, h: b[3] * cr.h });
  const magnifySize = (b, iw, ih) => {
    const sw = Math.max(1, b[2] * iw), sh = Math.max(1, b[3] * ih);
    let w = Math.min(MAG.width, sw * MAG.maxUpscale), h = (w * sh) / sw;
    if (h > MAG.maxH) { h = MAG.maxH; w = (h * sw) / sh; }
    return { w, h };
  };
  const overlap = (a, b) => { const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x); const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y); return w > 0 && h > 0 ? w * h : 0; };
  const inflate = (r, d) => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
  const clampInto = (r, s) => ({ ...r, x: Math.max(s.x, Math.min(s.x + s.w - r.w, r.x)), y: Math.max(s.y, Math.min(s.y + s.h - r.h, r.y)) });
  const placeMagnifier = (region, size, safe, avoid) => {
    const G = 28, cx = region.x + region.w / 2, cy = region.y + region.h / 2;
    const cands = [
      { x: region.x + region.w + G, y: cy - size.h / 2, w: size.w, h: size.h },
      { x: region.x - G - size.w, y: cy - size.h / 2, w: size.w, h: size.h },
      { x: cx - size.w / 2, y: region.y + region.h + G, w: size.w, h: size.h },
      { x: cx - size.w / 2, y: region.y - G - size.h, w: size.w, h: size.h },
    ].map((r) => clampInto(r, safe));
    const blockers = [inflate(region, 12), ...avoid];
    let best = cands[0], bestScore = Infinity;
    for (const r of cands) { const sc = blockers.reduce((a, b) => a + overlap(r, b), 0); if (sc < bestScore - 0.5) { best = r; bestScore = sc; } }
    return best;
  };
  const isBox = (b) => Array.isArray(b) && b.length === 4 && b.every((v) => Number.isFinite(Number(v)))
    && b[0] >= 0 && b[1] >= 0 && b[2] > 0.004 && b[3] > 0.004 && b[0] + b[2] <= 1.0001 && b[1] + b[3] <= 1.0001;
  let nMarks = 0, nMag = 0, offsync = 0, keepHit = 0;
  for (const c of hmClips) {
    const label = c.clip_id || "clip_?";
    const p = c.props || {};
    const tier = p.tier || c.tier;
    if (tier !== "S" || !p.heroUrl || (p.rollcall || []).length || (p.formula?.lines || []).length) {
      warnings.push(`${label}: heroMarks only render on S-tier single-hero ReadingBay (this clip will ignore them)`);
      continue;
    }
    const sz = p.heroSize;
    if (!Array.isArray(sz) || sz.length !== 2 || !(Number(sz[0]) > 0 && Number(sz[1]) > 0)) {
      errors.push(`${label}: heroMarks without valid props.heroSize [w,h] (PIL 预读缺失，前端禁止 onLoad 测量)`);
      continue;
    }
    const [iw, ih] = sz.map(Number);
    const variant = p.readingBayVariant === "split-panel" ? "split-panel" : "glass-card";
    const g = CARD[variant];
    const cr = containRect(g.w, g.h, iw, ih);
    const safe = { x: g.safe.x - g.left, y: g.safe.y - g.top, w: g.safe.w, h: g.safe.h };
    const chips = (p.beats || []).filter((b) => b && b.text);
    const avoid = variant === "glass-card" && chips.length ? [{ x: g.w / 2 - 430, y: g.h - 40, w: 860, h: 92 }] : [];
    const keeps = (p.heroKeep || []).filter(isBox).map((b) => markRect(cr, b));
    const bay = Number(p.bayStartFrame);
    const tf = Number(c.total_frames || p.durationInFrames || 0);
    let lastF = -1e9;
    const summary = [];
    p.heroMarks.forEach((m, k) => {
      nMarks++;
      const tag = `${label} mark#${k + 1}「${m.cue || ""}」`;
      if (!STYLES.has(m.style)) errors.push(`${tag}: invalid style "${m.style}"`);
      if (m.kind && !KINDS.has(m.kind)) errors.push(`${tag}: kind "${m.kind}" not supported this round (point/stack only)`);
      if (!isBox(m.box)) { errors.push(`${tag}: box ${JSON.stringify(m.box)} must be normalized [nx,ny,nw,nh] inside the image (0~1)`); return; }
      const f = Number(m.f);
      if (!Number.isFinite(f) || f < bay + 16 || f > tf - 12) errors.push(`${tag}: f=${m.f} outside reading window [${bay + 16}, ${tf - 12}]`);
      if (f < lastF + GAP) errors.push(`${tag}: f=${f} less than ${GAP}f after previous mark (${lastF})`);
      lastF = f;
      let syncTxt = "cue?";
      if (m.cue && subs.length) {
        const cf = cueCharFrame(m.cue, c);
        if (cf === null) warnings.push(`${tag}: cue not found in this clip's subtitles (fallback timing)`);
        else {
          const d = f + LEAD - cf;
          syncTxt = `spoken ${cf}f Δ${d >= 0 ? "+" : ""}${d}f`;
          if (Math.abs(d) <= TOL) { /* in sync */ }
          else if (cf - LEAD < bay + 16) { syncTxt += "(delayed)"; warnings.push(`${tag}: spoken at ${cf}f, before reading card lands (${bay + 16}f) — delayed to ${f}f`); }
          else { offsync++; errors.push(`${tag}: mark at ${f}f (+${LEAD} lead) vs spoken at ${cf}f — off by ${d}f (> ±${TOL}f)`); }
        }
      }
      const region = markRect(cr, m.box);
      if (m.style === "magnify") {
        nMag++;
        const size = magnifySize(m.box, iw, ih);
        const t = placeMagnifier(region, size, safe, [...keeps, ...avoid]);
        const hitKeep = keeps.reduce((a, r) => a + overlap(t, r), 0);
        if (hitKeep > 0) { keepHit++; errors.push(`${tag}: magnifier ${JSON.stringify(t)} covers a protected area (代码角 / Logo) by ${hitKeep.toFixed(0)}px²`); }
        if (overlap(t, inflate(region, 12)) > 0) warnings.push(`${tag}: magnifier overlaps its own source region (no free candidate slot)`);
        const gain = size.w / Math.max(1, region.w);
        if (gain < MIN_GAIN) warnings.push(`${tag}: magnify gain ${gain.toFixed(2)}× < ${MIN_GAIN}× (source region too large for a useful close-up)`);
        summary.push(`#${k + 1} magnify@${f}f ${syncTxt} → (${Math.round(t.x + g.left)},${Math.round(t.y + g.top)}) ${Math.round(t.w)}×${Math.round(t.h)} gain ${gain.toFixed(2)}× src↑${(size.w / (m.box[2] * iw)).toFixed(2)}×`);
      } else {
        summary.push(`#${k + 1} ${m.style}/${m.kind || "point"}@${f}f ${syncTxt}`);
      }
    });
    console.log(`[validate_plan] V10 ${label} ${variant} ${iw}×${ih} keep ${keeps.length}: ${summary.join(" | ")}`);
  }
  console.log(`[validate_plan] V10 hero marks: clips ${hmClips.length} · marks ${nMarks} · magnify ${nMag} · off-sync ${offsync} · keep-covered ${keepHit}`);
}

if (peakCount > 4) {
  errors.push(`too many peak impact shots (${peakCount} > 4 max allowed)`);
}

const totalDur = Number(plan.total_duration || expectedCursor);
if (Math.abs(expectedCursor - totalDur) > 0.08) {
  errors.push(`sum of clips (${expectedCursor.toFixed(3)}s) does not match plan.total_duration (${totalDur.toFixed(3)}s)`);
}

if (warnings.length) {
  for (const w of warnings) console.warn(`[validate_plan] WARN: ${w}`);
}

if (errors.length) {
  for (const e of errors) console.error(`[validate_plan] ERROR: ${e}`);
  process.exit(1);
}

console.log(
  `[validate_plan] PASS (${strict ? "strict" : "normal"}): ${clips.length} clips · ${expectedCursor.toFixed(2)}s closed timeline · ${peakCount} peak shot(s) · 0 errors`
);
