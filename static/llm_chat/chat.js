(() => {
/* ==========================================================================
   Local LLM Chat — front end
   ========================================================================== */
"use strict";

const $ = (id) => document.getElementById(id);
const chatEl = $("chat"), listEl = $("messages"), input = $("input"), convListEl = $("convList");
const actionBtn = $("actionBtn"), showThinking = $("showThinking"), searchEl = $("search");
const chatRoot = $("localLlmChat");
const sidebarButton = $("menuBtn");
function setSidebar(open, restoreFocus = false) {
  chatRoot.classList.toggle("side-open", open);
  sidebarButton.setAttribute("aria-expanded", String(open));
  sidebarButton.setAttribute("aria-label", open ? "Hide conversations" : "Show conversations");
  if (open) $("newChat").focus();
  else if (restoreFocus) sidebarButton.focus();
}
const DEFAULT_MODEL = chatRoot.dataset.model;
const preference = (name) => "workroom.llmChat." + chatRoot.dataset.mode + "." + name;
const csrfHeaders = { "X-CSRF-Token": chatRoot.dataset.csrf };
const jsonHeaders = { ...csrfHeaders, "Content-Type": "application/json" };
const ROOT = chatRoot.dataset.root || "";   // where the app is mounted, e.g. /llm-chat

async function* readEvents(response) {
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error || `Server returned ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
      if (done) break;
    }
    if (pending.trim()) yield JSON.parse(pending);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
const modelBtn = $("modelBtn"), modelMenu = $("modelMenu");
let installedModels = [];          // [{name, parameters, thinking, ...}] from /api/models
let modelState = "loading";
let selectedModel = (() => { try { return localStorage.getItem(preference("model")) || DEFAULT_MODEL; } catch { return DEFAULT_MODEL; } })();

const icon = (name) => `<svg class="icon"><use href="#i-${name}"/></svg>`;
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let controller = null;     // AbortController for the running request

/* ---------- Persistence (browser localStorage) ----------
   conversations: [{id, title, created, updated, messages: [{role, content, thinking?, thinkSeconds?}]}] */
const STORE_KEY = preference("conversations");
const CURRENT_KEY = preference("currentId");
const OLD_KEY = preference("history");   // single-chat format from an early version
let conversations = [];
let currentId = null;      // null = a new, not-yet-saved chat

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const current = () => conversations.find(c => c.id === currentId) || null;
const sortedConvs = () => [...conversations].sort((a, b) => b.updated - a.updated);
const makeTitle = (text) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 48 ? t.slice(0, 48) + "…" : t || "New chat";
};

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(conversations));
    if (currentId) localStorage.setItem(CURRENT_KEY, currentId); else localStorage.removeItem(CURRENT_KEY);
  } catch (err) {
    if (err && err.name === "QuotaExceededError") {
      toast("Browser storage is full, so this chat couldn't be saved. Delete some chats (especially ones with images) to free space.", true);
    }
  }
}

function load() {
  try {
    const data = JSON.parse(localStorage.getItem(STORE_KEY) || "[]");
    conversations = Array.isArray(data) ? data.filter(c => c && c.id && Array.isArray(c.messages)) : [];
    const old = JSON.parse(localStorage.getItem(OLD_KEY) || "null");
    if (Array.isArray(old) && old.length) {
      const firstUser = old.find(m => m.role === "user");
      const now = Date.now();
      conversations.push({ id: newId(), title: makeTitle(firstUser?.content || "Earlier chat"), created: now, updated: now, messages: old });
    }
    localStorage.removeItem(OLD_KEY);
    currentId = localStorage.getItem(CURRENT_KEY);
  } catch { conversations = []; }
  // Drop trailing user messages that never got an answer (e.g. refreshed mid-reply).
  for (const c of conversations) while (c.messages.length && c.messages.at(-1).role === "user") c.messages.pop();
  conversations = conversations.filter(c => c.messages.length);
  if (!current()) currentId = conversations.length ? sortedConvs()[0].id : null;
  save();
}

/* ---------- Markdown + code rendering ---------- */

// Fallback renderer if the bundled libraries fail to load: still colours code.
function fallbackMarkdown(text) {
  return text.split(/```/).map((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf("\n");
      const lang = nl >= 0 ? part.slice(0, nl).trim() : "";
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      return `<pre><code class="language-${escapeHtml(lang)}">${escapeHtml(code)}</code></pre>`;
    }
    return escapeHtml(part)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .split(/\n{2,}/).map(p => `<p>${p.replace(/\n/g, "<br>")}</p>`).join("");
  }).join("");
}

function copyWithFeedback(btn, text, label = "Copy") {
  navigator.clipboard.writeText(text).then(() => {
    btn.innerHTML = `${icon("check")}<span>Copied</span>`;
    setTimeout(() => { btn.innerHTML = `${icon("copy")}<span>${label}</span>`; }, 1400);
  });
}

// previews: true once a reply is complete, so SVG/HTML blocks get a live preview
// (left off while streaming, where the frame would be rebuilt on every token).
function renderMarkdown(el, text, { previews = false } = {}) {
  el.innerHTML = (window.marked && window.DOMPurify)
    ? DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), { FORBID_TAGS: ["img", "video", "audio", "iframe"] })
    : fallbackMarkdown(text);
  // Wrap each code block with a header (language + buttons) and highlight it.
  el.querySelectorAll("pre > code").forEach(code => {
    const pre = code.parentElement;
    const lang = ([...code.classList].find(c => c.startsWith("language-")) || "").slice(9).toLowerCase() || "code";
    const source = code.textContent;
    if (window.hljs) {
      try {
        if (hljs.getLanguage(lang)) code.innerHTML = hljs.highlight(source, { language: lang }).value;
        else hljs.highlightElement(code);
      } catch {}
    }
    const kind = previews ? previewKind(lang, source) : null;
    const box = document.createElement("div");
    box.className = "codeblock";
    box.innerHTML = `<div class="bar"><span>${escapeHtml(lang)}</span><div class="tools">${kind ? `
        <div class="seg" role="tablist" aria-label="Show">
          <button type="button" role="tab" data-view="preview" aria-selected="true">Preview</button>
          <button type="button" role="tab" data-view="code" aria-selected="false">Code</button>
        </div>
        <button type="button" class="dl" title="Download as .${kind}">${icon("download")}<span>Download</span></button>` : ""}
        <button type="button" class="cp">${icon("copy")}<span>Copy</span></button></div></div>`;
    pre.replaceWith(box);
    box.appendChild(pre);
    const btn = box.querySelector(".cp");
    btn.addEventListener("click", () => copyWithFeedback(btn, source));
    if (kind) attachPreview(box, pre, kind, source);
  });
}

/* ---------- Live preview of SVG / HTML code blocks ----------
   The code runs in a sandboxed frame: scripts (HTML only) run in a separate, empty
   origin with no access to this page or its saved chats, and the content security
   policy blocks all network requests, so a preview can't load or send anything. */

const PREVIEW_CSP = "default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; " +
                    "style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function previewKind(lang, source) {
  const start = source.trimStart().slice(0, 300).toLowerCase();
  const looksSvg = start.startsWith("<svg") || (start.startsWith("<?xml") && start.includes("<svg"));
  if (lang === "svg" || (looksSvg && ["xml", "html", "code", "plaintext", "text"].includes(lang))) return "svg";
  if (["html", "xhtml", "htm"].includes(lang) || /^(<!doctype html|<html)/.test(start)) return "html";
  return null;
}

function previewDoc(kind, source) {
  const meta = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  if (kind === "svg") {
    return `<!doctype html><html><head>${meta}<style>html,body{margin:0;height:100%;background:#fff}
      body{display:grid;place-items:center;padding:12px;box-sizing:border-box}
      svg{max-width:100%;max-height:100%}</style></head><body>${source}</body></html>`;
  }
  // Tell the chat page how tall the content is, so the frame can fit it.
  // Measures the content, not the page: pages that fill the screen (height:100vh) would
  // otherwise grow the frame, then fill the bigger frame, and so on.
  const sizer = `<script>(()=>{const measure=()=>{const b=document.body;if(!b)return 0;const s=getComputedStyle(b);
    let bottom=0;for(const el of b.children){if(el.tagName==="SCRIPT")continue;bottom=Math.max(bottom,el.getBoundingClientRect().bottom)}
    return bottom?bottom+parseFloat(s.paddingBottom)+parseFloat(s.marginBottom)+scrollY:document.documentElement.scrollHeight};
    const post=()=>{const h=Math.ceil(measure());if(h>0)parent.postMessage({chatPreview:1,h},"*")};
    addEventListener("load",post);addEventListener("resize",post);
    try{const ro=new ResizeObserver(post);ro.observe(document.documentElement);if(document.body)ro.observe(document.body)}catch(e){}})()<\/script>`;
  let doc = source;
  if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head[^>]*>/i, m => m + meta);
  else if (/<html[^>]*>/i.test(doc)) doc = doc.replace(/<html[^>]*>/i, m => m + `<head>${meta}</head>`);
  else doc = `<!doctype html><html><head>${meta}</head><body>${doc}</body></html>`;
  return /<\/body>/i.test(doc) ? doc.replace(/<\/body>(?![\s\S]*<\/body>)/i, sizer + "</body>") : doc + sizer;
}

