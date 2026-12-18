"use strict";

// Single-engine ranking: Glicko-2-compatible state (mu, sigma) with
// Plackett-Luce updates for multi-song picks. 4-song rounds narrow the
// field, then 2-song battles settle the top. See SPEC.md (2026-12-19).

const STORAGE_KEY = "imas-ranking-maker-v2";
const LEGACY_KEY = "imas-ranking-maker-v1";
const INITIAL_MU = 1500;
const INITIAL_SIGMA = 350;
const MIN_SIGMA = 65;
const SEED_MU = 1750;
const SEED_SIGMA = 200;
const Q = Math.log(10) / 400;
const UPDATE_SCALE = 0.55; // keep an early win from jumping too far
const BRAND_COLORS = {
  as: "#e9548c", cg: "#2a9df4", ml: "#f7c948", sidem: "#37b24d",
  sc: "#9775fa", gakuen: "#ff922b", "876": "#20c997", joint: "#868e96",
};

let songs = [];
let songById = new Map();
let state = loadState();
let currentSet = null;      // songs currently shown (4 or 2)
let currentPhase = "four";  // "four" | "pair"
let pickTwo = false;        // 2曲選ぶ toggle
let firstPick = null;       // song id chosen as 1st in pick-two mode
let lastSetKey = "";
let sharedIds = null;
let lastActionAt = 0; // double-tap guard

function freshState() {
  return { version: 2, ratings: {}, unknown: [], matches: 0, goal: 30,
    phaseMode: "auto", seeded: [], undo: null };
}

function migrateLegacy(parsed) {
  const next = freshState();
  next.unknown = Array.isArray(parsed.unknown) ? parsed.unknown : [];
  next.matches = parsed.matches || 0;
  for (const [id, rec] of Object.entries(parsed.ratings || {})) {
    const m = rec.m || 0;
    next.ratings[id] = {
      mu: typeof rec.r === "number" ? rec.r : INITIAL_MU,
      sigma: Math.max(MIN_SIGMA, INITIAL_SIGMA / Math.sqrt(1 + 0.5 * m)),
      m, w: rec.w || 0, l: rec.l || 0, d: rec.d || 0,
    };
  }
  return next;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 2 && parsed.ratings) return parsed;
    }
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy);
      if (parsed && parsed.ratings) {
        const migrated = migrateLegacy(parsed);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
        return migrated;
      }
    }
  } catch (e) { /* fall through */ }
  return freshState();
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function record(id) {
  if (!state.ratings[id]) {
    state.ratings[id] = { mu: INITIAL_MU, sigma: INITIAL_SIGMA, m: 0, w: 0, l: 0, d: 0 };
  }
  return state.ratings[id];
}
function peek(id) {
  return state.ratings[id] || { mu: INITIAL_MU, sigma: INITIAL_SIGMA, m: 0, w: 0, l: 0, d: 0 };
}
const muOf = (id) => peek(id).mu;
const sigmaOf = (id) => peek(id).sigma;
const matchesOf = (id) => peek(id).m;
const ucbOf = (id) => muOf(id) + 2 * sigmaOf(id);
const lcbOf = (id) => muOf(id) - 2 * sigmaOf(id);

function singerText(song) {
  if (song.members && song.members.length && song.members.length <= 5) {
    return song.members.join("、");
  }
  if (song.unit) return song.unit;
  if (song.members && song.members.length) {
    return song.members.slice(0, 5).join("、") + " ほか";
  }
  return "";
}

function pool() {
  const brand = document.getElementById("brand-filter").value;
  const unknown = new Set(state.unknown);
  return songs.filter((s) => !unknown.has(s.id) && (!brand || s.category === brand));
}

function goalK() {
  return state.goal > 0 ? state.goal : 100; // じっくり全曲 uses a wide border
}

function sortedPool() {
  return [...pool()].sort((a, b) => muOf(b.id) - muOf(a.id));
}

function borderMu(sorted) {
  const k = Math.min(goalK(), Math.max(1, sorted.length - 1));
  return sorted.length ? muOf(sorted[k - 1].id) : INITIAL_MU;
}

