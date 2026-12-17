"use strict";

const STORAGE_KEY = "imas-ranking-maker-v1";
const INITIAL_RATING = 1500;
const K_FACTOR = 32;
const BRAND_COLORS = {
  as: "#e9548c",
  cg: "#2a9df4",
  ml: "#f7c948",
  sidem: "#37b24d",
  sc: "#9775fa",
  gakuen: "#ff922b",
  "876": "#20c997",
  joint: "#868e96",
};

let songs = [];
let songById = new Map();
let state = loadState();
let currentPair = null;
let lastPairKey = "";
let sharedIds = null;

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.ratings && Array.isArray(parsed.unknown)) return parsed;
    }
  } catch (e) { /* fall through to fresh state */ }
  return { ratings: {}, unknown: [], matches: 0, undo: null };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function record(id) {
  if (!state.ratings[id]) {
    state.ratings[id] = { r: INITIAL_RATING, m: 0, w: 0, l: 0, d: 0 };
  }
  return state.ratings[id];
}

function ratingOf(id) {
  const rec = state.ratings[id];
  return rec ? rec.r : INITIAL_RATING;
}

function matchesOf(id) {
  const rec = state.ratings[id];
  return rec ? rec.m : 0;
}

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

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function nextPair() {
  const candidates = pool();
  if (candidates.length < 2) return null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const minMatches = Math.min(...candidates.map((s) => matchesOf(s.id)));
    let a, b;
    if (minMatches < 3) {
      // Coverage phase: prioritise songs with few matches so every song
      // gets played (and unknown songs get filtered out) early.
      const lowA = candidates.filter((s) => matchesOf(s.id) <= minMatches + 1);
      a = pickRandom(lowA);
      const sorted = [...candidates].sort((x, y) => matchesOf(x.id) - matchesOf(y.id));
      const lowB = sorted.slice(0, Math.max(10, Math.floor(sorted.length / 4))).filter((s) => s.id !== a.id);
      b = pickRandom(lowB);
    } else {
      // Rating phase: pair songs with close ratings for sharper separation.
      a = pickRandom(candidates);
      const near = [...candidates]
        .filter((s) => s.id !== a.id)
        .sort((x, y) => Math.abs(ratingOf(x.id) - ratingOf(a.id)) - Math.abs(ratingOf(y.id) - ratingOf(a.id)))
        .slice(0, 30);
      b = pickRandom(near);
    }
    const key = [a.id, b.id].sort().join("|");
    if (key !== lastPairKey || attempt === 29) {
      lastPairKey = key;
      return Math.random() < 0.5 ? [a, b] : [b, a];
    }
  }
  return null;
}

function snapshot(ids) {
  const snap = { ratings: {}, unknown: [...state.unknown], matches: state.matches,
    pair: currentPair ? currentPair.map((s) => s.id) : null };
  for (const id of ids) {
    snap.ratings[id] = state.ratings[id] ? { ...state.ratings[id] } : null;
  }
  return snap;
}

function applyResult(winnerId, loserId, isDraw) {
  const ids = [winnerId, loserId];
  state.undo = snapshot(ids);
  const w = record(winnerId);
  const l = record(loserId);
  const expectedW = 1 / (1 + Math.pow(10, (l.r - w.r) / 400));
  const scoreW = isDraw ? 0.5 : 1;
  const delta = K_FACTOR * (scoreW - expectedW);
  w.r += delta;
  l.r -= delta;
  w.m += 1;
  l.m += 1;
  if (isDraw) { w.d += 1; l.d += 1; } else { w.w += 1; l.l += 1; }
  state.matches += 1;
  saveState();
}

function markUnknown(id) {
  state.undo = snapshot([id]);
  if (!state.unknown.includes(id)) state.unknown.push(id);
  saveState();
}

function undoLast() {
  if (!state.undo) return;
  for (const [id, rec] of Object.entries(state.undo.ratings)) {
    if (rec === null) delete state.ratings[id];
    else state.ratings[id] = rec;
  }
  state.unknown = state.undo.unknown;
  state.matches = state.undo.matches;
  const pairIds = state.undo.pair;
  state.undo = null;
  saveState();
  const pair = pairIds ? pairIds.map((id) => songById.get(id)).filter(Boolean) : null;
  renderBattle(pair && pair.length === 2 ? pair : null);
}