function attachPreview(box, pre, kind, source) {
  const wrap = document.createElement("div");
  wrap.className = `preview preview-${kind}`;
  const frame = document.createElement("iframe");
  frame.className = "preview-frame";
  frame.title = `${kind.toUpperCase()} preview`;
  frame.setAttribute("sandbox", kind === "html" ? "allow-scripts" : "");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.srcdoc = previewDoc(kind, source);
  wrap.appendChild(frame);
  const note = document.createElement("div");
  note.className = "preview-note";
  note.textContent = "Preview runs offline: images, fonts or scripts from the internet won't load.";
  if (kind === "html" && /\b(src|href)\s*=\s*["']https?:/i.test(source)) wrap.appendChild(note);
  box.insertBefore(wrap, pre);
  pre.hidden = true;

  const tabs = box.querySelectorAll(".seg button");
  tabs.forEach(t => t.addEventListener("click", () => {
    const showCode = t.dataset.view === "code";
    tabs.forEach(x => x.setAttribute("aria-selected", String(x === t)));
    pre.hidden = !showCode;
    wrap.hidden = showCode;
  }));
  box.querySelector(".dl").addEventListener("click", () => {
    const blob = new Blob([source], { type: kind === "svg" ? "image/svg+xml" : "text/html" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `preview.${kind}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}

// Height reports from HTML previews (only accepted from our own preview frames).
window.addEventListener("message", (e) => {
  if (!e.data || e.data.chatPreview !== 1 || typeof e.data.h !== "number") return;
  const frame = [...document.querySelectorAll("iframe.preview-frame")].find(f => f.contentWindow === e.source);
  if (!frame) return;
  const h = Math.max(120, Math.min(640, e.data.h));
  if (Math.abs(frame.offsetHeight - h) > 2) frame.style.height = h + "px";
});

/* ---------- Sidebar ---------- */

function dateGroup(ts) {
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const day = 86400000;
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfToday - day) return "Yesterday";
  if (ts >= startOfToday - 7 * day) return "Previous 7 days";
  if (ts >= startOfToday - 30 * day) return "Previous 30 days";
  return "Older";
}

// Escape text and wrap every case-insensitive match of the query in <mark>.
function highlight(text, query) {
  if (!query) return escapeHtml(text);
  const lower = text.toLowerCase();
  let out = "", i = 0, j;
  while ((j = lower.indexOf(query, i)) >= 0) {
    out += escapeHtml(text.slice(i, j)) + "<mark>" + escapeHtml(text.slice(j, j + query.length)) + "</mark>";
    i = j + query.length;
  }
  return out + escapeHtml(text.slice(i));
}

// A short piece of message text around the first match.
function makeSnippet(text, query) {
  const flat = text.replace(/\s+/g, " ");
  const at = flat.toLowerCase().indexOf(query);
  const start = Math.max(0, at - 20);
  return (start > 0 ? "…" : "") + flat.slice(start, at + query.length + 40);
}

function renderSidebar() {
  convListEl.innerHTML = "";
  $("deleteAll").disabled = !conversations.length;
  if (!conversations.length) {
    convListEl.innerHTML = `<div class="side-empty">Your chats will appear here.</div>`;
    return;
  }
  const query = searchEl.value.trim().toLowerCase();
  let shown = 0, lastGroup = null;
  for (const c of sortedConvs()) {
    let snippet = "";
    if (query && !c.title.toLowerCase().includes(query)) {
      const hit = c.messages.find(m => m.content.toLowerCase().includes(query));
      if (!hit) continue;
      snippet = makeSnippet(hit.content, query);
    }
    shown++;
    const group = dateGroup(c.updated);
    if (group !== lastGroup) {
      const label = document.createElement("div");
      label.className = "group-label";
      label.textContent = group;
      convListEl.appendChild(label);
      lastGroup = group;
    }
    const row = document.createElement("div");
    row.className = "conv" + (c.id === currentId ? " active" : "");
    row.title = c.title;
    row.innerHTML = `<button class="text open-chat" type="button"><span class="title"></span><span class="snippet"></span></button>
      <button class="row-btn ren" type="button" title="Rename" aria-label="Rename chat">${icon("pencil")}</button>
      <button class="row-btn del" type="button" title="Delete" aria-label="Delete chat">${icon("trash")}</button>`;
    row.querySelector(".title").innerHTML = highlight(c.title, query);
    if (snippet) row.querySelector(".snippet").innerHTML = highlight(snippet, query);
    else row.querySelector(".snippet").remove();
    const openChat = row.querySelector(".open-chat");
    if (c.id === currentId) openChat.setAttribute("aria-current", "true");
    openChat.addEventListener("click", () => openConversation(c.id));
    row.querySelector(".title").addEventListener("dblclick", (e) => { e.stopPropagation(); startRename(row, c); });
    row.querySelector(".ren").addEventListener("click", (e) => { e.stopPropagation(); startRename(row, c); });
    row.querySelector(".del").addEventListener("click", (e) => { e.stopPropagation(); deleteConversation(c.id); });
    convListEl.appendChild(row);
  }
  if (!shown) convListEl.innerHTML = `<div class="side-empty">No chats match “${escapeHtml(searchEl.value.trim())}”.</div>`;
}

// Inline rename: Enter or clicking away saves, Escape cancels.
function startRename(row, conv) {
  if (row.querySelector("input.rename")) return;
  const textEl = row.querySelector(".text");
  const field = document.createElement("input");
  field.className = "rename";
  field.value = conv.title;
  field.maxLength = 100;
  textEl.replaceWith(field);
  row.querySelectorAll("button").forEach(b => b.hidden = true);
  field.focus();
  field.select();
  let finished = false;
  const finish = (keep) => {
    if (finished) return;
    finished = true;
    const name = field.value.replace(/\s+/g, " ").trim();
    if (keep && name && name !== conv.title) { conv.title = name; save(); }
    renderSidebar();
    updateTitle();
  };
  field.addEventListener("click", (e) => e.stopPropagation());
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  field.addEventListener("blur", () => finish(true));
}

function updateTitle() {
  const c = current();
  $("chatTitle").textContent = c ? c.title : "New chat";
  document.title = c ? `${c.title} · Local LLM Chat` : "Local LLM Chat";
  $("exportBtn").disabled = !c || !c.messages.length || !!controller;
  $("clearBtn").disabled = !c || !c.messages.length || !!controller;
  updateTokenPill();
}

/* ---------- Token usage ----------
   Each reply stores what Ollama reported: prompt (tokens read: system prompt + the
   whole conversation + documents), completion (tokens written, including reasoning),
   ctx (the context window the model ran with). Older replies saved before this
   existed are estimated at about 4 characters per token and marked "≈". */

const estimateTokens = (text) => Math.ceil((text || "").length / 4);

function fmtTokens(n) {
  if (n == null) return "?";
  if (n < 1000) return String(n);
  if (n % 1024 === 0) return `${n / 1024}k`;               // window sizes: 4096 -> 4k
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
}

function chatTokenStats(conv) {
  let prompt = 0, completion = 0, replies = 0, estimated = false;
  for (const m of conv.messages) {
    if (m.role !== "assistant") continue;
    replies++;
    if (m.usage) { prompt += m.usage.prompt; completion += m.usage.completion; }
    else { estimated = true; completion += estimateTokens(m.content); }
  }
  const last = [...conv.messages].reverse().find(m => m.role === "assistant");
  let context, ctx = null, ctxEstimated = false;
  if (last?.usage) {
    context = last.usage.prompt + last.usage.completion;
    ctx = last.usage.ctx || null;
  } else {
    context = conv.messages.reduce((sum, m) => sum + estimateTokens(toApiMessage(m).content), 60);
    ctxEstimated = true;
  }
  const pct = ctx ? Math.min(100, Math.round((context / ctx) * 100)) : null;
  return { prompt, completion, total: prompt + completion, replies, context, ctx, pct, estimated, ctxEstimated, last: last?.usage || null };
}

function updateTokenPill() {
  const c = current();
  const wrap = $("tokenWrap");
  wrap.hidden = !c || !c.messages.some(m => m.role === "assistant");
  if (wrap.hidden) { closeTokenPop(); return; }
  const s = chatTokenStats(c);
  const approx = s.ctxEstimated ? "≈" : "";
  $("tokenText").textContent = s.ctx ? `${approx}${fmtTokens(s.context)} / ${fmtTokens(s.ctx)}` : `${approx}${fmtTokens(s.context)} tokens`;
  const btn = $("tokenBtn");
  btn.classList.toggle("warn", s.pct != null && s.pct >= 80 && s.pct < 95);
  btn.classList.toggle("full", s.pct != null && s.pct >= 95);
  const label = s.ctx
    ? `Context: ${s.context.toLocaleString()} of ${s.ctx.toLocaleString()} tokens used (${s.pct}%). Whole chat: ${s.total.toLocaleString()} tokens.`
    : `About ${s.context.toLocaleString()} tokens in this chat.`;
  btn.title = label;
  btn.setAttribute("aria-label", label);
  const circumference = 2 * Math.PI * 8;
  const filled = s.pct != null ? (s.pct / 100) * circumference : 0;
  $("tokenRing").style.strokeDasharray = `${filled} ${circumference}`;
  if (!$("tokenPop").hidden) renderTokenPop();
}

function renderTokenPop() {
  const c = current();
  if (!c) return;
  const s = chatTokenStats(c);
  const n = (x) => (x ?? 0).toLocaleString();
  const level = s.pct == null ? "" : s.pct >= 95 ? "full" : s.pct >= 80 ? "warn" : "";
  const ctxSection = s.ctx ? `
      <div class="tk-bar ${level}"><span style="width:${s.pct}%"></span></div>
      <div class="tk-big"><span><b>${n(s.context)}</b> of ${n(s.ctx)} tokens</span><span>${s.pct}%</span></div>
      <div class="tk-note ${level ? "warn" : ""}">${
        level ? "Close to the limit. The app enlarges the window for long chats (up to 32K); beyond that the oldest messages stop fitting. Starting a new chat helps."
              : "How much of the model's working memory the last reply needed: the whole conversation it read, plus what it wrote."}</div>`
    : `<div class="tk-big"><span><b>≈ ${n(s.context)}</b> tokens</span></div>
      <div class="tk-note">Estimated (about 4 characters per token). Exact numbers appear after the next reply.</div>`;
  const last = s.last ? `
    <div class="tk-section">
      <div class="tk-title">Last reply</div>
      <div class="tk-row"><span>Read (prompt)</span><b>${n(s.last.prompt)}</b></div>
      <div class="tk-row"><span>Written (incl. reasoning)</span><b>${n(s.last.completion)}</b></div>
      ${s.last.tps ? `<div class="tk-row"><span>Speed</span><b>${s.last.tps} tok/s · ${s.last.seconds}s</b></div>` : ""}
    </div>` : "";
  $("tokenPop").innerHTML = `
    <div class="tk-section"><div class="tk-title">Context window</div>${ctxSection}</div>
    ${last}
    <div class="tk-section">
      <div class="tk-title">Whole chat</div>
      <div class="tk-row"><span>Replies</span><b>${s.replies}</b></div>
      <div class="tk-row"><span>Tokens read</span><b>${n(s.prompt)}</b></div>
      <div class="tk-row"><span>Tokens written</span><b>${s.estimated ? "≈ " : ""}${n(s.completion)}</b></div>
      <div class="tk-row"><span>Total processed</span><b>${s.estimated ? "≈ " : ""}${n(s.total)}</b></div>
      ${s.estimated ? `<div class="tk-note">Some older replies were saved before token counting and are estimated.</div>` : ""}
    </div>`;
}

function openTokenPop() {
  renderTokenPop();
  $("tokenPop").hidden = false;
  $("tokenBtn").setAttribute("aria-expanded", "true");
}
function closeTokenPop() {
  if ($("tokenPop").hidden) return;
  $("tokenPop").hidden = true;
  $("tokenBtn").setAttribute("aria-expanded", "false");
}

// Small "412 tokens" label next to a reply's name.
function setTokenTag(bubble, m) {
  const tag = bubble.querySelector(".token-tag");
  if (!tag) return;
  const u = m?.usage;
  if (!u) { tag.hidden = true; return; }
  tag.hidden = false;
  tag.textContent = `${u.completion.toLocaleString()} tokens`;
  tag.title = `Read ${u.prompt.toLocaleString()} tokens · wrote ${u.completion.toLocaleString()}` +
    (u.tps ? ` · ${u.tps} tok/s` : "") + (u.ctx ? ` · window ${fmtTokens(u.ctx)}` : "");
}

/* ---------- Export as Markdown ---------- */

// Build a Markdown document for a conversation. Reasoning is included
// (as a collapsible block) only while the Reasoning switch is on.
function conversationToMarkdown(conv) {
  const when = new Date(conv.created || conv.updated).toLocaleString();
  const lines = [`# ${conv.title}`, "", `*Model: ${chatModel(conv)} · Started: ${when} · Exported: ${new Date().toLocaleString()}*`, ""];
  for (const m of conv.messages) {
    lines.push("---", "");
    if (m.role === "user") {
      lines.push("### You", "");
      if (m.attachments?.length) lines.push(`*Attached: ${m.attachments.map(a => a.name).join(", ")}*`, "");
      lines.push(m.content, "");
    } else {
      const notes = [
        typeof m.thinkSeconds === "number" && m.thinkSeconds > 0 ? `thought for ${m.thinkSeconds.toFixed(1)}s` : "",
        m.usage ? `${m.usage.completion} tokens` : "",
      ].filter(Boolean);
      lines.push(`### Assistant${notes.length ? ` *(${notes.join(" · ")})*` : ""}`, "");
      if (showThinking.checked && m.thinking) {
        lines.push("<details>", "<summary>Reasoning</summary>", "", m.thinking.trim(), "", "</details>", "");
      }
      lines.push(m.content.trim(), "");
    }
  }
  return lines.join("\n");
}

/* ---------- Import from Markdown ---------- */

// Parse a Markdown file in the format produced by Export:
//   # Title
//   ---
//   ### You            (user message follows)
//   ---
//   ### Assistant *(thought for 3.2s)*   (optional <details> Reasoning block, then the reply)
// Headings inside ``` code fences are ignored, so code in replies is safe.
function markdownToConversation(text, fallbackTitle) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let title = "", model = "", inFence = false, cur = null;
  const messages = [];
  const finish = () => {
    if (!cur) return;
    // Drop the "---" separator that precedes the next heading.
    while (cur.lines.length && /^\s*$/.test(cur.lines.at(-1))) cur.lines.pop();
    if (cur.lines.length && cur.lines.at(-1).trim() === "---") cur.lines.pop();
    let content = cur.lines.join("\n").trim();
    const msg = { role: cur.role };
    if (cur.role === "assistant") {
      const m = content.match(/^<details>\s*<summary>\s*Reasoning\s*<\/summary>\s*([\s\S]*?)<\/details>\s*/i);
      if (m) { msg.thinking = m[1].trim(); content = content.slice(m[0].length).trim(); }
      if (cur.secs) msg.thinkSeconds = cur.secs;
    }
    msg.content = content;
    if (content) messages.push(msg);
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const heading = !inFence && line.match(/^#{2,3}\s+(You|User|Assistant)\b(.*)$/i);
    if (heading) {
      finish();
      const role = /^assistant$/i.test(heading[1]) ? "assistant" : "user";
      const secs = heading[2].match(/thought for ([\d.]+)\s*s/i);
      cur = { role, lines: [], secs: secs ? parseFloat(secs[1]) : 0 };
      continue;
    }
    if (!cur) {
      const t = !inFence && line.match(/^#\s+(.+)$/);
      if (t && !title) title = t[1].trim();
      const mm = line.match(/^\*Model:\s*([^·*]+?)\s*(·|\*)/);
      if (mm && !model) model = mm[1].trim();
      continue;
    }
    cur.lines.push(line);
  }
  finish();
  // Saved chats must end on an assistant reply.
  while (messages.length && messages.at(-1).role === "user") messages.pop();
  if (!messages.length) return null;
  const now = Date.now();
  return {
    id: newId(),
    title: makeTitle(title || fallbackTitle || messages[0].content),
    created: now, updated: now, messages,
    ...(model ? { model } : {}),
  };
}

/* Themed confirmation dialog (replaces the browser's plain confirm()).
   Resolves true when confirmed. Escape, Cancel or clicking outside resolve false.
   For destructive actions the safe "Cancel" button gets the initial focus. */
function confirmDialog({ title, message, detail = "", confirmText = "Delete", cancelText = "Cancel", danger = true, iconName = "trash" }) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const backdrop = document.createElement("div");
    backdrop.className = "dialog-backdrop";
    backdrop.innerHTML = `
      <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlgTitle" aria-describedby="dlgMsg">
        <div class="dialog-icon ${danger ? "danger" : ""}">${icon(iconName)}</div>
        <div class="dialog-body">
          <h2 id="dlgTitle"></h2>
          <p id="dlgMsg"></p>
          ${detail ? `<p class="dialog-detail"></p>` : ""}
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn-secondary" data-act="cancel"></button>
          <button type="button" class="${danger ? "btn-danger" : "btn-primary"}" data-act="ok"></button>
        </div>
      </div>`;
    backdrop.querySelector("#dlgTitle").textContent = title;
    backdrop.querySelector("#dlgMsg").textContent = message;
    if (detail) backdrop.querySelector(".dialog-detail").textContent = detail;
    const cancelBtn = backdrop.querySelector('[data-act="cancel"]');
    const okBtn = backdrop.querySelector('[data-act="ok"]');
    cancelBtn.textContent = cancelText;
    okBtn.textContent = confirmText;

    const finish = (result) => {
      document.removeEventListener("keydown", onKey, true);
      backdrop.classList.add("closing");
      setTimeout(() => backdrop.remove(), 120);
      previousFocus?.focus?.();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === "Tab") {                       // keep focus inside the dialog
        e.preventDefault();
        (document.activeElement === cancelBtn ? okBtn : cancelBtn).focus();
      }
    };
    cancelBtn.addEventListener("click", () => finish(false));
    okBtn.addEventListener("click", () => finish(true));
    backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) finish(false); });
    document.addEventListener("keydown", onKey, true);
    chatRoot.appendChild(backdrop);
    (danger ? cancelBtn : okBtn).focus();
  });
}