function candidateCount(sorted) {
  const theta = borderMu(sorted);
  return sorted.filter((s) => ucbOf(s.id) >= theta).length;
}

function certainty(sorted) {
  const k = Math.min(goalK(), sorted.length);
  if (k < 1 || sorted.length <= k) return 100;
  const inside = sorted.slice(0, k);
  const outside = sorted.slice(k);
  let resolved = 0;
  for (const s of inside) {
    if (outside.every((o) => lcbOf(s.id) > ucbOf(o.id))) resolved += 1;
  }
  // Softer measure: share of border pairs already separated.
  const borderIn = inside[inside.length - 1];
  const separated = outside.filter((o) => lcbOf(borderIn.id) > ucbOf(o.id)).length;
  const pairShare = outside.length ? separated / outside.length : 1;
  return Math.round(100 * (0.5 * (resolved / k) + 0.5 * pairShare));
}

function decidePhase(sorted) {
  if (state.phaseMode === "four" || state.phaseMode === "pair") return state.phaseMode;
  if (sorted.length <= 4) return "pair";
  const playedShare = sorted.filter((s) => matchesOf(s.id) > 0).length / sorted.length;
  if (candidateCount(sorted) <= 2 * goalK() && state.matches >= 20) return "pair";
  if (playedShare >= 0.8 && candidateCount(sorted) <= 3 * goalK()) return "pair";
  return "four";
}

function pickRandom(list) {
  return list.length ? list[Math.floor(Math.random() * list.length)] : null;
}

function nextSet() {
  const sorted = sortedPool();
  if (sorted.length < 2) return null;
  currentPhase = decidePhase(sorted);
  const size = currentPhase === "pair" ? 2 : Math.min(4, sorted.length);
  const k = goalK();
  const theta = borderMu(sorted);
  const chosen = [];
  const used = new Set();
  const take = (song) => {
    if (song && !used.has(song.id) && chosen.length < size) {
      used.add(song.id); chosen.push(song);
    }
  };

  if (currentPhase === "pair") {
    const roll = Math.random();
    const boundary = sorted.slice(Math.max(0, k - 15), k + 25);
    const discovery = sorted.filter((s) => matchesOf(s.id) === 0 || sigmaOf(s.id) > 250);
    const top = sorted.slice(0, Math.min(20, sorted.length));
    if (roll < 0.7) {
      take(pickRandom(boundary)); take(pickRandom(boundary));
    } else if (roll < 0.9) {
      take(pickRandom(discovery.length ? discovery : boundary));
      take(pickRandom(boundary));
    } else {
      take(pickRandom(top)); take(pickRandom(top));
    }
  } else {
    // Role slots: 2 boundary, 1 discovery, 1 anchor.
    const boundary = sorted
      .filter((s) => Math.abs(muOf(s.id) - theta) < 250 || ucbOf(s.id) >= theta)
      .slice(0, Math.max(40, 3 * k));
    const discovery = sorted.filter((s) => matchesOf(s.id) === 0);
    const anchorPool = sorted.slice(0, Math.max(30, Math.floor(sorted.length / 3)));
    take(pickRandom(boundary));
    take(pickRandom(boundary));
    take(pickRandom(discovery.length ? discovery : boundary));
    take(pickRandom(anchorPool));
  }
  // Fill any gaps from near the border, then anywhere.
  const near = [...sorted].sort((a, b) =>
    Math.abs(muOf(a.id) - theta) - Math.abs(muOf(b.id) - theta));
  for (const s of near) { if (chosen.length >= size) break; take(s); }
  for (const s of sorted) { if (chosen.length >= size) break; take(s); }

  const key = chosen.map((s) => s.id).sort().join("|");
  if (key === lastSetKey && sorted.length > size) return nextSet();
  lastSetKey = key;
  // Shuffle display order so position carries no signal.
  for (let i = chosen.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
  }
  return chosen;
}

function snapshot(ids) {
  const snap = { ratings: {}, unknown: [...state.unknown], matches: state.matches,
    seeded: [...state.seeded],
    set: currentSet ? currentSet.map((s) => s.id) : null, phase: currentPhase };
  for (const id of ids) {
    snap.ratings[id] = state.ratings[id] ? { ...state.ratings[id] } : null;
  }
  return snap;
}