function renderCard(el, song, opponent) {
  el.style.setProperty("--brand", BRAND_COLORS[song.category] || "#e9548c");
  el.innerHTML = "";
  const brand = document.createElement("span");
  brand.className = "brand";
  brand.textContent = song.brand;
  const title = document.createElement("h2");
  title.textContent = song.title;
  const singer = document.createElement("p");
  singer.className = "singer";
  singer.textContent = singerText(song);
  const credits = document.createElement("p");
  credits.className = "credits";
  const creditParts = [];
  if (song.lyricist) creditParts.push("作詞 " + song.lyricist);
  if (song.composer) creditParts.push("作曲 " + song.composer);
  credits.textContent = creditParts.join(" ／ ");

  const playerSlot = document.createElement("div");
  const sub = document.createElement("div");
  sub.className = "sub-actions";

  if (song.video_id) {
    const play = document.createElement("button");
    play.type = "button";
    play.textContent = "▶ 試聴する";
    play.addEventListener("click", () => {
      const iframe = document.createElement("iframe");
      iframe.className = "player";
      iframe.src = "https://www.youtube-nocookie.com/embed/" + song.video_id + "?autoplay=1&rel=0";
      iframe.allow = "autoplay; encrypted-media; picture-in-picture";
      iframe.allowFullscreen = true;
      playerSlot.replaceChildren(iframe);
      play.remove();
    });
    sub.appendChild(play);
  } else {
    const search = document.createElement("a");
    search.href = "https://www.youtube.com/results?search_query=" +
      encodeURIComponent(song.title + " アイドルマスター");
    search.target = "_blank";
    search.rel = "noopener";
    search.textContent = "▶ 試聴を探す";
    sub.appendChild(search);
  }

  const unknownBtn = document.createElement("button");
  unknownBtn.type = "button";
  unknownBtn.textContent = "知らない";
  unknownBtn.addEventListener("click", () => {
    markUnknown(song.id);
    renderBattle();
  });
  sub.appendChild(unknownBtn);

  const dbLink = document.createElement("a");
  dbLink.href = song.url;
  dbLink.target = "_blank";
  dbLink.rel = "noopener";
  dbLink.textContent = "楽曲DB";
  sub.appendChild(dbLink);

  const spacer = document.createElement("div");
  spacer.className = "spacer";
  const choose = document.createElement("button");
  choose.type = "button";
  choose.className = "choose";
  choose.textContent = "この曲を選ぶ";
  choose.addEventListener("click", () => {
    applyResult(song.id, opponent.id, false);
    renderBattle();
  });

  el.append(brand, title, singer, credits, playerSlot, sub, spacer, choose);
}

function renderStats() {
  const candidates = pool();
  const played = candidates.filter((s) => matchesOf(s.id) > 0).length;
  document.getElementById("stats").textContent =
    `試合数 ${state.matches} ／ 対象 ${candidates.length}曲（うち${played}曲が対戦済み）／ 知らない ${state.unknown.length}曲`;
  document.getElementById("undo").disabled = !state.undo;
}

function renderBattle(restoredPair = null) {
  currentPair = restoredPair || nextPair();
  const cardA = document.getElementById("card-a");
  const cardB = document.getElementById("card-b");
  if (!currentPair) {
    cardA.innerHTML = "<h2>対戦できる曲が足りません</h2><p class='singer'>ブランドの絞り込みを変えるか、知らない曲リストから復活させてください。</p>";
    cardB.innerHTML = "";
  } else {
    renderCard(cardA, currentPair[0], currentPair[1]);
    renderCard(cardB, currentPair[1], currentPair[0]);
  }
  renderStats();
}

function rankedSongs() {
  if (sharedIds) {
    return sharedIds.map((id) => songById.get(id)).filter(Boolean);
  }
  const brand = document.getElementById("brand-filter").value;
  const unknown = new Set(state.unknown);
  return songs
    .filter((s) => !unknown.has(s.id) && matchesOf(s.id) > 0 && (!brand || s.category === brand))
    .sort((a, b) => ratingOf(b.id) - ratingOf(a.id));
}

function renderRanking() {
  const count = Number(document.getElementById("rank-count").value);
  const list = document.getElementById("ranking-list");
  const ranked = rankedSongs().slice(0, count);
  list.innerHTML = "";
  document.getElementById("ranking-empty").hidden = ranked.length > 0;
  ranked.forEach((song, i) => {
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
      const rec = record(song.id);
      meta.textContent = `レート ${Math.round(rec.r)} ／ ${rec.m}試合 ${rec.w}勝${rec.l}敗${rec.d}分`;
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
  const url = location.origin + location.pathname + "?r=" + top.join(",");
  return url;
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
  document.getElementById("rank-count").addEventListener("change", renderRanking);
  document.getElementById("draw").addEventListener("click", () => {
    if (!currentPair) return;
    applyResult(currentPair[0].id, currentPair[1].id, true);
    renderBattle();
  });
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
      if (!parsed.ratings || !Array.isArray(parsed.unknown)) throw new Error("形式が違います");
      if (!confirm("現在の途中経過を、読み込んだデータで上書きしますか？")) return;
      state = { ratings: parsed.ratings, unknown: parsed.unknown, matches: parsed.matches || 0, undo: null };
      saveState();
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
    state = { ratings: {}, unknown: [], matches: 0, undo: null };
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
  document.getElementById("card-a").innerHTML =
    "<h2>曲データの読み込みに失敗しました</h2><p class='singer'>" + e.message + "</p>";
});