function toast(message, isError = false) {
  document.querySelector(".toast")?.remove();
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error-toast" : "");
  el.setAttribute("role", "status");
  el.textContent = message;
  chatRoot.appendChild(el);
  setTimeout(() => el.remove(), isError ? 6000 : 3000);
}

async function importFiles(files) {
  if (controller || !files.length) return;
  const imported = [], failed = [];
  for (const file of files) {
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("too large");
      const conv = markdownToConversation(await file.text(), file.name.replace(/\.(md|markdown|txt)$/i, ""));
      if (conv) imported.push(conv); else failed.push(file.name);
    } catch { failed.push(file.name); }
  }
  if (imported.length) {
    conversations.push(...imported);
    currentId = imported.at(-1).id;
    searchEl.value = "";
    save();
    refreshAll();
  }
  if (failed.length) {
    toast(`Couldn't import ${failed.join(", ")}: no "### You" / "### Assistant" messages found.`, true);
  } else if (imported.length) {
    toast(imported.length === 1 ? `Imported "${imported[0].title}"` : `Imported ${imported.length} chats`);
  }
}

function exportConversation() {
  const conv = current();
  if (!conv || controller) return;
  const blob = new Blob([conversationToMarkdown(conv)], { type: "text/markdown;charset=utf-8" });
  const safe = conv.title.replace(/[\\/:*?"<>|…]+/g, "").replace(/\s+/g, " ").trim().slice(0, 60) || "chat";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${safe}.md`;
  chatRoot.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function openConversation(id) {
  if (controller) return;
  currentId = id;
  save();
  // Switch to the model this chat last used, if it is still installed.
  const want = chatModel(current());
  if (want && installedModels.some(m => m.name === want)) setModel(want);
  refreshAll();
  setSidebar(false);
  input.focus();
}

async function deleteConversation(id) {
  if (controller) return;
  const c = conversations.find(x => x.id === id);
  if (!c) return;
  const n = c.messages.length;
  const ok = await confirmDialog({
    title: "Delete this chat?",
    message: `"${c.title}" will be removed from this browser. This can't be undone.`,
    detail: `${n} message${n === 1 ? "" : "s"} · last used ${new Date(c.updated).toLocaleString()}`,
    confirmText: "Delete chat",
  });
  if (!ok || controller) return;
  conversations = conversations.filter(x => x.id !== id);
  if (currentId === id) currentId = null;
  save();
  refreshAll();
}

// Empties the current chat but keeps it (title, place in the sidebar) for a fresh start.
async function clearConversation() {
  const c = current();
  if (controller || !c || !c.messages.length) return;
  const n = c.messages.length;
  const ok = await confirmDialog({
    title: "Clear this chat?",
    message: `All messages in "${c.title}" will be removed. The chat itself stays in the sidebar. This can't be undone.`,
    detail: `${n} message${n === 1 ? "" : "s"} will be removed · export it first if you want a copy.`,
    confirmText: "Clear messages",
    iconName: "eraser",
  });
  if (!ok || controller || current() !== c) return;
  suggestCtl?.abort();
  c.messages = [];
  c.updated = Date.now();
  save();
  refreshAll();
  input.focus();
  toast(`Cleared ${n} message${n === 1 ? "" : "s"}`);
}

async function deleteAllConversations() {
  if (controller || !conversations.length) return;
  const n = conversations.length;
  const messages = conversations.reduce((sum, c) => sum + c.messages.length, 0);
  const ok = await confirmDialog({
    title: `Delete all ${n} chat${n === 1 ? "" : "s"}?`,
    message: "Every saved conversation in this browser will be removed. This can't be undone.",
    detail: `${n} chat${n === 1 ? "" : "s"} · ${messages} message${messages === 1 ? "" : "s"}. Your theme, model and voice settings are kept.`,
    confirmText: "Delete all",
  });
  if (!ok || controller) return;
  conversations = [];
  currentId = null;
  searchEl.value = "";
  save();
  refreshAll();
  toast(`Deleted ${n} chat${n === 1 ? "" : "s"}`);
}

function newChat() {
  if (controller) return;
  currentId = null;
  save();
  refreshAll();
  setSidebar(false);
  input.focus();
}

function refreshAll() {
  renderSidebar();
  renderMessages();
  updateTitle();
}

/* ---------- Messages ---------- */

const scrollDown = () => { chatEl.scrollTop = chatEl.scrollHeight; };

function addMessage(role, text = "", attachments = []) {
  listEl.querySelector(".welcome")?.remove();
  const row = document.createElement("div");
  row.className = `msg ${role}`;
  if (role === "user") {
    if (attachments.length) row.appendChild(renderSentAttachments(attachments));
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    row.appendChild(bubble);
    listEl.appendChild(row);
    scrollDown();
    return bubble;
  }
  row.innerHTML = `
    <div class="avatar">${icon("spark")}</div>
    <div class="bubble">
      <div class="msg-meta"><span class="name">Assistant</span><span class="model-tag" hidden></span><span class="think-status"></span><span class="token-tag" hidden></span></div>
      <details class="thinking" hidden><summary>Reasoning</summary><div class="body"></div></details>
      <div class="content"></div>
      <div class="msg-actions" hidden>
        <button type="button" class="copy-answer">${icon("copy")}<span>Copy</span></button>
        <button type="button" class="speak" aria-pressed="false" ${TTS_SUPPORTED ? "" : "hidden"}>${icon("speaker")}<span>Read aloud</span></button>
        <button type="button" class="regen" hidden>${icon("refresh")}<span>Regenerate</span></button>
      </div>
    </div>`;
  row.querySelector(".regen").addEventListener("click", regenerate);
  const speakBtn = row.querySelector(".speak");
  speakBtn.addEventListener("click", () => toggleSpeak(speakBtn, row.querySelector(".content")));
  listEl.appendChild(row);
  scrollDown();
  return row.querySelector(".bubble");
}

// Show the copy-answer action once a reply is complete.
function enableActions(bubble, text) {
  const actions = bubble.querySelector(".msg-actions");
  const btn = actions.querySelector(".copy-answer");
  actions.hidden = false;
  btn.onclick = () => copyWithFeedback(btn, text);
}

/* ---------- Read aloud ----------
   Uses the browser's speech synthesis, limited to voices installed on this computer
   (localService), so reply text isn't sent to an online voice service. */

const TTS_SUPPORTED = "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
let speakingBtn = null, speakToken = 0;

const VOICE_KEY = preference("ttsVoice");
const RATE_KEY = preference("ttsRate");
const RATE_MIN = 0.5, RATE_MAX = 2, RATE_STEP = 0.1;
function speechRate() {
  let r = 1;
  try { r = parseFloat(localStorage.getItem(RATE_KEY)) || 1; } catch {}
  return Math.min(RATE_MAX, Math.max(RATE_MIN, r));
}
const fmtRate = (r) => `${r.toFixed(1)}×`;
const offlineVoices = () => TTS_SUPPORTED ? speechSynthesis.getVoices().filter(v => v.localService) : [];
const savedVoiceURI = () => { try { return localStorage.getItem(VOICE_KEY) || ""; } catch { return ""; } };

function localVoice() {
  const voices = offlineVoices();
  const chosen = voices.find(v => v.voiceURI === savedVoiceURI());
  if (chosen) return chosen;
  const lang = (navigator.language || "en-US").toLowerCase(), base = lang.split("-")[0];
  return voices.find(v => v.lang.toLowerCase() === lang && v.default)
    || voices.find(v => v.lang.toLowerCase() === lang)
    || voices.find(v => v.lang.toLowerCase().startsWith(base))
    || voices.find(v => v.default) || voices[0] || null;
}

// The reply as plain text worth listening to: code blocks are mentioned, not read out.
function speakableText(contentEl) {
  const clone = contentEl.cloneNode(true);
  clone.querySelectorAll(".codeblock").forEach(cb => {
    const lang = cb.querySelector(".bar span")?.textContent || "";
    const p = document.createElement("p");
    p.textContent = `(There's a ${lang && lang !== "code" ? lang + " " : ""}code block here.)`;
    cb.replaceWith(p);
  });
  // A pause after each list item, without doubling punctuation that's already there.
  clone.querySelectorAll("li").forEach(li => { if (!/[.!?:;]\s*$/.test(li.textContent)) li.append("."); });
  clone.querySelectorAll("p, h1, h2, h3, h4, li, tr, blockquote").forEach(el => el.append("\n"));
  return clone.textContent.replace(/\*\[stopped\]\*/g, "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

// Short pieces: some browsers stop long utterances part-way, so speak sentence groups in turn.
function speechChunks(text, max = 220) {
  const sentences = text.match(/[^.!?\n]+[.!?]*[\s\n]*|\n+/g) || [text];
  const out = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ""; }
    if (s.length > max) { for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max).trim()); }
    else cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function setSpeakButton(btn, on) {
  if (!btn) return;
  btn.classList.toggle("speaking", on);
  btn.setAttribute("aria-pressed", String(on));
  btn.innerHTML = on ? `${icon("stop")}<span>Stop reading</span>` : `${icon("speaker")}<span>Read aloud</span>`;
}

function stopSpeaking() {
  if (!TTS_SUPPORTED) return;
  speakToken++;
  speechSynthesis.cancel();
  setSpeakButton(speakingBtn, false);
  speakingBtn = null;
}

function toggleSpeak(btn, contentEl) {
  if (speakingBtn === btn) { stopSpeaking(); return; }
  stopSpeaking();
  const voice = localVoice();
  if (!voice) {
    toast("No offline voice is installed. Add one in Windows Settings › Time & language › Speech.", true);
    return;
  }
  const parts = speechChunks(speakableText(contentEl));
  if (!parts.length) return;
  const token = ++speakToken;
  speakingBtn = btn;
  setSpeakButton(btn, true);
  let i = 0;
  const next = () => {
    if (token !== speakToken) return;          // stopped or replaced
    if (i >= parts.length) { setSpeakButton(btn, false); speakingBtn = null; return; }
    const u = new SpeechSynthesisUtterance(parts[i++]);
    u.voice = voice;
    u.lang = voice.lang;
    u.rate = speechRate();      // read each piece fresh, so a speed change applies straight away
    u.onend = next;
    u.onerror = (e) => { if (e.error !== "interrupted" && e.error !== "canceled") next(); };
    speechSynthesis.speak(u);
  };
  next();
}

/* Voice picker (top bar). "Automatic" picks the best offline voice for the page language. */

// "Microsoft David - English (United States)" -> { name: "David", detail: "English (United States)" }
function voiceLabel(v) {
  const [name, ...rest] = v.name.split(" - ");
  return { name: name.replace(/^(Microsoft|Google|Apple)\s+/i, "").trim() || v.name, detail: rest.join(" - ") || v.lang };
}

function renderVoiceMenu() {
  const voices = offlineVoices();
  const picker = $("voicePicker");
  picker.hidden = !voices.length;
  if (!voices.length) return;
  const saved = voices.some(v => v.voiceURI === savedVoiceURI()) ? savedVoiceURI() : "";
  const auto = localVoice();
  const autoName = auto ? voiceLabel(auto).name : "none";
  const option = (value, name, sub, i) => `
    <div class="model-option" role="option" id="voice-opt-${i}" data-value="${escapeHtml(value)}" aria-selected="${value === saved}">
      <span class="opt-main"><span class="opt-name voice-name">${escapeHtml(name)}</span><span class="opt-sub">${escapeHtml(sub)}</span></span>
      <svg class="icon check"><use href="#i-check"/></svg>
    </div>`;
  const rate = speechRate();
  $("voiceMenu").innerHTML = `<div class="menu-head">Read-aloud voice</div>` +
    option("", "Automatic", `Best match for your language (now ${autoName})`, 0) +
    voices.map((v, i) => { const l = voiceLabel(v); return option(v.voiceURI, l.name, l.detail + (v.default ? " · system default" : ""), i + 1); }).join("") +
    `<div class="speed">
      <div class="speed-head">
        <label for="rateSlider">Speed</label>
        <span class="speed-val" id="rateVal">${fmtRate(rate)}</span>
        <button type="button" class="speed-reset" id="rateReset" ${rate === 1 ? "hidden" : ""}>Reset</button>
      </div>
      <input type="range" id="rateSlider" min="${RATE_MIN}" max="${RATE_MAX}" step="${RATE_STEP}" value="${rate}" aria-valuetext="${fmtRate(rate)}">
      <div class="speed-scale"><span>${fmtRate(RATE_MIN)}</span><span class="mid" style="left:${((1 - RATE_MIN) / (RATE_MAX - RATE_MIN)) * 100}%">Normal</span><span class="end">${fmtRate(RATE_MAX)}</span></div>
    </div>` +
    `<div class="menu-foot">Voices installed on this computer. Text never leaves it.</div>`;
  const slider = $("rateSlider");
  paintSlider(slider);
  slider.addEventListener("input", () => setRate(parseFloat(slider.value), false));
  slider.addEventListener("change", () => playSample());    // on release / after a key press
  $("rateReset").addEventListener("click", () => { setRate(1, true); playSample(); slider.focus(); });
  updateVoiceButtonTitle();
}

function updateVoiceButtonTitle() {
  const saved = offlineVoices().some(v => v.voiceURI === savedVoiceURI());
  const v = localVoice();
  const name = v ? voiceLabel(v).name : "none";
  $("voiceBtn").title = `Read-aloud voice: ${saved ? name : "Automatic (" + name + ")"} · ${fmtRate(speechRate())}`;
}

// Fill the slider track up to the thumb (WebKit has no native "filled" part).
function paintSlider(slider) {
  const pct = ((slider.value - slider.min) / (slider.max - slider.min)) * 100;
  slider.style.setProperty("--fill", pct + "%");
}

function setRate(rate, updateSlider) {
  rate = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, rate)) * 10) / 10;
  try { if (rate === 1) localStorage.removeItem(RATE_KEY); else localStorage.setItem(RATE_KEY, String(rate)); } catch {}
  const slider = $("rateSlider");
  if (slider) {
    if (updateSlider) slider.value = rate;
    slider.setAttribute("aria-valuetext", fmtRate(rate));
    paintSlider(slider);
  }
  if ($("rateVal")) $("rateVal").textContent = fmtRate(rate);
  if ($("rateReset")) $("rateReset").hidden = rate === 1;
  updateVoiceButtonTitle();
}