function gFactor(sigmaOthers) {
  return 1 / Math.sqrt(1 + (3 * Q * Q * sigmaOthers * sigmaOthers) / (Math.PI * Math.PI));
}

// Plackett-Luce update: winnerId chosen from ids. With 2 songs this is the
// ordinary Glicko update; with more, losers are penalised gently (their
// expected share was only 1/k).
function applyPick(ids, winnerId) {
  const weights = ids.map((id) => Math.pow(10, muOf(id) / 400));
  const total = weights.reduce((a, b) => a + b, 0);
  ids.forEach((id, i) => {
    const rec = record(id);
    const p = weights[i] / total;
    const others = ids.filter((x) => x !== id);
    const sigmaOthers = others.length
      ? Math.sqrt(others.reduce((a, x) => a + sigmaOf(x) ** 2, 0) / others.length)
      : INITIAL_SIGMA;
    const g = gFactor(sigmaOthers);
    const denom = 1 / (rec.sigma ** 2) + Q * Q * g * g * p * (1 - p);
    const y = id === winnerId ? 1 : 0;
    rec.mu += UPDATE_SCALE * (Q * g * (y - p)) / denom;
    rec.sigma = Math.max(MIN_SIGMA, Math.sqrt(1 / denom));
    rec.m += 1;
    if (y) rec.w += 1; else rec.l += 1;
  });
}

// Virtual-opponent update (border penalty / median bonus).
function applyVirtual(id, opponentMu, score, weight) {
  const rec = record(id);
  const p = 1 / (1 + Math.pow(10, (opponentMu - rec.mu) / 400));
  const g = gFactor(120);
  const denom = 1 / (rec.sigma ** 2) + weight * Q * Q * g * g * p * (1 - p);
  rec.mu += UPDATE_SCALE * weight * (Q * g * (score - p)) / denom;
  rec.sigma = Math.max(MIN_SIGMA, Math.sqrt(1 / denom));
  rec.m += 1;
}

function finishRound() {
  lastActionAt = Date.now();
  state.matches += 1;
  firstPick = null;
  saveState();
  renderBattle();
}

function chooseSong(song) {
  if (Date.now() - lastActionAt < 400) return; // ignore double-tap spillover
  if (firstPick === song.id) return; // same card again: still waiting for 2nd
  const ids = currentSet.map((s) => s.id);
  if (currentPhase === "four" && pickTwo && !firstPick) {
    firstPick = song.id;
    renderBattle(currentSet);
    return;
  }
  state.undo = snapshot(ids);
  if (currentPhase === "four" && pickTwo && firstPick && firstPick !== song.id) {
    applyPick(ids, firstPick);
    applyPick(ids.filter((id) => id !== firstPick), song.id);
  } else {
    applyPick(ids, song.id);
  }
  finishRound();
}

function dropAll() {
  if (Date.now() - lastActionAt < 400) return;
  const ids = currentSet.map((s) => s.id);
  state.undo = snapshot(ids);
  const theta = borderMu(sortedPool());
  for (const id of ids) {
    applyVirtual(id, theta, 0, 1.5);
    const rec = record(id);
    rec.sigma = Math.max(MIN_SIGMA, rec.sigma * 0.7);
    rec.l += 1;
  }
  finishRound();
}

function bothLike() {
  if (Date.now() - lastActionAt < 400) return;
  // Pair phase only: draw update plus a bonus win vs the median.
  const ids = currentSet.map((s) => s.id);
  state.undo = snapshot(ids);
  const sorted = sortedPool();
  const medianMu = sorted.length ? muOf(sorted[Math.floor(sorted.length / 2)].id) : INITIAL_MU;
  for (const id of ids) {
    const other = ids.find((x) => x !== id);
    const rec = record(id);
    const p = 1 / (1 + Math.pow(10, (muOf(other) - rec.mu) / 400));
    const g = gFactor(sigmaOf(other));
    const denom = 1 / (rec.sigma ** 2) + Q * Q * g * g * p * (1 - p);
    rec.mu += UPDATE_SCALE * (Q * g * (0.5 - p)) / denom;
    rec.sigma = Math.max(MIN_SIGMA, Math.sqrt(1 / denom));
    rec.d += 1;
    applyVirtual(id, medianMu, 1, 1);
  }
  finishRound();
}

