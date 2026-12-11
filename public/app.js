import { marked } from "/vendor/marked.js";
import DOMPurify from "/vendor/purify.js";

const $ = (s, el = document) => el.querySelector(s);
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const state = { threadId: null, health: null, ctrl: null, streaming: false, activeEpisode: null };

marked.setOptions({ gfm: true, breaks: false });

// ------------------------------------------------------------ formatting

const fmtDay = (ms) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" }).format(ms).replace(",", "");
const fmtTime = (ms) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
const dayKey = (ms) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
function relDay(ms) {
  const d = Math.round((new Date(dayKey(Date.now())) - new Date(dayKey(ms))) / 86400000);
  if (d === 0) return "today";
  if (d === 1) return "yesterday";
  if (d < 14) return `${d} days ago`;
  return `${Math.round(d / 7)} weeks ago`;
}
const secs = (ms) => (ms == null ? "–" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...opts });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

// ------------------------------------------------------- markdown + cites

function renderAnswer(el, text, sources) {
  el.innerHTML = DOMPurify.sanitize(marked.parse(text));
  linkCitations(el, sources);
}

function linkCitations(root, sources) {
  const byIdx = new Map((sources || []).map((s) => [s.idx, s]));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (/\[\d/.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);
  for (const node of nodes) {
    if (node.parentElement.closest("code, a")) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    const text = node.nodeValue;
    for (const m of text.matchAll(/\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g)) {
      frag.append(text.slice(last, m.index));
      const nums = m[1].split(/\s*,\s*/).flatMap((p) => {
        const [a, b] = p.split(/\s*[–-]\s*/).map(Number);
        return b && b >= a && b - a < 20 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [a];
      });
      for (const n of nums) {
        const s = byIdx.get(n);
        frag.append(
          s
            ? h("a", { class: "cite", href: s.url, target: "_blank", rel: "noopener noreferrer", title: `${s.title} (${s.domain})` }, n)
            : h("span", { class: "cite" }, n),
        );
      }
      last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

// ------------------------------------------------------------- turn view

function turnView({ question, askedAt }) {
  const root = h("article", { class: "turn" });
  root.append(h("div", { class: "ask" }, h("div", { class: "when" }, `You, ${fmtDay(askedAt)} at ${fmtTime(askedAt)}`), h("div", { class: "text" }, question)));
  const parts = {
    root,
    recall: h("div"),
    ledger: h("div"),
    status: h("div", { class: "status idle", role: "status" }),
    searches: h("ul", { class: "searches" }),
    searchSummary: h("button", { class: "search-summary", type: "button", hidden: true }),
    searchItems: new Map(),
    answer: h("div", { class: "answer" }),
    after: h("div"),
    sources: [],
    text: "",
    thinking: "",
    rows: new Map(),
  };
  parts.searchSummary.addEventListener("click", () => { parts.searches.hidden = !parts.searches.hidden; });
  root.append(parts.recall, parts.ledger, parts.status, parts.searchSummary, parts.searches, parts.answer, parts.after);
  return parts;
}

function renderRecall(v, ev) {
  const items = [];
  for (const w of ev.windows) {
    if (!w.found) items.push(h("li", { class: "none" }, `Nothing on record for ${w.label}.`));
  }
  for (const e of ev.episodes.slice(0, 4)) {
    items.push(h("li", {}, h("time", {}, `${fmtDay(e.askedAt)}, ${relDay(e.askedAt)}`), `“${e.question.length > 110 ? e.question.slice(0, 107) + "…" : e.question}”`));
  }
  for (const c of ev.collections) items.push(h("li", {}, h("time", {}, "List"), `${c.name}: ${c.members.join(", ")}`));
  v.recall.replaceChildren();
  if (!items.length) return;
  v.recall.append(h("aside", { class: "recall" }, h("h4", {}, "From memory"), h("ul", {}, items)));
}

const VERDICT_TEXT = { checking: "checking", held: "still true", changed: "changed", corrected: "I was wrong", unverified: "couldn't verify" };

function renderLedger(v, rows, since, final = false) {
  let table = $("table", v.ledger);
  if (!table) {
    table = h("table");
    v.ledger.replaceChildren(
      h(
        "section",
        { class: "ledger", "aria-label": "Then and now" },
        h("div", { class: "ledger-head" }, h("h4", {}, `What I told you on ${fmtDay(since)}, checked again now`), h("span", {}, relDay(since))),
        table,
      ),
    );
  }
  for (const r of rows) {
    let tr = v.rows.get(r.claimId);
    const fresh = !tr;
    if (!tr) {
      tr = h("tr");
      v.rows.set(r.claimId, tr);
      table.append(tr);
    }
    const src = r.sourceIdx ? v.sources.find((s) => s.idx === r.sourceIdx) : null;
    const pill = h("span", { class: `pill ${r.verdict}${final && !fresh ? " stamp" : ""}` }, VERDICT_TEXT[r.verdict] || r.verdict);
    tr.replaceChildren(
      h("td", { class: "what" }, h("b", {}, r.entity), r.attribute),
      h("td", { class: "then" }, r.then, h("small", {}, fmtDay(r.thenDate))),
      h("td", { class: "arrow", "aria-hidden": "true" }, "→"),
      h(
        "td",
        { class: "now" },
        r.verdict === "checking" ? "…" : r.now || "—",
        src ? h("small", {}, h("a", { href: src.url, target: "_blank", rel: "noopener noreferrer" }, src.domain)) : null,
        r.note ? h("div", { class: "note" }, r.note) : null,
      ),
      h("td", { class: "verdict" }, pill),
    );
  }
}

function collapseSearches(v) {
  const n = v.searchItems.size;
  if (!n || !v.searchSummary.hidden) return;
  const cached = [...v.searchItems.values()].filter((li) => li.textContent.includes("cached")).length;
  v.searches.hidden = true;
  v.searchSummary.hidden = false;
  v.searchSummary.textContent = `Ran ${n} search${n === 1 ? "" : "es"}${cached ? `, ${cached} from cache` : ""}`;
}

function setStatus(v, label) {
  v.status.textContent = label;
  v.status.classList.toggle("idle", !label);
}

function renderSources(v) {
  v.after.querySelector(".sources-wrap")?.remove();
  const cited = new Set([...v.text.matchAll(/\[(\d+)/g)].map((m) => Number(m[1])));
  const list = v.sources.filter((s) => cited.has(s.idx));
  const rest = v.sources.filter((s) => !cited.has(s.idx));
  if (!v.sources.length) return;
  const item = (s) =>
    h(
      "li",
      {},
      h("span", { class: "n" }, s.idx),
      h("a", { href: s.url, target: "_blank", rel: "noopener noreferrer" }, h("span", { class: "title" }, s.title || s.domain), " ", h("span", { class: "domain" }, `${s.domain}${s.publishedAt ? `, ${s.publishedAt}` : ""}`)),
    );
  const wrap = h("div", { class: "sources-wrap" });
  if (list.length) wrap.append(h("ul", { class: "sources" }, list.map(item)));
  if (rest.length) {
    const more = h("ul", { class: "sources", hidden: true }, rest.map(item));
    wrap.append(
      h("button", { class: "sources-toggle", type: "button", onclick: (e) => { more.hidden = !more.hidden; e.target.textContent = more.hidden ? `${rest.length} more pages read` : "Hide"; } }, `${rest.length} more pages read`),
      more,
    );
  }
  v.after.prepend(wrap);
}

function renderTrace(trace, thinking) {
  if (!trace) return null;
  const t = trace.timings || {};
  const searches = trace.searches || [];
  const steps = [
    h("li", {}, `Recalled memory in `, h("span", { class: "t" }, secs(t.recallMs)), ` (${trace.memory?.episodes ?? 0} past questions)`),
    `Route: ${trace.intent?.join(", ")}, effort ${trace.effort}`,
  ];
  const pre = searches.filter((s) => s.lane !== "model");
  if (t.prefetchMs != null) steps.push(h("li", {}, `Searched ahead of the model: ${pre.length} quer${pre.length === 1 ? "y" : "ies"} in `, h("span", { class: "t" }, secs(t.prefetchMs))));
  if (t.verifyMs != null) steps.push(h("li", {}, "Checked old claims against fresh evidence in ", h("span", { class: "t" }, secs(t.verifyMs))));
  const model = searches.filter((s) => s.lane === "model");
  steps.push(h("li", {}, `Model ran ${trace.rounds} round${trace.rounds === 1 ? "" : "s"}${model.length ? ` and ${model.length} more search${model.length === 1 ? "" : "es"}` : ""}; first word at `, h("span", { class: "t" }, secs(t.firstTokenMs))));
  steps.push(h("li", {}, "Done in ", h("span", { class: "t" }, secs(t.totalMs))));
  const u = trace.usage || {};
  const box = h(
    "div",
    { class: "trace" },
    h("ol", {}, steps.map((s) => (s instanceof Node ? s : h("li", {}, s)))),
    h("div", { class: "usage" }, `${trace.model} with ${trace.provider} search. Tokens: ${u.input ?? 0} in (${u.cacheRead ?? 0} from cache), ${u.output ?? 0} out.`),
  );
  if (searches.length) box.append(h("details", {}, h("summary", {}, "Searches"), h("ul", {}, searches.map((s) => h("li", {}, `${s.query} (${s.lane}, ${s.results} results, ${s.cached ? "cached" : secs(s.ms)})`)))));
  if (thinking) box.append(h("details", {}, h("summary", {}, "Reasoning summary"), h("pre", {}, thinking)));
  return box;
}

function renderFoot(v, episodeId, trace) {
  const foot = h("div", { class: "turn-foot" });
  let traceEl = null;
  foot.append(
    h("button", { type: "button", onclick: () => { if (traceEl) { traceEl.remove(); traceEl = null; return; } traceEl = renderTrace(trace, v.thinking); if (traceEl) foot.after(traceEl); } }, "How I answered"),
    h("button", { type: "button", onclick: async (e) => { await api(`/api/episodes/${episodeId}/watch`, { method: "POST" }); e.target.replaceWith(h("span", { class: "done-note" }, "Watching for changes")); } }, "Watch for changes"),
    h("button", { type: "button", onclick: async () => { if (!confirm("Forget this question and everything learned from it?")) return; await api(`/api/episodes/${episodeId}`, { method: "DELETE" }); v.root.remove(); loadTimeline(); } }, "Forget this"),
  );
  if (trace?.timings?.totalMs) foot.append(h("span", {}, secs(trace.timings.totalMs)));
  v.after.append(foot);
}

// ---------------------------------------------------------------- streaming

async function send(message) {
  if (state.streaming || !message.trim()) return;
  $(".empty")?.remove();
  const v = turnView({ question: message, askedAt: Date.now() });
  $("#conversation").append(v.root);
  v.root.scrollIntoView({ block: "start" });
  setStreaming(true);
  setStatus(v, "Checking memory…");

  const body = { message, threadId: state.threadId, tz };
  const travel = $("#travel-at").value;
  if (state.health?.devTimeTravel && travel) body.now = new Date(travel).toISOString();

  state.ctrl = new AbortController();
  let raf = 0;
  const paint = () => { raf = 0; renderAnswer(v.answer, v.text, v.sources); };
  try {
    const res = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: state.ctrl.signal });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    for await (const ev of sse(res.body)) {
      switch (ev.type) {
        case "turn":
          state.threadId = ev.threadId;
          state.activeEpisode = ev.episodeId;
          // The server's clock is the source of truth (it may be time-travelling).
          v.root.querySelector(".ask .when").textContent = `You, ${fmtDay(ev.askedAt)} at ${fmtTime(ev.askedAt)}`;
          break;
        case "status":
          setStatus(v, ev.label);
          break;
        case "memory":
          renderRecall(v, ev);
          break;
        case "verify_plan":
          renderLedger(v, ev.rows, ev.since);
          break;
        case "verify_result":
          renderLedger(v, ev.rows, ev.rows[0]?.thenDate ?? Date.now(), true);
          break;
        case "search": {
          let li = v.searchItems.get(ev.id);
          if (!li) { li = h("li"); v.searchItems.set(ev.id, li); v.searches.append(li); }
          const lane = ev.lane === "verify" ? "Re-checking" : ev.lane === "prefetch" ? "Searching ahead" : "Searching";
          li.replaceChildren(`${lane}: `, h("span", { class: "q" }, ev.query), ev.state === "done" ? h("span", { class: "t" }, `  ${ev.error ? "failed" : `${ev.results} results, ${ev.cached ? "cached" : secs(ev.ms)}`}`) : "…");
          li.className = ev.state;
          break;
        }
        case "sources":
          for (const s of ev.sources) if (!v.sources.some((x) => x.idx === s.idx)) v.sources.push(s);
          break;
        case "thinking":
          v.thinking += ev.text;
          break;
        case "delta":
          if (!v.text) { setStatus(v, ""); v.answer.classList.add("streaming"); collapseSearches(v); }
          v.text += ev.text;
          if (!raf) raf = requestAnimationFrame(paint);
          break;
        case "notice":
          v.after.append(h("div", { class: "notice" }, ev.text));
          break;
        case "error":
          v.after.append(h("div", { class: "notice error" }, ev.message));
          break;
        case "done":
          v.text = ev.answer || v.text;
          paint();
          renderSources(v);
          renderFoot(v, ev.episodeId, ev.trace);
          break;
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") v.after.append(h("div", { class: "notice error" }, e.message));
  } finally {
    if (raf) cancelAnimationFrame(raf);
    if (v.text) renderAnswer(v.answer, v.text, v.sources);
    v.answer.classList.remove("streaming");
    collapseSearches(v);
    setStatus(v, "");
    setStreaming(false);
    loadTimeline();
  }
}

async function* sse(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) { try { yield JSON.parse(data); } catch { /* ignore partial */ } }
    }
  }
}

function setStreaming(on) {
  state.streaming = on;
  $("#send").hidden = on;
  $("#stop").hidden = !on;
  $("#input").disabled = on;
  if (!on) $("#input").focus();
}

// ------------------------------------------------------------- threads

async function openThread(threadId, focusEpisode) {
  state.threadId = threadId;
  const { episodes } = await api(`/api/threads/${threadId}`);
  const conv = $("#conversation");
  conv.replaceChildren();
  for (const e of episodes) {
    const v = turnView({ question: e.question, askedAt: e.asked_at });
    v.root.dataset.episode = e.id;
    v.sources = e.sources.map((s) => ({ idx: s.idx, url: s.url, title: s.title, domain: s.domain, publishedAt: s.published_at }));
    v.text = e.answer;
    if (e.trace?.verification?.length) renderLedger(v, e.trace.verification, e.trace.verification[0].thenDate, false);
    if (e.answer) renderAnswer(v.answer, e.answer, v.sources);
    else v.after.append(h("div", { class: "notice" }, e.status === "error" ? "This question failed to get an answer." : "No answer recorded."));
    renderSources(v);
    if (e.status === "complete") renderFoot(v, e.id, e.trace);
    conv.append(v.root);
  }
  const target = focusEpisode && conv.querySelector(`[data-episode="${focusEpisode}"]`);
  (target || conv.lastElementChild)?.scrollIntoView({ block: target ? "start" : "end" });
  markActive(focusEpisode);
}

function markActive(episodeId) {
  state.activeEpisode = episodeId || null;
  document.querySelectorAll(".entry").forEach((el) => el.classList.toggle("active", el.dataset.episode === episodeId));
}

function newChat() {
  state.threadId = null;
  const conv = $("#conversation");
  conv.replaceChildren($("#empty-state").content.cloneNode(true));
  conv.querySelectorAll(".starter").forEach((b) => b.addEventListener("click", () => send(b.textContent)));
  markActive(null);
  $("#input").focus();
}

async function loadTimeline() {
  const rows = await api("/api/timeline").catch(() => []);
  const nav = $("#timeline");
  nav.replaceChildren();
  if (!rows.length) {
    nav.append(h("p", { class: "timeline-empty" }, "Your questions will appear here, by day."));
    return;
  }
  const groups = new Map();
  for (const r of rows) {
    const k = dayKey(r.askedAt);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [k, list] of groups) {
    const first = list[0].askedAt;
    const label = relDay(first) === "today" ? "Today" : relDay(first) === "yesterday" ? "Yesterday" : fmtDay(first);
    nav.append(
      h(
        "section",
        { class: "day" },
        h("h3", {}, h("time", { datetime: k }, label)),
        h(
          "ol",
          {},
          list.map((r) =>
            h(
              "li",
              { class: `entry${r.origin === "seed" ? " seed" : ""}${r.id === state.activeEpisode ? " active" : ""}`, "data-episode": r.id },
              h("button", { type: "button", title: r.summary || r.question, onclick: () => openThread(r.threadId, r.id) }, h("time", {}, fmtTime(r.askedAt)), h("span", { class: "q" }, r.question)),
            ),
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------- nudges, memory

async function loadNudges() {
  const nudges = (await api("/api/nudges").catch(() => [])).filter((n) => !n.seen_at);
  const box = $("#nudges");
  box.hidden = !nudges.length;
  $("#nudge-list").replaceChildren(
    ...nudges.map((n) => {
      const srcs = JSON.parse(n.sources_json || "[]");
      return h(
        "li",
        { class: "nudge" },
        h("strong", {}, n.title),
        h("p", {}, n.body.replace(/\s*\[\d+(?:,\s*\d+)*\]/g, "")),
        h(
          "div",
          { class: "nudge-actions" },
          srcs[0] ? h("a", { href: srcs[0].url, target: "_blank", rel: "noopener noreferrer" }, "Source") : null,
          h("button", { type: "button", onclick: async () => { await api(`/api/nudges/${n.id}/seen`, { method: "POST" }); loadNudges(); } }, "Dismiss"),
        ),
      );
    }),
  );
}

async function openMemory() {
  const [{ stats, facts, collections, coverage }, watches] = await Promise.all([api("/api/memory"), api("/api/watches")]);
  const body = $("#memory-body");
  body.replaceChildren(
    h("p", { class: "stats" }, coverage.count ? `${stats.episodes} questions since ${fmtDay(coverage.first)}, ${stats.activeClaims} current claims about ${stats.entities} things, ${stats.sources} pages read. Everything is stored on this machine.` : "Nothing yet. Everything I learn is stored on this machine."),
    h("h3", {}, "About you"),
    facts.length
      ? h("ul", {}, facts.map((f) => h("li", {}, `${f.key}: ${f.value}`, h("button", { type: "button", onclick: async (e) => { await api(`/api/facts/${encodeURIComponent(f.key)}`, { method: "DELETE" }); e.target.parentElement.remove(); } }, "forget"))))
      : h("p", { class: "stats" }, "Nothing yet. Mention your team, stack or budget and I'll use it next time."),
    h("h3", {}, "Lists you've made"),
    collections.length ? h("ul", {}, collections.map((c) => h("li", {}, `${c.name} (${fmtDay(c.created_at)}): ${JSON.parse(c.members_json).join(", ")}`))) : h("p", { class: "stats" }, "None yet."),
    h("h3", {}, "Watching"),
    watches.length
      ? h(
          "ul",
          {},
          watches.map((w) =>
            h(
              "li",
              {},
              `${w.description} (checked ${w.last_checked_at ? relDay(w.last_checked_at) : "never"})`,
              h("button", { type: "button", onclick: async (e) => { e.target.textContent = "checking…"; const r = await api(`/api/watches/${w.id}/check`, { method: "POST" }).catch((err) => ({ error: err.message })); e.target.textContent = r.error ? "check failed" : r.nudge ? "changed: see nudges" : "no material change"; loadNudges(); } }, "check now"),
              h("button", { type: "button", onclick: async (e) => { await api(`/api/watches/${w.id}`, { method: "DELETE" }); e.target.parentElement.remove(); } }, "stop watching"),
            ),
          ),
        )
      : h("p", { class: "stats" }, "Nothing. Use “Watch for changes” under any answer, or ask me to keep an eye on something."),
  );
  $("#memory-dialog").showModal();
}

function ambient() {
  const es = new EventSource("/api/events");
  let t = 0;
  es.addEventListener("memory", () => { clearTimeout(t); t = setTimeout(loadTimeline, 300); });
  es.addEventListener("nudge", (e) => {
    loadNudges();
    const { nudge } = JSON.parse(e.data);
    if (document.hidden && "Notification" in window && Notification.permission === "granted") new Notification("Since", { body: nudge.title });
  });
}

// ---------------------------------------------------------------- boot

async function boot() {
  const input = $("#input");
  const autosize = () => { input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`; };
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); }
  });
  $("#composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value;
    input.value = "";
    autosize();
    send(text);
  });
  $("#stop").addEventListener("click", () => state.ctrl?.abort());
  $("#new-chat").addEventListener("click", newChat);
  $("#open-memory").addEventListener("click", openMemory);
  $("#memory-dialog").addEventListener("click", (e) => { if (e.target.matches("[data-close]") || e.target === e.currentTarget) e.currentTarget.close(); });
  document.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); newChat(); } });

  state.health = await api("/api/health").catch(() => null);
  if (state.health) {
    $("#env").textContent = `${state.health.model}\n${state.health.search} search`;
    $("#env").style.whiteSpace = "pre-line";
    $("#tz-note").textContent = `Times are in ${tz}. Enter to send, Shift+Enter for a new line.`;
    if (state.health.devTimeTravel) $("#travel").hidden = false;
    if (!state.health.hasKey) $("#tz-note").textContent = "ANTHROPIC_API_KEY is not set. Add it to .env and restart the server.";
  }
  newChat();
  loadTimeline();
  loadNudges();
  ambient();
}

boot();