// A short sample in the chosen voice and speed (skipped while a reply is being read,
// since that reading picks up the new speed by itself).
function playSample() {
  if (speakingBtn) return;
  speechSynthesis.cancel();
  const v = localVoice();
  if (!v) return;
  const u = new SpeechSynthesisUtterance(`Hi, I'm ${voiceLabel(v).name}. This is how replies will sound.`);
  u.voice = v;
  u.lang = v.lang;
  u.rate = speechRate();
  speechSynthesis.speak(u);
}

function chooseVoice(uri) {
  try { if (uri) localStorage.setItem(VOICE_KEY, uri); else localStorage.removeItem(VOICE_KEY); } catch {}
  renderVoiceMenu();
  stopSpeaking();
  playSample();
}

if (TTS_SUPPORTED) {
  speechSynthesis.getVoices();                               // start loading the voice list
  speechSynthesis.addEventListener?.("voiceschanged", renderVoiceMenu);
  window.addEventListener("beforeunload", () => speechSynthesis.cancel());
}

/* ---------- Suggested next messages ----------
   After each reply a small, fast model predicts three things the user is likely to
   ask next. They appear as chips under the newest reply (click to send, pencil to
   edit first), the top one is shown in the empty message box (Tab fills it in and
   cycles), and Alt+1/2/3 sends one directly. Stored on the reply, so they survive
   reloads. */