function markUnknown(id) {
  state.undo = snapshot([id]);
  if (!state.unknown.includes(id)) state.unknown.push(id);
  if (firstPick === id) firstPick = null;
  saveState();
  // Replace just that slot so the round continues.
  const rest = currentSet.filter((s) => s.id !== id);
  const candidates = pool().filter((s) => !rest.some((r) => r.id === s.id));
  const replacement = pickRandom(candidates.slice(0, 200));
  renderBattle(replacement ? [...rest, replacement] : rest.length >= 2 ? rest : null);
}

function undoLast() {
  if (!state.undo) return;
  for (const [id, rec] of Object.entries(state.undo.ratings)) {
    if (rec === null) delete state.ratings[id];
    else state.ratings[id] = rec;
  }
  state.unknown = state.undo.unknown;
  state.matches = state.undo.matches;
  state.seeded = state.undo.seeded || state.seeded;
  const setIds = state.undo.set;
  currentPhase = state.undo.phase || currentPhase;
  state.undo = null;
  firstPick = null;
  saveState();
  const set = setIds ? setIds.map((id) => songById.get(id)).filter(Boolean) : null;
  renderBattle(set && set.length >= 2 ? set : null);
}

function renderCard(el, song) {
  el.style.setProperty("--brand", BRAND_COLORS[song.category] || "#e9548c");
  el.classList.toggle("picked-first", firstPick === song.id);
  el.innerHTML = "";
  const main = document.createElement("button");
  main.type = "button";
  main.className = "card-main";
  const brand = document.createElement("span");
  brand.className = "brand";
  brand.textContent = song.brand;
  const title = document.createElement("span");
  title.className = "card-title";
  title.textContent = (firstPick === song.id ? "1位： " : "") + song.title;
  const singer = document.createElement("span");
  singer.className = "singer";
  singer.textContent = singerText(song);
  main.append(brand, title, singer);
  main.addEventListener("click", () => chooseSong(song));

  const side = document.createElement("div");
  side.className = "card-side";
  const playerSlot = document.createElement("div");
  playerSlot.className = "player-slot";
  if (song.video_id) {
    const play = document.createElement("button");
    play.type = "button";
    play.className = "icon-btn";
    play.textContent = "▶";
    play.title = "試聴する";
    play.addEventListener("click", () => {
      const iframe = document.createElement("iframe");
      iframe.className = "player";
      iframe.src = "https://www.youtube-nocookie.com/embed/" + song.video_id + "?autoplay=1&rel=0";
      iframe.allow = "autoplay; encrypted-media; picture-in-picture";
      iframe.allowFullscreen = true;
      playerSlot.replaceChildren(iframe);
      play.remove();
    });
    side.appendChild(play);
  } else {
    const search = document.createElement("a");
    search.className = "icon-btn";
    search.href = "https://www.youtube.com/results?search_query=" +
      encodeURIComponent(song.title + " アイドルマスター");
    search.target = "_blank";
    search.rel = "noopener";
    search.textContent = "▶";
    search.title = "試聴を探す";
    side.appendChild(search);
  }
  const unknownBtn = document.createElement("button");
  unknownBtn.type = "button";
  unknownBtn.className = "icon-btn";
  unknownBtn.textContent = "✕";
  unknownBtn.title = "知らない（候補から外す）";
  unknownBtn.addEventListener("click", () => markUnknown(song.id));
  side.appendChild(unknownBtn);

  el.append(main, side, playerSlot);
}

function renderStats() {
  const sorted = sortedPool();
  const played = sorted.filter((s) => matchesOf(s.id) > 0).length;
  const goalLabel = state.goal > 0 ? `Top${state.goal}` : "じっくり全曲";
  const phaseLabel = currentPhase === "pair" ? "上位決戦（2曲）" : "4曲から選ぶ";
  document.getElementById("stats").textContent =
    `${state.matches}ラウンド ／ 対象 ${sorted.length}曲（うち${played}曲が登場済み）／ ` +
    `知らない ${state.unknown.length}曲 ／ ${goalLabel}確定度 ${certainty(sorted)}% ／ ${phaseLabel}`;
  document.getElementById("undo").disabled = !state.undo;
}

function renderBattle(restoredSet = null) {
  currentSet = restoredSet || nextSet();
  const wrap = document.getElementById("cards");
  wrap.innerHTML = "";
  if (!currentSet || currentSet.length < 2) {
    wrap.innerHTML = "<p class='hint'>選べる曲が足りません。ブランドの絞り込みを変えるか、知らない曲リストから復活させてください。</p>";
  } else {
    currentPhase = currentSet.length === 2 ? "pair" : "four";
    for (const song of currentSet) {
      const el = document.createElement("article");
      el.className = "card";
      renderCard(el, song);
      wrap.appendChild(el);
    }
  }
  document.getElementById("pick-two").hidden = currentPhase !== "four";
  document.getElementById("pick-two").classList.toggle("active", pickTwo);
  document.getElementById("both-like").hidden = currentPhase !== "pair";
  document.getElementById("drop-all").textContent =
    currentPhase === "pair" ? "両方落とす" : "全部微妙（4曲落とす）";
  document.getElementById("battle-hint").textContent = firstPick
    ? "1位を選びました。次に2位の曲をタップしてください。"
    : currentPhase === "pair"
      ? "好きな方をタップしてください。どっちも好き／両方落とすも選べます。"
      : "一番好きな曲をタップしてください。神曲が被ったら「2曲選ぶ」も使えます。";
  renderStats();
}

function rankedSongs() {
  if (sharedIds) return sharedIds.map((id) => songById.get(id)).filter(Boolean);
  return sortedPool().filter((s) => matchesOf(s.id) > 0 || state.seeded.includes(s.id));
}

function tierOf(song, sorted) {
  const theta = borderMu(sorted);
  if (ucbOf(song.id) >= theta) return "候補";
  if (muOf(song.id) >= theta - 150) return "A";
  if (muOf(song.id) >= theta - 350) return "B";
  return "C";
}

function renderRanking() {
  const count = Number(document.getElementById("rank-count").value);
  const list = document.getElementById("ranking-list");
  const sorted = sortedPool();
  const ranked = rankedSongs();
  list.innerHTML = "";
  document.getElementById("ranking-empty").hidden = ranked.length > 0;
  document.getElementById("certainty").textContent = sharedIds ? "" :
    `${state.goal > 0 ? "Top" + state.goal : "じっくり全曲"}確定度 ${certainty(sorted)}%` +
    `（${state.matches}ラウンド時点。いつでも止めて共有できます）`;
  ranked.slice(0, count).forEach((song, i) => {
    const li = document.createElement("li");
    li.style.setProperty("--brand", BRAND_COLORS[song.category] || "#e9548c");
    const pos = document.createElement("span");
    pos.className = "pos";
    pos.textContent = String(i + 1);
    const body = document.createElement("span");
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = song.title;
    const singer = document.createElement("div");
    singer.className = "singer";
    singer.style.color = "var(--muted)";
    singer.style.fontSize = "12px";
    singer.textContent = song.brand + (singerText(song) ? " ／ " + singerText(song) : "");
    body.append(title, singer);
    const meta = document.createElement("span");
    meta.className = "meta";
    if (!sharedIds) {
      const rec = peek(song.id);
      meta.textContent = `${Math.round(rec.mu)} ±${Math.round(rec.sigma)} ／ ${rec.m}回登場`;
      if (i >= goalK()) {
        const tier = document.createElement("div");
        tier.textContent = "ティア " + tierOf(song, sorted);
        meta.appendChild(tier);
        const back = document.createElement("button");
        back.type = "button";
        back.className = "mini-btn";
        back.textContent = "再戦候補に戻す";
        back.addEventListener("click", () => {
          record(song.id).sigma = INITIAL_SIGMA;
          saveState();
          renderRanking();
        });
        meta.appendChild(back);
      }
    }
    li.append(pos, body, meta);
    list.appendChild(li);
  });
}