let suggestOn = (() => { try { return localStorage.getItem(preference("suggestions")) !== "0"; } catch { return true; } })();
let suggestCtl = null;            // AbortController for the pending suggestions request
const DEFAULT_PLACEHOLDER = "Write a message";

function currentSuggestions() {
  const last = current()?.messages.at(-1);
  return suggestOn && !controller && last?.role === "assistant" && Array.isArray(last.suggestions) ? last.suggestions : [];
}

function updatePlaceholder() {
  if (recorder || micBtn.classList.contains("transcribing")) return;   // the mic owns the placeholder then
  const s = currentSuggestions();
  input.placeholder = s.length ? `${s[0]}   (Tab to use)` : DEFAULT_PLACEHOLDER;
}

function clearSuggestionsUI() {
  listEl.querySelectorAll(".suggest-row").forEach(r => r.remove());
  updatePlaceholder();
}

// state: "loading" or an array of suggestions
function renderSuggestions(state) {
  listEl.querySelectorAll(".suggest-row").forEach(r => r.remove());
  const replies = listEl.querySelectorAll(".msg.assistant");
  const bubble = replies[replies.length - 1]?.querySelector(".bubble");
  if (!suggestOn || !bubble || (Array.isArray(state) && !state.length)) { updatePlaceholder(); return; }
  const row = document.createElement("div");
  row.className = "suggest-row";
  row.setAttribute("aria-label", "Suggested next messages");
  row.innerHTML = `<div class="suggest-label">${icon("bulb")}<span>Suggested next</span>
    ${state === "loading" ? "" : `<span class="hint">Tab fills · Alt+1–3 sends</span>`}</div><div class="suggest-list"></div>`;
  const list = row.querySelector(".suggest-list");
  if (state === "loading") {
    list.setAttribute("aria-busy", "true");
    [170, 210, 150].forEach(w => { const s = document.createElement("div"); s.className = "suggest-skel"; s.style.width = w + "px"; list.appendChild(s); });
  } else {
    state.forEach((text, i) => {
      const chip = document.createElement("div");
      chip.className = "suggest-chip";
      chip.innerHTML = `<button type="button" class="go" title="Send this"><span class="num">${i + 1}</span><span class="t"></span></button>
        <button type="button" class="edit" title="Edit before sending" aria-label="Edit before sending">${icon("pencil")}</button>`;
      chip.querySelector(".t").textContent = text;
      chip.querySelector(".go").addEventListener("click", () => useSuggestion(text, true));
      chip.querySelector(".edit").addEventListener("click", () => useSuggestion(text, false));
      list.appendChild(chip);
    });
  }
  bubble.appendChild(row);
  const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 160;
  if (nearBottom) scrollDown();
  updatePlaceholder();
}

function useSuggestion(text, sendNow) {
  if (controller) return;
  input.value = text;
  onInputChange();
  if (sendNow) send();
  else { input.focus(); input.setSelectionRange(text.length, text.length); }
}

async function requestSuggestions(conv) {
  const last = conv?.messages.at(-1);
  if (!suggestOn || !last || last.role !== "assistant") return;
  suggestCtl?.abort();
  const ctl = suggestCtl = new AbortController();
  if (conv === current()) renderSuggestions("loading");
  try {
    // Text only: images are summarised as a count so the request stays small.
    const messages = conv.messages.map(m => {
      const api = toApiMessage(m);
      const out = { role: api.role, content: api.content };
      if (api.images?.length) out.image_count = api.images.length;
      return out;
    });
    const res = await fetch(ROOT + "/api/suggest", {
      method: "POST", headers: jsonHeaders,
      body: JSON.stringify({ model: selectedModel, messages }), signal: ctl.signal,
    });
    const data = await res.json().catch(() => ({}));
    const list = Array.isArray(data.suggestions) ? data.suggestions.slice(0, 3) : [];
    if (list.length) { last.suggestions = list; save(); }
    if (conv === current() && current().messages.at(-1) === last && !controller) renderSuggestions(list);
  } catch (err) {
    if (err.name !== "AbortError" && conv === current()) clearSuggestionsUI();
  } finally {
    if (suggestCtl === ctl) suggestCtl = null;
  }
}

function setSuggestOn(on) {
  suggestOn = on;
  try { localStorage.setItem(preference("suggestions"), on ? "1" : "0"); } catch {}
  const btn = $("suggestBtn");
  btn.setAttribute("aria-pressed", String(on));
  btn.title = `Suggested next messages: ${on ? "on" : "off"}`;
  if (!on) { suggestCtl?.abort(); clearSuggestionsUI(); return; }
  const last = current()?.messages.at(-1);
  if (last?.role === "assistant") {
    if (last.suggestions?.length) renderSuggestions(last.suggestions);
    else requestSuggestions(current());
  }
}

// Only the newest reply can be regenerated, and not while a reply is being written.
function updateRegenerate() {
  const replies = listEl.querySelectorAll(".msg.assistant");
  replies.forEach(r => { const b = r.querySelector(".regen"); if (b) b.hidden = true; });
  const conv = current();
  if (!conv || controller || conv.messages.at(-1)?.role !== "assistant" || !replies.length) return;
  const last = replies[replies.length - 1].querySelector(".regen");
  if (last) last.hidden = false;
}

function setModelTag(bubble, model) {
  const tag = bubble.querySelector(".model-tag");
  tag.textContent = model || "";
  tag.hidden = !model;
}

function setThinking(bubble, thinking) {
  if (!thinking) return;
  const box = bubble.querySelector("details.thinking");
  box.dataset.has = "1";
  box.hidden = !showThinking.checked;
  box.querySelector(".body").textContent = thinking;
}

// "Thought for 4.2s" label shown once thinking has finished.
function setThoughtFor(bubble, seconds) {
  const el = bubble.querySelector(".think-status");
  el.textContent = (typeof seconds === "number" && seconds > 0) ? `Thought for ${seconds.toFixed(1)}s` : "";
}