function renderData() {
  document.getElementById("unknown-summary").textContent =
    state.unknown.length ? `${state.unknown.length}曲を候補から外しています。` : "候補から外している曲はありません。";
  const list = document.getElementById("unknown-list");
  list.innerHTML = "";
  for (const id of state.unknown) {
    const song = songById.get(id);
    if (!song) continue;
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${song.title}（${song.brand}）`;
    const restore = document.createElement("button");
    restore.type = "button";
    restore.textContent = "復活させる";
    restore.addEventListener("click", () => {
      state.unknown = state.unknown.filter((x) => x !== id);
      saveState();
      renderData();
      renderBattle();
    });
    li.append(label, restore);
    list.appendChild(li);
  }
  renderSeedList();
}

function renderSeedList() {
  const list = document.getElementById("seed-list");
  if (!list) return;
  list.innerHTML = "";
  for (const id of state.seeded) {
    const song = songById.get(id);
    if (!song) continue;
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${song.title}（${song.brand}）`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "外す";
    remove.addEventListener("click", () => {
      state.seeded = state.seeded.filter((x) => x !== id);
      saveState();
      renderSeedList();
    });
    li.append(label, remove);
    list.appendChild(li);
  }
}

function seedSong(song) {
  if (!state.seeded.includes(song.id)) state.seeded.push(song.id);
  const rec = record(song.id);
  if (rec.m === 0) { rec.mu = Math.max(rec.mu, SEED_MU); rec.sigma = SEED_SIGMA; }
  state.unknown = state.unknown.filter((x) => x !== song.id);
  saveState();
  renderSeedList();
  renderStats();
}

function showView(name) {
  for (const view of ["battle", "ranking", "data"]) {
    document.getElementById("view-" + view).hidden = view !== name;
    document.getElementById("tab-" + view).classList.toggle("active", view === name);
  }
  if (name === "ranking") renderRanking();
  if (name === "data") renderData();
}

function shareUrl() {
  const top = rankedSongs().slice(0, 50).map((s) => s.id);
  return location.origin + location.pathname + "?r=" + top.join(",");
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    alert(message);
  } catch (e) {
    prompt("コピーしてください", text);
  }
}

function shareImage() {
  const ranked = rankedSongs().slice(0, 10);
  if (!ranked.length) { alert("まだランキングがありません。"); return; }
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#1c1e26";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 44px sans-serif";
  ctx.fillText("私のアイマス楽曲ランキング", 60, 90);
  ctx.font = "28px sans-serif";
  ctx.fillStyle = "#9aa0b2";
  ctx.fillText("アイマス楽曲ランキングメーカー by cocoaP", 60, 140);
  ranked.forEach((song, i) => {
    const y = 230 + i * 108;
    ctx.fillStyle = BRAND_COLORS[song.category] || "#e9548c";
    ctx.fillRect(60, y - 44, 10, 72);
    ctx.fillStyle = "#f272a7";
    ctx.font = "bold 40px sans-serif";
    ctx.fillText(String(i + 1), 95, y);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 36px sans-serif";
    let title = song.title;
    while (ctx.measureText(title).width > 820 && title.length > 1) title = title.slice(0, -1);
    if (title !== song.title) title += "…";
    ctx.fillText(title, 175, y);
    ctx.fillStyle = "#9aa0b2";
    ctx.font = "26px sans-serif";
    ctx.fillText(song.brand + (singerText(song) ? " ／ " + singerText(song) : ""), 175, y + 42);
  });
  canvas.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "imas-ranking-top10.png";
    a.click();
    URL.revokeObjectURL(a.href);
  }, "image/png");
}