// Spinning wheel with a live seconds counter while the model is thinking.
// Returns stop(), which freezes the timer and returns elapsed seconds.
function startThinkingTimer(bubble, label = "Thinking…") {
  const el = bubble.querySelector(".think-status");
  el.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(label)} <span class="secs">0.0s</span></span>`;
  const secsEl = el.querySelector(".secs");
  const t0 = performance.now();
  const tick = setInterval(() => { secsEl.textContent = ((performance.now() - t0) / 1000).toFixed(1) + "s"; }, 100);
  let result = null;
  return () => {
    if (result === null) {
      clearInterval(tick);
      result = (performance.now() - t0) / 1000;
      setThoughtFor(bubble, result);
    }
    return result;
  };
}

const SUGGESTIONS = [
  ["Explain a concept", "How does HTTPS keep my data safe?"],
  ["Write some code", "Write a Python function that checks if a string is a palindrome."],
  ["Help me write", "Draft a short, polite email asking for a meeting next week."],
  ["Brainstorm", "Give me five ideas for a weekend side project."],
];

function renderWelcome() {
  const ready = modelState === "ready";
  const heading = { loading: "Connecting to Ollama", offline: "Connect to Ollama", empty: "Install a model to get started", ready: "Start a conversation" }[modelState];
  const description = {
    loading: "Checking for installed models.",
    offline: "Start Ollama on this computer, then check the connection again.",
    empty: "Download a model to chat locally.",
    ready: `Choose a starting prompt or write your own. Current model: <strong class="welcome-model">${escapeHtml(selectedModel)}</strong>.`,
  }[modelState];
  listEl.innerHTML = `
    <div class="welcome">
      <div class="avatar" aria-hidden="true">${icon("spark")}</div>
      <h2>${heading}</h2>
      <p>${description}</p>
      ${ready ? `<div class="suggestions">${SUGGESTIONS.map(([t, p]) =>
        `<button type="button" class="suggestion" data-prompt="${escapeHtml(p)}">${escapeHtml(t)}<small>${escapeHtml(p)}</small></button>`).join("")}
      </div>` : modelState === "empty" ? '<button class="button primary welcome-install" type="button">Install model</button>' : modelState === "offline" ? '<button class="button secondary welcome-reconnect" type="button">Check connection</button>' : ""}
    </div>`;
  listEl.querySelector(".welcome-install")?.addEventListener("click", () => $("installModelBtn").click());
  listEl.querySelector(".welcome-reconnect")?.addEventListener("click", loadModels);
  listEl.querySelectorAll(".suggestion").forEach(b => b.addEventListener("click", () => {
    input.value = b.dataset.prompt;
    onInputChange();
    send();
  }));
}

function renderMessages() {
  stopSpeaking();             // the reply being read is about to be redrawn or closed
  listEl.innerHTML = "";
  const c = current();
  if (!c || !c.messages.length) { renderWelcome(); updateRegenerate(); updatePlaceholder(); return; }
  for (const m of c.messages) {
    if (m.role === "user") addMessage("user", m.content, m.attachments || []);
    else {
      const bubble = addMessage("assistant");
      setModelTag(bubble, m.model);
      setThoughtFor(bubble, m.thinkSeconds);
      setTokenTag(bubble, m);
      setThinking(bubble, m.thinking);
      renderMarkdown(bubble.querySelector(".content"), m.content, { previews: true });
      enableActions(bubble, m.content);
    }
  }
  updateRegenerate();
  const last = c.messages.at(-1);
  if (suggestOn && last?.role === "assistant" && last.suggestions?.length) renderSuggestions(last.suggestions);
  else updatePlaceholder();
  scrollDown();
}

/* ---------- Composer ---------- */

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 220) + "px";
}

function updateActionButton() {
  const busy = !!controller;
  const loading = pendingAttachments.some(a => a.status === "loading");
  const ready = pendingAttachments.some(a => a.status === "ready");
  actionBtn.disabled = !busy && (modelState !== "ready" || loading || (!input.value.trim() && !ready));
  const label = busy ? "Stop generating" : "Send message";
  actionBtn.title = label;
  actionBtn.setAttribute("aria-label", label);
  $("actionText").textContent = busy ? "Stop" : "Send";
}

function onInputChange() { autosize(); updateActionButton(); }

function setBusy(busy) {
  chatRoot.classList.toggle("busy", busy);
  updateActionButton();
  updateTitle();
  updateRegenerate();
  updatePlaceholder();
}

/* ---------- Attachments ---------- */
// pendingAttachments: files picked for the next message.
//   image: {id, kind:"image", name, size, status, data (base64 JPEG/PNG), mime}
//   doc:   {id, kind:"doc",   name, size, status, text, chars, truncated, pages}
// status: "loading" | "ready" | "error" (with .error message)

const MAX_ATTACHMENTS = 6;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1280;     // images are scaled down to this before sending/storing
let pendingAttachments = [];
const attachListEl = $("attachList");

const formatBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const isImageFile = (f) => f.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name);

function docSummary(a) {
  const parts = [];
  if (a.pages) parts.push(`${a.pages} page${a.pages === 1 ? "" : "s"}`);
  parts.push(`${(a.chars || a.text.length).toLocaleString()} characters`);
  if (a.truncated) parts.push("first 60,000 used");
  return parts.join(" · ");
}

function chipHtml(a, removable) {
  const visual = a.kind === "image" && a.data
    ? `<img class="thumb" alt="" src="data:${a.mime || "image/jpeg"};base64,${a.data}">`
    : `<span class="file-ico">${icon("file")}</span>`;
  let sub;
  if (a.status === "loading") sub = `<span class="spinner" aria-hidden="true"></span> Reading…`;
  else if (a.status === "error") sub = escapeHtml(a.error);
  else sub = a.kind === "image" ? `Image · ${escapeHtml(formatBytes(a.size))}` : escapeHtml(docSummary(a));
  return `${visual}<span class="meta"><span class="n">${escapeHtml(a.name)}</span><span class="s">${sub}</span></span>` +
    (removable ? `<button type="button" class="remove" title="Remove" aria-label="Remove ${escapeHtml(a.name)}">${icon("x")}</button>` : "");
}

function renderPendingAttachments() {
  attachListEl.innerHTML = "";
  attachListEl.hidden = !pendingAttachments.length;
  for (const a of pendingAttachments) {
    const chip = document.createElement("div");
    chip.className = "chip" + (a.status === "error" ? " error-chip" : "");
    chip.title = a.status === "error" ? a.error : a.name;
    chip.innerHTML = chipHtml(a, true);
    chip.querySelector(".remove").addEventListener("click", () => {
      pendingAttachments = pendingAttachments.filter(x => x !== a);
      renderPendingAttachments();
      input.focus();
    });
    attachListEl.appendChild(chip);
  }
  updateActionButton();
}

// Attachments shown above a sent message.
function renderSentAttachments(attachments) {
  const box = document.createElement("div");
  box.className = "msg-attachments";
  for (const a of attachments) {
    if (a.kind === "image" && a.data) {
      const img = document.createElement("img");
      img.className = "shot";
      img.alt = a.name;
      img.title = a.name;
      img.src = `data:${a.mime || "image/jpeg"};base64,${a.data}`;
      img.addEventListener("click", () => openLightbox(img.src));
      box.appendChild(img);
    } else {
      const chip = document.createElement("div");
      chip.className = "chip";
      chip.title = a.name;
      chip.innerHTML = chipHtml({ ...a, status: "ready" }, false);
      box.appendChild(chip);
    }
  }
  return box;
}

function openLightbox(src) {
  const lb = document.createElement("div");
  lb.className = "lightbox";
  lb.innerHTML = `<img alt="">`;
  lb.querySelector("img").src = src;
  const close = () => { lb.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  lb.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  chatRoot.appendChild(lb);
}

// Scale an image down and return base64 data (no "data:" prefix) for Ollama.
function readImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale)), h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";                // transparent areas become white in JPEG
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
      resolve({ data: dataUrl.split(",")[1], mime: "image/jpeg", size: Math.round(dataUrl.length * 0.75) });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read this image")); };
    img.src = url;
  });
}

async function readDocument(file) {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(ROOT + "/api/extract", { method: "POST", headers: csrfHeaders, body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server returned ${res.status}`);
  return data;
}

async function addFiles(files) {
  if (controller) return;
  for (const file of files) {
    if (pendingAttachments.length >= MAX_ATTACHMENTS) { toast(`You can attach up to ${MAX_ATTACHMENTS} files per message.`, true); break; }
    const a = { id: newId(), kind: isImageFile(file) ? "image" : "doc", name: file.name || "pasted-image.png", size: file.size, status: "loading" };
    pendingAttachments.push(a);
    renderPendingAttachments();
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error(`Larger than ${formatBytes(MAX_FILE_BYTES)}`);
      if (a.kind === "image") Object.assign(a, await readImage(file));
      else {
        const d = await readDocument(file);
        Object.assign(a, { text: d.text, chars: d.chars, truncated: d.truncated, pages: d.pages });
      }
      a.status = "ready";
      const info = installedModels.find(m => m.name === selectedModel);
      if (a.kind === "image" && info && !info.vision) {
        const vision = installedModels.filter(m => m.vision).map(m => m.name);
        toast(vision.length
          ? `${selectedModel} can't read images. Switch to ${vision.join(" or ")} before sending.`
          : `${selectedModel} can't read images, and no installed model can. Install a vision model, e.g. "ollama pull gemma3:4b".`, true);
      }
    } catch (err) {
      a.status = "error";
      a.error = err.message;
    }
    if (pendingAttachments.includes(a)) renderPendingAttachments();
  }
  input.focus();
}

// What the model receives for a message: document text goes before the user's words,
// images travel separately.
function toApiMessage(m) {
  const msg = { role: m.role, content: m.content };
  if (m.role === "user" && m.attachments?.length) {
    const docs = m.attachments.filter(a => a.kind === "doc" && a.text);
    if (docs.length) {
      msg.content = docs.map(d => `<document name="${d.name}">\n${d.text}\n</document>`).join("\n\n") + "\n\n" + m.content;
    }
    const images = m.attachments.filter(a => a.kind === "image" && a.data).map(a => a.data);
    if (images.length) msg.images = images;
  }
  return msg;
}

/* ---------- Send + stream ---------- */

async function send() {
  if (controller || modelState !== "ready") return;
  if (pendingAttachments.some(a => a.status === "loading")) return;
  const attachments = pendingAttachments.filter(a => a.status === "ready")
    .map(({ id, status, error, ...keep }) => keep);
  let text = input.value.trim();
  if (!text && !attachments.length) return;
  // A sensible default question when only files are attached.
  if (!text) text = attachments.every(a => a.kind === "image") ? "What's in this image?" : "Please summarise the attached document.";
  suggestCtl?.abort();
  clearSuggestionsUI();
  input.value = "";
  pendingAttachments = [];
  renderPendingAttachments();
  onInputChange();

  // Start a new conversation on the first message.
  let conv = current();
  if (!conv) {
    conv = { id: newId(), title: makeTitle(text), created: Date.now(), updated: Date.now(), messages: [] };
    conversations.push(conv);
    currentId = conv.id;
  }
  const userMsg = { role: "user", content: text };
  if (attachments.length) userMsg.attachments = attachments;
  conv.messages.push(userMsg);
  conv.updated = Date.now();
  renderSidebar();
  updateTitle();
  addMessage("user", text, attachments);
  await streamReply(conv);
}

// Replace the newest reply with a fresh one for the same question.
async function regenerate() {
  const conv = current();
  if (!conv || controller || conv.messages.at(-1)?.role !== "assistant") return;
  stopSpeaking();
  suggestCtl?.abort();
  clearSuggestionsUI();
  const previous = conv.messages.pop();
  const replies = listEl.querySelectorAll(".msg.assistant");
  replies[replies.length - 1]?.remove();
  await streamReply(conv, previous);
}