function initEvents() {
  document.getElementById("tab-battle").addEventListener("click", () => showView("battle"));
  document.getElementById("tab-ranking").addEventListener("click", () => showView("ranking"));
  document.getElementById("tab-data").addEventListener("click", () => showView("data"));
  document.getElementById("brand-filter").addEventListener("change", () => {
    renderBattle();
    renderRanking();
  });
  const goalSelect = document.getElementById("goal-select");
  goalSelect.value = String(state.goal);
  goalSelect.addEventListener("change", () => {
    state.goal = Number(goalSelect.value);
    saveState();
    renderBattle();
    renderRanking();
  });
  const phaseSelect = document.getElementById("phase-select");
  phaseSelect.value = state.phaseMode;
  phaseSelect.addEventListener("change", () => {
    state.phaseMode = phaseSelect.value;
    saveState();
    renderBattle();
  });
  document.getElementById("rank-count").addEventListener("change", renderRanking);
  document.getElementById("pick-two").addEventListener("click", () => {
    pickTwo = !pickTwo;
    firstPick = null;
    renderBattle(currentSet);
  });
  document.getElementById("both-like").addEventListener("click", bothLike);
  document.getElementById("drop-all").addEventListener("click", dropAll);
  document.getElementById("undo").addEventListener("click", undoLast);
  document.getElementById("share-url").addEventListener("click", () => {
    if (!rankedSongs().length) { alert("まだランキングがありません。"); return; }
    copyText(shareUrl(), "共有URLをコピーしました。");
  });
  document.getElementById("share-image").addEventListener("click", shareImage);
  document.getElementById("copy-list").addEventListener("click", () => {
    const count = Number(document.getElementById("rank-count").value);
    const text = rankedSongs().slice(0, count)
      .map((s, i) => `${i + 1}. ${s.title}（${s.brand}）`).join("\n");
    if (!text) { alert("まだランキングがありません。"); return; }
    copyText(text, "曲名一覧をコピーしました。");
  });
  document.getElementById("export-json").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "imas-ranking-data.json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  document.getElementById("import-json").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed.ratings) throw new Error("形式が違います");
      if (!confirm("現在の途中経過を、読み込んだデータで上書きしますか？")) return;
      state = parsed.version === 2 ? { ...freshState(), ...parsed, undo: null }
        : migrateLegacy(parsed);
      saveState();
      document.getElementById("goal-select").value = String(state.goal);
      renderBattle();
      renderData();
      alert("読み込みました。");
    } catch (e) {
      alert("読み込みに失敗しました: " + e.message);
    }
    event.target.value = "";
  });
  document.getElementById("reset").addEventListener("click", () => {
    if (!confirm("ランキングと途中経過をすべて消して、最初からやり直しますか？")) return;
    state = freshState();
    saveState();
    renderBattle();
    renderData();
  });
  document.getElementById("shared-close").addEventListener("click", () => {
    sharedIds = null;
    document.getElementById("shared-banner").hidden = true;
    history.replaceState(null, "", location.pathname);
    showView("battle");
  });
  const seedSearch = document.getElementById("seed-search");
  seedSearch.addEventListener("input", () => {
    const q = seedSearch.value.trim();
    const results = document.getElementById("seed-results");
    results.innerHTML = "";
    if (q.length < 2) return;
    songs.filter((s) => s.title.includes(q)).slice(0, 10).forEach((song) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${song.title}（${song.brand}）`;
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "推し曲にする";
      add.addEventListener("click", () => seedSong(song));
      li.append(label, add);
      results.appendChild(li);
    });
  });
}

async function main() {
  const res = await fetch("data/songs.json");
  const data = await res.json();
  songs = data.songs;
  songById = new Map(songs.map((s) => [s.id, s]));

  const filter = document.getElementById("brand-filter");
  for (const [category, brand] of Object.entries(data.brands)) {
    const count = songs.filter((s) => s.category === category).length;
    if (!count) continue;
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${brand}（${count}曲）`;
    filter.appendChild(option);
  }
  document.getElementById("data-meta").textContent =
    `収録 ${songs.length}曲 ／ データ更新 ${new Date(data.generated_at).toLocaleString("ja-JP")}`;

  const params = new URLSearchParams(location.search);
  if (params.get("r")) {
    sharedIds = params.get("r").split(",").filter((id) => songById.has(id));
    if (sharedIds.length) {
      document.getElementById("shared-banner").hidden = false;
      initEvents();
      renderBattle();
      showView("ranking");
      return;
    }
    sharedIds = null;
  }
  initEvents();
  renderBattle();
}

main().catch((e) => {
  document.getElementById("cards").innerHTML =
    "<p class='hint'>曲データの読み込みに失敗しました: " + e.message + "</p>";
});