// Stream a reply to the conversation's last user message.
// If it fails and `previous` is given (regenerate), the old reply is put back.
async function streamReply(conv, previous = null) {
  const model = selectedModel;
  conv.model = model;
  const bubble = addMessage("assistant");
  setModelTag(bubble, model);
  const contentEl = bubble.querySelector(".content");
  // Reasoning models think first; others just need a moment to load and start.
  const reasons = installedModels.find(m => m.name === model)?.thinking ?? true;
  const stopThinking = startThinkingTimer(bubble, reasons ? "Thinking…" : "Generating…");
  let thinkSeconds = 0;

  let answer = "", thinking = "", pending = false, failure = null, usage = null, finished = false;
  const repaint = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
      setThinking(bubble, thinking);
      renderMarkdown(contentEl, answer, { previews: finished });
      if (nearBottom) scrollDown();
    });
  };

  controller = new AbortController();
  setBusy(true);
  try {
    const res = await fetch(ROOT + "/api/chat", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ model, messages: conv.messages.map(toApiMessage) }),
      signal: controller.signal,
    });
    for await (const ev of readEvents(res)) {
      if (ev.type === "thinking") thinking += ev.text;
      else if (ev.type === "content") {
        if (!answer) { thinkSeconds = stopThinking(); contentEl.classList.add("cursor"); }
        answer += ev.text;
      } else if (ev.type === "done") {
        usage = ev.usage || null;
        if (ev.cut_off) answer += "\n\n*[The reply was cut off because the model ran out of memory for this chat. Ask it to continue, or start a new chat.]*";
      } else if (ev.type === "error") throw new Error(ev.text);
      repaint();
    }
  } catch (err) {
    failure = err.name === "AbortError" ? "stopped" : err.message;
    // Stopping a regenerate before it wrote anything keeps the earlier reply instead.
    if (err.name === "AbortError") { if (answer.trim() || !previous) answer += "\n\n*[stopped]*"; }
    else if (previous) { /* reported after the earlier reply is restored */ }
    else {
      const p = document.createElement("div");
      p.className = "error";
      p.textContent = /not installed|not reachable|can't read images|too large|never got to the answer|without writing an answer/i.test(err.message) ? err.message : `${err.message}. Is Ollama running?`;
      requestAnimationFrame(() => contentEl.after(p));
    }
  } finally {
    controller = null;
    setBusy(false);
    if (!thinkSeconds) thinkSeconds = stopThinking();   // stopped or failed while still thinking
    // "Thought for Xs" only makes sense if the model actually reasoned.
    if (!thinking) { thinkSeconds = 0; setThoughtFor(bubble, 0); }
    finished = true;            // the final repaint adds live previews to SVG/HTML blocks
    repaint();
    requestAnimationFrame(() => contentEl.classList.remove("cursor"));
    if (answer.trim()) {
      const reply = { role: "assistant", content: answer, thinking, thinkSeconds, model };
      if (usage) reply.usage = usage;
      conv.messages.push(reply);
      setTokenTag(bubble, reply);
      enableActions(bubble, answer);
      if (failure !== "stopped") setTimeout(() => requestSuggestions(conv), 0);   // after the reply is saved
    } else if (previous) {
      // Regenerate stopped or failed before writing anything: keep the earlier reply.
      conv.messages.push(previous);
      renderMessages();
      if (failure && failure !== "stopped") toast(`Couldn't regenerate: ${failure}`, true);
    } else {
      const unanswered = conv.messages.pop();   // drop the unanswered user turn
      if (!conv.messages.length) { conversations = conversations.filter(c => c !== conv); currentId = null; }
      // Put the message and its files back in the box so it can be retried (e.g. with another model).
      if (failure && failure !== "stopped" && unanswered?.role === "user" && !input.value.trim() && !pendingAttachments.length) {
        input.value = unanswered.content;
        pendingAttachments = (unanswered.attachments || []).map(a => ({ ...a, id: newId(), status: "ready" }));
        renderPendingAttachments();
        onInputChange();
      }
    }
    conv.updated = Date.now();
    save();
    renderSidebar();
    updateTitle();
    updateRegenerate();
    input.focus();
  }
}

/* ---------- Model picker ---------- */

// The model a chat last used. Chats saved before models were recorded all used the default.
const chatModel = (conv) => conv ? (conv.model || DEFAULT_MODEL) : null;

const formatSize = (bytes) => bytes ? (bytes / 1e9).toFixed(1) + " GB" : "";

const modelDetails = (m) => [m.parameters, formatSize(m.size)].filter(Boolean).join(" · ");

function setModel(name) {
  selectedModel = name;
  $("modelName").textContent = name;
  const info = installedModels.find(m => m.name === name);
  if (info) {
    const caps = [info.thinking ? "reasoning" : "", info.vision ? "reads images" : ""].filter(Boolean).join(", ");
    modelBtn.title = `${name} · ${modelDetails(info)}${caps ? " · " + caps : ""}`;
  }
  try { localStorage.setItem(preference("model"), name); } catch {}
  const w = listEl.querySelector(".welcome-model");
  if (w) w.textContent = name;
  modelMenu.querySelectorAll(".model-option").forEach(o => o.setAttribute("aria-selected", String(o.dataset.value === name)));
}

/* A themed drop-down list (used by the model and voice pickers).
   Options are `.model-option` elements with data-value; handles mouse,
   arrow keys, Home/End, Enter/Space, Escape/Tab and clicking outside. */
function createMenu({ wrap, button, menu, getSelected, onPick, canOpen = () => true }) {
  let focused = -1;
  const options = () => [...menu.querySelectorAll(".model-option")];
  const focus = (i) => {
    const opts = options();
    if (!opts.length) return;
    focused = (i + opts.length) % opts.length;
    opts.forEach((o, j) => o.classList.toggle("focused", j === focused));
    opts[focused].scrollIntoView({ block: "nearest" });
    menu.setAttribute("aria-activedescendant", opts[focused].id);
  };
  const open = () => {
    if (button.disabled || !canOpen()) return;
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    focus(Math.max(0, options().findIndex(o => o.dataset.value === getSelected())));
    menu.focus();
  };
  const close = (returnFocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (returnFocus) button.focus();
  };
  const pick = (opt) => { if (opt) onPick(opt.dataset.value); close(true); };
  button.addEventListener("click", () => menu.hidden ? open() : close());
  button.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); open(); }
  });
  menu.addEventListener("keydown", (e) => {
    // Controls inside the menu (e.g. the speed slider) keep their own keys, except Escape.
    if (e.target.closest("input, button") && e.key !== "Escape") return;
    if (e.key === "ArrowDown") { e.preventDefault(); focus(focused + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focus(focused - 1); }
    else if (e.key === "Home") { e.preventDefault(); focus(0); }
    else if (e.key === "End") { e.preventDefault(); focus(options().length - 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(options()[focused]); }
    else if (e.key === "Escape" || e.key === "Tab") { close(e.key === "Escape"); }
  });
  menu.addEventListener("click", (e) => {
    const opt = e.target.closest(".model-option");
    if (opt) pick(opt);          // clicks on other parts of the menu leave it open
  });
  menu.addEventListener("mousemove", (e) => {
    const o = e.target.closest(".model-option");
    if (o) focus(options().indexOf(o));
  });
  document.addEventListener("mousedown", (e) => { if (!wrap.contains(e.target)) close(); });
  return { open, close };
}

function renderModelMenu() {
  modelMenu.innerHTML = `<div class="menu-head">Choose a model</div>` + installedModels.map((m, i) => `
    <div class="model-option" role="option" id="model-opt-${i}" data-value="${escapeHtml(m.name)}" aria-selected="${m.name === selectedModel}">
      <span class="opt-main">
        <span class="opt-name">${escapeHtml(m.name)}</span>
        <span class="opt-sub">${escapeHtml(modelDetails(m))}
          ${m.thinking ? `<span class="badge-cap">Reasoning</span>` : ""}
          ${m.vision ? `<span class="badge-cap">Vision</span>` : ""}
        </span>
      </span>
      <svg class="icon check"><use href="#i-check"/></svg>
    </div>`).join("");
}

const modelMenuCtl = createMenu({
  wrap: $("modelPicker"), button: modelBtn, menu: modelMenu,
  getSelected: () => selectedModel, onPick: setModel, canOpen: () => !controller,
});
const closeModelMenu = modelMenuCtl.close;

createMenu({
  wrap: $("voicePicker"), button: $("voiceBtn"), menu: $("voiceMenu"),
  getSelected: () => (offlineVoices().some(v => v.voiceURI === savedVoiceURI()) ? savedVoiceURI() : ""),
  onPick: chooseVoice,
});
renderVoiceMenu();

function setModelUnavailable(message) {
  modelState = message === "Ollama not reachable" ? "offline" : "empty";
  installedModels = [];
  $("modelDot").className = $("dot").className = "dot bad";
  $("status").textContent = message;
  $("modelName").textContent = message === "Ollama not reachable" ? "Ollama offline" : "No models";
  modelBtn.disabled = true;
  modelMenu.innerHTML = "";
  if (listEl.querySelector(".welcome")) renderWelcome();
  updateActionButton();
}

async function loadModels() {
  try {
    const res = await fetch(ROOT + "/api/models");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Ollama not reachable");
    installedModels = data.models;
  } catch {
    setModelUnavailable("Ollama not reachable");
    return;
  }
  if (!installedModels.length) { setModelUnavailable("No chat models installed"); return; }
  modelState = "ready";
  modelBtn.disabled = false;
  // Prefer the open chat's model, then the last one picked, then the default, then the first installed.
  const names = installedModels.map(m => m.name);
  const wanted = [chatModel(current()), selectedModel, DEFAULT_MODEL].find(n => n && names.includes(n)) || names[0];
  selectedModel = wanted;
  renderModelMenu();
  setModel(wanted);
  $("modelDot").className = $("dot").className = "dot ok";
  $("status").textContent = `Ollama connected · ${names.length} model${names.length === 1 ? "" : "s"}`;
  if (listEl.querySelector(".welcome")) renderWelcome();
  updateActionButton();
}

const installDialog = $("installModelDialog");
const installForm = $("installModelForm");
const installName = $("installModelName");
const installSubmit = $("confirmModelInstall");
const installProgress = $("installModelProgress");
const installStatus = $("installModelStatus");

function installMessage(text, state = "") {
  installStatus.hidden = false;
  installStatus.dataset.state = state;
  installStatus.textContent = text;
}

$("installModelBtn").addEventListener("click", () => installDialog.showModal());
$("closeModelInstall").addEventListener("click", () => installDialog.close());

installForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (installSubmit.disabled) return;
  const model = installName.value.trim();
  if (!model) {
    installMessage("Enter an Ollama model name.", "error");
    return;
  }
  installSubmit.disabled = installName.disabled = true;
  installProgress.hidden = false;
  installProgress.removeAttribute("value");
  installMessage(`Requesting ${model} from Ollama…`);
  let installed = false;
  try {
    const response = await fetch(ROOT + "/api/models/pull", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ model }),
    });
    for await (const update of readEvents(response)) {
      if (update.error) throw new Error(update.error);
      if (update.status === "success") {
        installed = true;
        installProgress.max = installProgress.value = 1;
        installMessage(`Installed ${model}.`, "success");
      } else if (update.total > 0 && Number.isFinite(update.completed)) {
        const progress = Math.min(100, Math.round(update.completed * 100 / update.total));
        installProgress.max = 100;
        installProgress.value = progress;
        installMessage(`Downloading model layer · ${progress}%`);
      } else if (update.status) {
        installProgress.removeAttribute("value");
        installMessage(update.status);
      }
    }
    if (!installed) throw new Error("The download ended before Ollama confirmed the install.");
    await loadModels();
    if (!installDialog.open) toast(`Installed ${model}.`);
  } catch (error) {
    installProgress.hidden = true;
    installMessage(error.message, "error");
    if (!installDialog.open) toast(error.message, true);
  } finally {
    installSubmit.disabled = installName.disabled = false;
  }
});

/* ---------- Voice input ----------
   Records from the microphone in the browser, then the server turns the clip into
   text with Whisper running on this computer (no audio leaves the machine). */

const micBtn = $("micBtn"), recTimer = $("recTimer");
const MAX_RECORD_SECONDS = 120;
let recorder = null, recChunks = [], recStream = null, recStart = 0, recTick = null, recCancelled = false;

const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function setMicState(state) {   // "idle" | "recording" | "transcribing"
  micBtn.classList.toggle("recording", state === "recording");
  micBtn.classList.toggle("transcribing", state === "transcribing");
  micBtn.setAttribute("aria-pressed", String(state === "recording"));
  const label = state === "recording" ? "Stop recording" : state === "transcribing" ? "Transcribing…" : "Start voice input";
  micBtn.title = state === "recording" ? "Stop recording (Esc to cancel)" : label;
  micBtn.setAttribute("aria-label", label);
  recTimer.hidden = state !== "recording";
  if (state === "idle") updatePlaceholder();
  else input.placeholder = state === "recording" ? "Listening… click the mic again when you're done" : "Turning your speech into text…";
}

async function startRecording() {
  if (recorder || controller) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    toast("Voice input isn't supported in this browser.", true);
    return;
  }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    toast(err.name === "NotAllowedError"
      ? "Microphone access was blocked. Allow it in the browser's site settings, then try again."
      : err.name === "NotFoundError" ? "No microphone was found." : `Couldn't start the microphone: ${err.message}`, true);
    return;
  }
  const type = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find(t => MediaRecorder.isTypeSupported(t)) || "";
  recorder = new MediaRecorder(recStream, type ? { mimeType: type } : undefined);
  recChunks = [];
  recCancelled = false;
  recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  recorder.onstop = onRecordingStopped;
  recorder.start(250);
  recStart = performance.now();
  recTimer.textContent = "0:00";
  recTick = setInterval(() => {
    const s = (performance.now() - recStart) / 1000;
    recTimer.textContent = fmtClock(s);
    if (s >= MAX_RECORD_SECONDS) stopRecording();
  }, 250);
  setMicState("recording");
}

function stopRecording(cancel = false) {
  if (!recorder) return;
  recCancelled = cancel;
  clearInterval(recTick);
  if (recorder.state !== "inactive") recorder.stop();
  recStream?.getTracks().forEach(t => t.stop());
}

async function onRecordingStopped() {
  const blob = new Blob(recChunks, { type: recorder.mimeType || "audio/webm" });
  recorder = null; recStream = null; recChunks = [];
  if (recCancelled) { setMicState("idle"); return; }
  if ((performance.now() - recStart) < 600 || blob.size < 1000) {
    setMicState("idle");
    toast("That recording was too short. Click the mic, speak, then click it again.", true);
    return;
  }
  await transcribeAudio(blob);
}

// Convert any recorded clip to 16 kHz mono 16-bit WAV (what Whisper wants),
// so the server doesn't need an audio-decoding library.
async function toWav16k(blob) {
  const ctx = new AudioContext();
  let decoded;
  try { decoded = await ctx.decodeAudioData(await blob.arrayBuffer()); }
  finally { ctx.close(); }
  const rate = 16000;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

// Send a clip to the server and put the text into the message box.
async function transcribeAudio(blob) {
  setMicState("transcribing");
  const slow = setTimeout(() => toast("Preparing the speech model. The first time can take a minute while it downloads."), 4000);
  try {
    const form = new FormData();
    form.append("audio", await toWav16k(blob), "voice.wav");
    const res = await fetch(ROOT + "/api/transcribe", { method: "POST", headers: csrfHeaders, body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Server returned ${res.status}`);
    if (!data.text) { toast("No speech was recognised. Try speaking a little louder or closer to the mic.", true); return; }
    insertAtCursor(data.text);
    return data;
  } catch (err) {
    toast(`Voice input failed: ${err.message}`, true);
  } finally {
    clearTimeout(slow);
    document.querySelector(".toast:not(.error-toast)")?.remove();
    setMicState("idle");
    input.focus();
  }
}

function insertAtCursor(text) {
  const start = input.selectionStart ?? input.value.length, end = input.selectionEnd ?? input.value.length;
  const before = input.value.slice(0, start), after = input.value.slice(end);
  const pad = before && !/\s$/.test(before) ? " " : "";
  input.value = before + pad + text + (after && !/^\s/.test(after) ? " " : "") + after;
  const pos = (before + pad + text).length;
  input.setSelectionRange(pos, pos);
  onInputChange();
}

micBtn.addEventListener("click", () => recorder ? stopRecording() : startRecording());
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && recorder) { e.preventDefault(); stopRecording(true); } });

/* ---------- Theme ---------- */

const themeBtn = $("themeBtn");
const currentTheme = () => chatRoot.dataset.theme || "light";

function updateThemeButton() {
  const dark = currentTheme() === "dark";
  themeBtn.innerHTML = icon(dark ? "sun" : "moon");
  themeBtn.title = dark ? "Switch to light theme" : "Switch to dark theme";
  themeBtn.setAttribute("aria-label", themeBtn.title);
}

/* ---------- Wire up ---------- */

input.addEventListener("input", onInputChange);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return; }
  const s = currentSuggestions();
  if (!s.length) return;
  // Tab in an empty box (or one holding a suggestion) fills in the next suggestion.
  if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && (!input.value.trim() || s.includes(input.value))) {
    e.preventDefault();
    useSuggestion(s[(s.indexOf(input.value) + 1) % s.length], false);
  } else if (e.altKey && !e.ctrlKey && /^[1-9]$/.test(e.key) && s[+e.key - 1]) {
    e.preventDefault();
    useSuggestion(s[+e.key - 1], true);
  }
});
actionBtn.addEventListener("click", () => { if (controller) controller.abort(); else send(); });
$("newChat").addEventListener("click", newChat);
$("exportBtn").addEventListener("click", exportConversation);
$("clearBtn").addEventListener("click", clearConversation);
$("suggestBtn").addEventListener("click", () => setSuggestOn(!suggestOn));
$("tokenBtn").addEventListener("click", () => $("tokenPop").hidden ? openTokenPop() : closeTokenPop());
document.addEventListener("mousedown", (e) => { if (!$("tokenWrap").contains(e.target)) closeTokenPop(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("tokenPop").hidden) { closeTokenPop(); $("tokenBtn").focus(); } });
$("deleteAll").addEventListener("click", deleteAllConversations);
$("importBtn").addEventListener("click", () => $("importFile").click());
$("importFile").addEventListener("change", async (e) => {
  await importFiles([...e.target.files]);
  e.target.value = "";   // allow importing the same file again
  setSidebar(false);
});
$("attachBtn").addEventListener("click", () => $("attachFile").click());
$("attachFile").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";   // allow picking the same file again
  await addFiles(files);
});
// Paste images or files straight into the message box.
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files); }
});
// Drag and drop files anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
document.addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; chatRoot.classList.add("dragging"); } });
document.addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; chatRoot.classList.remove("dragging"); } });
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  chatRoot.classList.remove("dragging");
  addFiles([...e.dataTransfer.files]);
});
sidebarButton.addEventListener("click", () => setSidebar(!chatRoot.classList.contains("side-open")));
$("scrim").addEventListener("click", () => setSidebar(false, true));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && chatRoot.classList.contains("side-open") && !installDialog.open) {
    setSidebar(false, true);
  }
});
searchEl.addEventListener("input", renderSidebar);
searchEl.addEventListener("keydown", (e) => { if (e.key === "Escape") { searchEl.value = ""; renderSidebar(); } });

try { showThinking.checked = localStorage.getItem(preference("showThinking")) === "1"; } catch {}
showThinking.addEventListener("change", () => {
  try { localStorage.setItem(preference("showThinking"), showThinking.checked ? "1" : "0"); } catch {}
  document.querySelectorAll("details.thinking").forEach(d => d.hidden = !showThinking.checked || !d.dataset.has);
});

themeBtn.addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  chatRoot.dataset.theme = next;
  try { localStorage.setItem(preference("theme"), next); } catch {}
  updateThemeButton();
});
try { if (localStorage.getItem(preference("theme")) === "dark") chatRoot.dataset.theme = "dark"; } catch {}

/* ---------- Start up ---------- */

updateThemeButton();
$("suggestBtn").setAttribute("aria-pressed", String(suggestOn));
$("suggestBtn").title = `Suggested next messages: ${suggestOn ? "on" : "off"}`;
load();
refreshAll();
updateActionButton();

loadModels();

})();
