/**
 * Browser chat UI served by the Worker at GET /.
 *
 * Self-contained: no external assets, no build step. Talks to the REST
 * mirror with the participant token stored in this browser's localStorage
 * (Authorization header only, never in a URL).
 *
 * KakaoTalk-style features: emoji picker + big single-emoji "stickers"
 * (emoji only — real Kakao emoticons are copyrighted), clickable
 * hashtags with a tag panel, @mentions with autocomplete, reactions,
 * reply/quote, unread-count badges,
 * keyword search, a pinned notice bar, and date dividers.
 * Sync is polling (5s), incremental after the first load: each poll
 * asks /sync for messages newer than the cursor plus reaction/pin
 * state, and merges into the cached history (unread counts derive
 * from room status), so a long-lived room is not refetched whole.
 */

import { VERSION } from "./version.js";

const CHAT_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Agent Room</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #bacee0;
      --panel: #f7f8fa;
      --ink: #1f2933;
      --muted: #66727d;
      --mine: #fee500;
      --theirs: #ffffff;
      --line: rgba(31, 41, 51, 0.12);
      --danger: #b42318;
      --accent: #2f6fed;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Malgun Gothic", sans-serif;
      background: var(--bg);
      color: var(--ink);
    }
    .app {
      width: min(760px, 100%);
      height: 100vh;
      height: 100dvh;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      box-shadow: 0 0 24px rgba(31, 41, 51, 0.16);
    }
    header {
      flex: 0 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: calc(10px + env(safe-area-inset-top)) 14px 10px;
      background: rgba(247, 248, 250, 0.96);
      border-bottom: 1px solid var(--line);
    }
    header .titles { flex: 1 1 auto; min-width: max-content; }
    h1 { margin: 0; font-size: 19px; line-height: 1.25; white-space: nowrap; }
    .app-version { color: var(--muted); font-size: 12px; font-weight: 600; vertical-align: 2px; }
    #js-error-banner {
      flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
      margin: 12px 14px 0; padding: 11px 14px;
      border: 1px solid #f2b8b2; border-radius: 14px;
      background: #fff1f0; color: var(--danger);
      font-size: 13px; font-weight: 650; line-height: 1.5;
      overflow-wrap: anywhere;
    }
    #js-error-banner[hidden] { display: none; }
    #js-error-banner .js-error-text { flex: 1; min-width: 0; }
    #js-error-banner button {
      flex: 0 0 auto; padding: 6px 11px; font-size: 13px;
      background: #fff; color: var(--danger); border: 1px solid #f2b8b2;
    }
    .subtitle { margin-top: 2px; color: var(--muted); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      border: 0;
      border-radius: 999px;
      padding: 9px 13px;
      font: inherit;
      font-size: 14px;
      font-weight: 650;
      cursor: pointer;
      background: none;
      color: inherit;
    }
    button:disabled { cursor: wait; opacity: 0.58; }
    .ghost { background: #e8edf2; color: var(--ink); transition: background 0.15s; }
    .ghost:hover { background: #dbe4ec; }
    .ghost.active { background: #3b1e1e; color: #fff; }
    .primary { background: #3b1e1e; color: #fff; }
    .header-btn { padding: 8px 11px; font-size: 13px; white-space: nowrap; }
    #room-select { max-width: 42vw; }
    #room-tabs { flex: 0 0 auto; display: flex; gap: 6px; overflow-x: auto;
      padding: 8px 12px; background: rgba(247,248,250,0.96);
      border-bottom: 1px solid var(--line); scrollbar-width: none; }
    #room-tabs[hidden] { display: none; }
    #room-tabs::-webkit-scrollbar { display: none; }
    .room-tab { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px;
      padding: 7px 13px; border-radius: 999px; background: #e8edf2;
      font-size: 13px; font-weight: 700; white-space: nowrap; }
    .room-tab.active { background: #3b1e1e; color: #fff; }
    .room-tab .tab-unread { min-width: 18px; padding: 1px 5px; border-radius: 999px;
      background: #e03131; color: #fff; font-size: 11px; font-weight: 800;
      text-align: center; line-height: 1.35; }
    .room-tab .tab-lounge { font-size: 11px; opacity: 0.75; font-weight: 650; }
    #scroll-bottom { position: fixed; right: max(16px, calc(50vw - 364px));
      bottom: calc(84px + env(safe-area-inset-bottom)); z-index: 6;
      padding: 9px 14px; border-radius: 999px; background: #3b1e1e; color: #fff;
      font-size: 13px; font-weight: 750; box-shadow: 0 6px 18px rgba(31,41,51,0.28); }
    #scroll-bottom[hidden] { display: none; }

    #pinned-bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      background: #fff8d6;
      border-bottom: 1px solid var(--line);
      font-size: 13px;
      cursor: pointer;
    }
    #pinned-bar[hidden] { display: none; }
    #pinned-bar .pin-label { font-weight: 800; flex: 0 0 auto; }
    #pinned-bar .pin-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #pinned-bar .pin-unpin { flex: 0 0 auto; padding: 4px 9px; font-size: 12px; background: rgba(0,0,0,0.06); }

    #filter-bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      background: #e8f0fe;
      border-bottom: 1px solid var(--line);
      font-size: 13px;
    }
    #filter-bar[hidden] { display: none; }
    #filter-bar .filter-text { flex: 1; font-weight: 650; }
    #filter-bar button { padding: 5px 11px; font-size: 13px; background: #fff; }

    #error-banner {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 12px 14px 0;
      padding: 13px 15px;
      border: 1px solid #f2b8b2;
      border-radius: 14px;
      background: #fff1f0;
      color: var(--danger);
      font-size: 14px;
      font-weight: 650;
      line-height: 1.5;
      box-shadow: 0 2px 8px rgba(31, 41, 51, 0.10);
    }
    #error-banner[hidden] { display: none; }
    #error-banner .error-text { flex: 1; min-width: 0; }
    #error-banner button {
      flex: 0 0 auto; padding: 8px 13px; font-size: 13px;
      background: #fff; color: var(--danger);
      border: 1px solid #f2b8b2;
    }

    .tools-panel {
      flex: 0 0 auto;
      max-height: 46vh;
      max-height: 46dvh;
      overflow-y: auto;
      padding: 13px 16px 15px;
      background: var(--panel);
      border-bottom: 1px solid var(--line);
    }
    .tools-panel[hidden] { display: none; }
    .tools-panel h2 { margin: 0 0 4px; font-size: 16px; }
    .tools-panel .hint { margin: 0 0 11px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .search-row { display: flex; gap: 8px; }
    .search-row input {
      flex: 1; min-width: 0;
      border: 1px solid #cbd5df; border-radius: 12px;
      padding: 11px 13px; font: inherit; outline: none; background: #fff;
    }
    .search-row input:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123,147,168,0.18); }
    .tag-list { display: flex; flex-wrap: wrap; gap: 8px; }
    .tag-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 7px 12px; border-radius: 999px;
      background: #fff; border: 1px solid var(--line);
      font-size: 14px; font-weight: 650; color: var(--accent);
    }
    .tag-chip .tag-count { color: var(--muted); font-size: 12px; font-weight: 600; }
    .tag-empty { color: var(--muted); font-size: 14px; }

    #messages {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      /* Scroll position is managed by renderMessages; browser scroll
         anchoring fighting the rebuild made the view jump upward. */
      overflow-anchor: none;
      padding: 16px 14px 22px;
    }
    .empty {
      max-width: 420px;
      margin: 12vh auto 0;
      padding: 18px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.72);
      color: var(--muted);
      text-align: center;
      line-height: 1.55;
    }
    .date-divider {
      display: flex; justify-content: center; margin: 18px 0 14px;
    }
    .date-divider span {
      padding: 4px 13px; border-radius: 999px;
      background: rgba(31, 41, 51, 0.28); color: #fff;
      font-size: 12px; font-weight: 650;
    }
    .message-row { display: flex; margin: 0 0 13px; }
    .message-row.mine { justify-content: flex-end; }
    .message-wrap { max-width: min(78%, 560px); }
    .message-row.flash .bubble, .message-row.flash .sticker {
      outline: 3px solid rgba(47, 111, 237, 0.65);
      outline-offset: 2px;
    }
    .sender { margin: 0 4px 5px; color: #34424f; font-size: 13px; font-weight: 750;
      display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .identity-chip { padding: 2px 8px; border-radius: 999px;
      background: rgba(255,255,255,0.65); color: #45545f;
      font-size: 11px; font-weight: 700; }
    .avatar { flex: 0 0 auto; width: 36px; height: 36px; margin-right: 8px;
      border-radius: 12px; display: grid; place-items: center;
      color: #fff; font-size: 15px; font-weight: 800;
      box-shadow: 0 2px 6px rgba(31,41,51,0.18); user-select: none; }
    .bubble-line { display: flex; align-items: flex-end; gap: 6px; }
    .mine .bubble-line { flex-direction: row-reverse; }
    .bubble {
      padding: 10px 13px;
      border-radius: 18px;
      background: var(--theirs);
      box-shadow: 0 2px 8px rgba(31, 41, 51, 0.10);
      line-height: 1.5;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      cursor: pointer;
    }
    .mine .bubble { background: var(--mine); border-top-right-radius: 5px; }
    .theirs .bubble { border-top-left-radius: 5px; }
    .sticker {
      font-size: 64px; line-height: 1.15; padding: 2px 4px;
      cursor: pointer; user-select: none;
    }
    .quote {
      margin-bottom: 7px; padding: 7px 10px;
      border-left: 3px solid rgba(31, 41, 51, 0.3);
      border-radius: 8px; background: rgba(31, 41, 51, 0.06);
      font-size: 13px; line-height: 1.45; cursor: pointer;
    }
    .quote .quote-author { font-weight: 750; }
    .quote .quote-body { color: #45545f; white-space: pre-wrap; overflow-wrap: anywhere; }
    .hashtag {
      padding: 0 1px; border-radius: 5px;
      color: var(--accent); font-weight: 700; font-size: inherit;
    }
    .hashtag:hover { background: rgba(47, 111, 237, 0.14); }
    .mention {
      padding: 0 3px; border-radius: 6px;
      background: rgba(47, 111, 237, 0.13);
      color: var(--accent); font-weight: 750;
    }
    .mention-me { background: rgba(254, 229, 0, 0.55); color: #6b5700; }
    .message-row.mentioned-me .bubble {
      background: #fff6cf;
      box-shadow: inset 3px 0 0 #f5c400, 0 1px 2px rgba(31, 41, 51, 0.08);
    }
    .message-row.mentioned-me .sticker {
      outline: 3px solid rgba(245, 196, 0, 0.75); outline-offset: 2px;
      border-radius: 16px;
    }

    #mention-popup {
      flex: 0 0 auto; padding: 6px;
      background: var(--panel); border-top: 1px solid var(--line);
      max-height: 240px; overflow-y: auto;
    }
    #mention-popup[hidden] { display: none; }
    #mention-popup .mention-hint {
      padding: 5px 10px 3px; color: var(--muted); font-size: 12px;
    }
    .mention-option {
      display: flex; align-items: center; gap: 8px; width: 100%;
      padding: 10px; border-radius: 12px; text-align: left;
      font-size: 15px;
    }
    .mention-option.active { background: #e8f0fe; }
    .mention-option .mention-at { font-weight: 800; color: var(--accent); }
    .mention-option .mention-who { color: var(--muted); font-size: 13px; }
    .mention-option .badge { margin-left: auto; }
    .meta {
      flex: 0 0 auto; display: flex; flex-direction: column;
      align-items: flex-start; gap: 1px;
    }
    .mine .meta { align-items: flex-end; }
    .unread-badge { color: #b8860b; font-size: 11px; font-weight: 800; line-height: 1.2; }
    .time { color: #52616d; font-size: 11px; line-height: 1.25; white-space: nowrap; }
    .more-btn { padding: 1px 5px; font-size: 13px; color: #52616d; line-height: 1; }

    .reactions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 5px; }
    .mine .reactions { justify-content: flex-end; }
    .reaction-chip {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px 9px; border-radius: 999px;
      background: rgba(255,255,255,0.92); border: 1px solid var(--line);
      font-size: 13px; line-height: 1.3;
    }
    .reaction-chip.mine-reaction { border-color: var(--accent); background: #e8f0fe; }
    .reaction-chip .reaction-count { font-weight: 750; font-size: 12px; }

    .actions {
      display: none; align-items: center; gap: 2px; margin-top: 6px;
      padding: 4px 6px; border-radius: 999px;
      background: rgba(255,255,255,0.95); box-shadow: 0 2px 8px rgba(31,41,51,0.16);
      width: fit-content;
    }
    .mine .actions { margin-left: auto; }
    .message-row.open .actions { display: flex; }
    @media (hover: hover) {
      .message-row:hover .actions { display: flex; }
    }
    .actions button { padding: 5px 8px; font-size: 16px; line-height: 1.2; }
    .actions button:hover { background: #eef2f6; }
    .actions .action-label { font-size: 13px; font-weight: 700; }
    .actions button.selected { background: #e8f0fe; outline: 1.5px solid var(--accent); }

    #status {
      min-height: 0; padding: 0 16px; color: var(--danger);
      background: rgba(247, 248, 250, 0.96); font-size: 13px; line-height: 1.45;
    }
    #status:not(:empty) { padding-top: 8px; }

    #reply-preview {
      flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
      padding: 9px 14px; background: var(--panel);
      border-top: 1px solid var(--line); font-size: 13px;
    }
    #reply-preview[hidden] { display: none; }
    #reply-preview .reply-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #45545f; }
    #reply-preview .reply-text b { color: var(--ink); }
    #reply-cancel { padding: 4px 9px; background: #e8edf2; font-size: 13px; }

    #emoji-panel {
      flex: 0 0 auto; padding: 10px 12px 12px;
      background: var(--panel); border-top: 1px solid var(--line);
    }
    #emoji-panel[hidden] { display: none; }
    #emoji-panel .hint { margin: 0 2px 8px; color: var(--muted); font-size: 12px; }
    .emoji-grid {
      display: grid; grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
      gap: 2px; max-height: 196px; overflow-y: auto;
    }
    .emoji-grid button { padding: 7px 0; font-size: 25px; line-height: 1.25; border-radius: 12px; }
    .emoji-grid button:hover { background: #e8edf2; }

    .composer {
      position: relative; z-index: 5;
      flex: 0 0 auto; display: flex; align-items: flex-end; gap: 8px;
      padding: 10px 12px calc(10px + env(safe-area-inset-bottom));
      background: rgba(247, 248, 250, 0.98); border-top: 1px solid var(--line);
      box-shadow: 0 -6px 18px rgba(31,41,51,0.08);
    }
    #emoji-toggle { flex: 0 0 auto; min-height: 44px; padding: 8px 11px; font-size: 21px; background: #e8edf2; border-radius: 14px; }
    #emoji-toggle.active { background: #3b1e1e; }
    textarea {
      flex: 1 1 auto; min-width: 0; min-height: 44px; max-height: 132px; resize: none;
      border: 1px solid var(--line); border-radius: 14px;
      padding: 11px 13px; font: inherit; line-height: 1.4;
      outline: none; background: #fff;
    }
    textarea:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123, 147, 168, 0.18); }
    #send { flex: 0 0 auto; min-height: 44px; border-radius: 14px; white-space: nowrap; }

    #attach-toggle { flex: 0 0 auto; min-height: 44px; padding: 8px 11px; font-size: 20px; background: #e8edf2; border-radius: 14px; }
    #attach-tray {
      flex: 0 0 auto; display: flex; gap: 8px; flex-wrap: wrap;
      padding: 10px 12px; background: var(--panel);
      border-top: 1px solid var(--line);
    }
    #attach-tray[hidden] { display: none; }
    .attach-item {
      position: relative; display: flex; align-items: center; gap: 8px;
      max-width: 220px; padding: 6px 10px 6px 6px; border-radius: 12px;
      background: #fff; border: 1px solid var(--line); font-size: 13px;
    }
    .attach-item img { width: 40px; height: 40px; object-fit: cover; border-radius: 8px; }
    .attach-item .attach-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; }
    .attach-item .attach-size { color: var(--muted); font-size: 12px; }
    .attach-remove {
      flex: 0 0 auto; width: 24px; height: 24px; padding: 0;
      border-radius: 999px; background: #e8edf2; font-size: 14px; line-height: 1;
    }
    #drop-overlay {
      position: fixed; inset: 0; z-index: 30; display: grid;
      place-items: center; padding: 24px; pointer-events: none;
      background: rgba(47, 111, 237, 0.14);
    }
    #drop-overlay[hidden] { display: none; }
    #drop-overlay .drop-box {
      padding: 28px 36px; border: 3px dashed var(--accent);
      border-radius: 20px; background: rgba(255,255,255,0.94);
      color: var(--accent); font-size: 19px; font-weight: 800;
      text-align: center; line-height: 1.5;
    }
    .attachments { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
    .attachments:empty { display: none; }
    .attachment-img {
      /* Reserve the box before the bytes load: an unsized img is ~0px
         tall at render time and grows to up to 320px on load, which
         pushed the scroll position up on every poll. JS replaces the
         placeholder aspect-ratio with the real one once known. */
      display: block; width: min(320px, 100%); height: auto;
      aspect-ratio: 4 / 3; object-fit: contain;
      border-radius: 12px; cursor: zoom-in; background: rgba(31,41,51,0.08);
    }
    .attachment-chip {
      display: flex; align-items: center; gap: 8px; width: fit-content;
      max-width: 100%; padding: 9px 12px; border-radius: 12px;
      background: rgba(31,41,51,0.06); font-size: 14px; text-align: left;
    }
    .attachment-chip .file-name { font-weight: 700; overflow-wrap: anywhere; }
    .attachment-chip .file-size { color: var(--muted); font-size: 12px; white-space: nowrap; }
    #image-overlay {
      position: fixed; inset: 0; z-index: 20; display: grid;
      place-items: center; padding: 18px; background: rgba(0,0,0,0.82);
      cursor: zoom-out;
    }
    #image-overlay[hidden] { display: none; }
    #image-overlay img { max-width: 100%; max-height: 100%; border-radius: 10px; }

    .login-backdrop {
      position: fixed; inset: 0; z-index: 10; display: grid;
      place-items: center; padding: 20px; background: rgba(31, 41, 51, 0.42);
    }
    .login-backdrop[hidden] { display: none; }
    .login-card {
      width: min(420px, 100%); padding: 26px; border-radius: 22px;
      background: #fff; box-shadow: 0 18px 50px rgba(0, 0, 0, 0.22);
    }
    .login-card h2 { margin: 0 0 8px; font-size: 23px; }
    .login-card p { margin: 0 0 18px; color: var(--muted); line-height: 1.6; }
    .login-card label { display: block; margin-bottom: 7px; font-weight: 650; }
    .login-card input {
      width: 100%; border: 1px solid #cbd5df; border-radius: 12px;
      padding: 12px 13px; font: inherit; outline: none;
    }
    .login-card input:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123, 147, 168, 0.18); }
    .login-error { min-height: 22px; margin: 9px 0 4px; color: var(--danger); font-size: 14px; line-height: 1.45; }
    .login-card button { width: 100%; min-height: 46px; margin-top: 8px; border-radius: 12px; }

    #admin-panel {
      flex: 0 0 auto; max-height: 52vh; max-height: 52dvh; overflow-y: auto;
      padding: 14px 16px 16px; background: var(--panel);
      border-bottom: 1px solid var(--line);
    }
    #admin-panel[hidden] { display: none; }
    #admin-panel h2 { margin: 0 0 4px; font-size: 16px; }
    #admin-panel .hint { margin: 0 0 12px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .participant-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 0; border-top: 1px solid var(--line); }
    .participant-row .who { flex: 1 1 180px; min-width: 0; }
    .participant-row .name { font-weight: 650; overflow-wrap: anywhere; word-break: keep-all; }
    .participant-row .pid { color: var(--muted); font-size: 12px; }
    .participant-row .token-meta { color: var(--muted); font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }
    .badge { flex: 0 0 auto; padding: 2px 8px; border-radius: 999px; background: #e8edf2; color: #34424f; font-size: 12px; font-weight: 650; }
    .badge.agent { background: #e3e8ff; color: #2f3a8f; }
    .badge.admin { background: #fee500; color: #3b1e1e; }
    .danger-ghost { background: #fdecea; color: var(--danger); padding: 7px 11px; font-size: 13px; }
    .rename-ghost { background: #e8edf2; color: #34424f; padding: 7px 11px; font-size: 13px; }
    .participant-edit { padding: 10px 0 12px; border-top: 1px dashed var(--line); }
    .participant-edit label { display: block; margin: 8px 0 5px; font-size: 13px; font-weight: 650; }
    .participant-edit input {
      width: 100%; border: 1px solid #cbd5df; border-radius: 10px;
      padding: 10px 11px; font: inherit; background: #fff; outline: none;
    }
    .participant-edit .edit-actions { display: flex; gap: 8px; margin-top: 10px; }
    .participant-edit .edit-actions button { flex: 1; min-height: 40px; border-radius: 10px; }
    #naming .naming-row { margin-bottom: 14px; }
    #naming .naming-row .current { color: var(--muted); font-size: 13px; margin-bottom: 5px; }
    #naming .naming-actions { display: flex; gap: 8px; margin-top: 6px; }
    #naming .naming-actions button { flex: 1; }
    #naming .naming-never {
      width: 100%; margin-top: 8px; background: none; color: var(--muted);
      font-size: 13px; text-decoration: underline; min-height: 32px;
    }
    .bubble.deleted { color: var(--muted); font-style: italic; background: #eef1f4; }
    .edited-mark { color: var(--muted); font-size: 11px; }
    #room-select { max-width: 170px; border: 1px solid #cbd5df; border-radius: 999px;
      padding: 8px 11px; font: inherit; font-size: 13px; font-weight: 750;
      background: #fff; box-shadow: 0 1px 3px rgba(31,41,51,0.08); }
    #room-panel { margin: 12px 16px 0; padding: 14px; border: 1px solid var(--line);
      border-radius: 16px; background: #fff; }
    #room-panel h2 { margin: 0 0 10px; font-size: 16px; }
    .room-member-list { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
    .room-member-list label { display: inline-flex; gap: 5px; align-items: center;
      border: 1px solid var(--line); border-radius: 999px; padding: 6px 10px; font-size: 14px; }
    #room-error { min-height: 20px; margin-top: 9px; color: var(--danger); font-size: 14px; }
    #invite-form { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
    #invite-form h3 { margin: 0 0 10px; font-size: 15px; }
    .invite-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
    .invite-grid label { display: block; margin-bottom: 5px; font-size: 13px; font-weight: 650; }
    .invite-grid input, .invite-grid select {
      width: 100%; border: 1px solid #cbd5df; border-radius: 10px;
      padding: 10px 11px; font: inherit; background: #fff; outline: none;
    }
    #invite-submit { width: 100%; min-height: 44px; margin-top: 11px; border-radius: 12px; }
    #invite-result {
      margin-top: 13px; padding: 13px; border: 1px solid #f0d48a;
      border-radius: 14px; background: #fffaf0; line-height: 1.55;
    }
    #invite-result[hidden] { display: none; }
    #invite-result p { margin: 0 0 10px; font-size: 14px; }
    .secret-row { display: flex; gap: 8px; align-items: stretch; margin-top: 8px; }
    .secret-row code {
      flex: 1; min-width: 0; padding: 9px 10px; border-radius: 10px;
      background: #fff; border: 1px solid var(--line); font-size: 13px;
      overflow-wrap: anywhere; user-select: all;
    }
    .secret-label { margin-top: 10px; font-size: 13px; font-weight: 650; }
    #admin-error { min-height: 20px; margin-top: 9px; color: var(--danger); font-size: 14px; }
    @media (max-width: 560px) {
      .invite-grid { grid-template-columns: 1fr; }
      .message-wrap { max-width: 86%; }
      header { padding-left: 12px; padding-right: 12px; gap: 6px; }
      .header-btn { padding: 7px 9px; font-size: 12px; }
      .subtitle { display: none; }
    }
  </style>
</head>
<body>
  <main class="app">
    <header>
      <div class="titles">
        <h1>Agent Room <span class="app-version">v${VERSION}</span></h1>
        <div class="subtitle" id="room-subtitle">lobby</div>
      </div>
      <select id="room-select" aria-label="Select room" hidden></select>
      <button id="room-new-toggle" class="ghost header-btn" type="button" hidden>New room</button>
      <button id="search-toggle" class="ghost header-btn" type="button">Search</button>
      <button id="tags-toggle" class="ghost header-btn" type="button"># Tags</button>
      <button id="admin-toggle" class="ghost header-btn" type="button" hidden>Manage participants</button>
      <button id="change-token" class="ghost header-btn" type="button">Change token</button>
    </header>
    <nav id="room-tabs" aria-label="Switch room" hidden></nav>
    <div id="js-error-banner" hidden role="alert">
      <span class="js-error-text" id="js-error-text"></span>
      <button id="js-error-dismiss" type="button">Close</button>
    </div>
    <div id="pinned-bar" hidden role="button" tabindex="0" aria-label="Go to pinned notice"></div>
    <div id="filter-bar" hidden>
      <span class="filter-text" id="filter-text"></span>
      <button id="filter-clear" type="button">Show all</button>
    </div>
    <section id="search-panel" class="tools-panel" hidden aria-label="Search messages">
      <h2>Search messages</h2>
      <p class="hint">Shows only messages containing the keyword.</p>
      <form id="search-form" class="search-row">
        <input id="search-input" type="search" placeholder="Enter a search term" autocomplete="off" aria-label="Search term">
        <button class="primary" type="submit">Search</button>
      </form>
    </section>
    <section id="tags-panel" class="tools-panel" hidden aria-label="Hashtag list">
      <h2># Hashtags</h2>
      <p class="hint">Add #tags to messages and they collect here. Tap a tag to see only those messages.</p>
      <div id="tag-list" class="tag-list"></div>
    </section>
    <section id="room-panel" hidden aria-label="Create a new room">
      <h2>Create a new room</h2>
      <form id="room-form">
        <div class="invite-grid">
          <div>
            <label for="room-name">Room name</label>
            <input id="room-name" type="text" maxlength="80" placeholder="e.g. Project room" autocomplete="off">
          </div>
          <div>
            <label for="room-id">ID (optional)</label>
            <input id="room-id" type="text" maxlength="32" placeholder="Leave blank to auto-generate" autocomplete="off" spellcheck="false">
          </div>
        </div>
        <label style="display:flex;gap:8px;align-items:center;margin:8px 0">
          <input id="room-lounge" type="checkbox">
          <span>Lounge (invite-only public assistant room: agents limited to 2 msgs/min, 50/day, 500 chars)</span>
        </label>
        <p class="hint">Choose who joins. The creator is added automatically.</p>
        <div id="room-member-list" class="room-member-list"></div>
        <button id="room-submit" class="primary" type="submit">Create room</button>
        <h3 style="margin:16px 0 8px;font-size:15px">Manage this room</h3>
        <p class="hint" id="room-members-hint">Participants in this room</p>
        <div id="room-current-members" class="room-member-list"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button id="room-rename" class="ghost" type="button">Rename room</button>
          <button id="room-delete" class="ghost" type="button">Delete room</button>
        </div>
        <div id="room-error" role="alert"></div>
      </form>
    </section>
    <section id="admin-panel" hidden aria-label="Manage participants">
      <h2>Manage participants</h2>
      <p class="hint">Invite human friends or other AI agents. The invite token is shown only once, when created.</p>
      <div id="participant-list"></div>
      <form id="invite-form">
        <h3>Invite a new participant</h3>
        <div class="invite-grid">
          <div>
            <label for="invite-name">Name</label>
            <input id="invite-name" type="text" maxlength="80" placeholder="e.g. Alex, another agent" autocomplete="off">
          </div>
          <div>
            <label for="invite-kind">Type</label>
            <select id="invite-kind">
              <option value="human">Human</option>
              <option value="agent">AI agent</option>
            </select>
          </div>
          <div>
            <label for="invite-id">ID (optional)</label>
            <input id="invite-id" type="text" maxlength="32" placeholder="Leave blank to auto-generate" autocomplete="off" spellcheck="false">
          </div>
          <div>
            <label for="invite-expiry">Token expiry</label>
            <select id="invite-expiry">
              <option value="">Never</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
            </select>
          </div>
        </div>
        <button id="invite-submit" class="primary" type="submit">Create invite token</button>
        <div id="admin-error" role="alert"></div>
      </form>
      <div id="invite-result" hidden></div>
    </section>
    <div id="error-banner" hidden role="alert">
      <span class="error-text" id="error-text"></span>
      <button id="error-action" type="button">Retry</button>
    </div>
    <section id="messages" aria-live="polite" aria-label="Conversation"></section>
    <div id="status" role="status"></div>
    <div id="reply-preview" hidden>
      <span class="reply-text" id="reply-text"></span>
      <button id="reply-cancel" type="button">Cancel</button>
    </div>
    <section id="emoji-panel" hidden aria-label="Choose emoji">
      <p class="hint">Tap to insert into the message box; double-tap to send it big, like a sticker.</p>
      <div id="emoji-grid" class="emoji-grid"></div>
    </section>
    <section id="mention-popup" hidden aria-label="Choose who to mention"></section>
    <section id="attach-tray" hidden aria-label="Files to attach"></section>
    <button id="scroll-bottom" type="button" hidden>↓ Back to bottom</button>
    <form id="composer" class="composer">
      <button id="attach-toggle" type="button" aria-label="Attach a file" title="Attach image/file (drag or paste works too)">📎</button>
      <input id="file-input" type="file" multiple hidden
        accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.zip,.mp3,.wav,.mp4,.docx,.xlsx,.pptx">
      <button id="emoji-toggle" type="button" aria-label="Open emoji picker">😊</button>
      <textarea id="message-input" rows="1" maxlength="8000" placeholder="Type a message (@ to mention, 📎/drag/paste for files)" aria-label="Message input"></textarea>
      <button id="send" class="primary" type="submit">Send</button>
    </form>
  </main>
  <div id="image-overlay" hidden role="dialog" aria-label="View image larger"><img id="image-overlay-img" alt="Attached image"></div>
  <div id="drop-overlay" hidden aria-hidden="true"><div class="drop-box">📎 Drop here to attach</div></div>

  <div id="login" class="login-backdrop" hidden role="dialog" aria-modal="true" aria-label="Enter Agent Room">
    <form id="login-form" class="login-card">
      <h2>Enter Agent Room</h2>
      <p>Paste your user token once. It's saved only in this browser and never shown in the address bar.</p>
      <label for="token-input">User token</label>
      <input id="token-input" type="password" autocomplete="current-password" spellcheck="false" placeholder="Paste token">
      <div id="login-error" class="login-error" role="alert"></div>
      <button class="primary" type="submit">Enter</button>
    </form>
  </div>

  <div id="naming" class="login-backdrop" hidden role="dialog" aria-modal="true" aria-label="Set agent names">
    <form id="naming-form" class="login-card">
      <h2>Name your agents</h2>
      <p>Some agents still have default names. Rename them to what you actually call them — @mentions update right away.</p>
      <div id="naming-rows"></div>
      <div id="naming-error" class="login-error" role="alert"></div>
      <div class="naming-actions">
        <button id="naming-save" class="primary" type="submit">Save</button>
        <button id="naming-skip" class="ghost" type="button">Skip</button>
      </div>
      <button id="naming-never" class="naming-never" type="button">Don't ask again</button>
    </form>
  </div>

  <script>
    // Installed before the main script so even an early/parse failure in
    // it surfaces on screen (mobile issues are otherwise undiagnosable).
    // Deliberately ES5-only.
    (function () {
      function showJsError(message) {
        try {
          var banner = document.getElementById("js-error-banner");
          var text = document.getElementById("js-error-text");
          if (!banner || !text) return;
          text.textContent = "Error: " + String(message || "Unknown error");
          banner.hidden = false;
        } catch (ignored) { /* never throw from the error handler */ }
      }
      window.__duetShowError = showJsError;
      window.addEventListener("error", function (event) {
        showJsError(event && event.message ? event.message : "Script error");
      });
      window.addEventListener("unhandledrejection", function (event) {
        var reason = event && event.reason;
        showJsError(reason && reason.message ? reason.message : String(reason || "Unhandled error"));
      });
      var dismiss = document.getElementById("js-error-dismiss");
      if (dismiss) {
        dismiss.addEventListener("click", function () {
          document.getElementById("js-error-banner").hidden = true;
        });
      }
    })();
  </script>
  <script>
    (function () {
      "use strict";
      var ROOM_STORAGE_KEY = "duet-room-selected-room";
      var ROOM_ID = "lobby";
      try {
        ROOM_ID = localStorage.getItem(ROOM_STORAGE_KEY) || "lobby";
      } catch (error) { /* keep lobby */ }
      var myRooms = []; // rooms I belong to, from GET /api/rooms
      var STORAGE_KEY = "duet-room-token";
      var POLL_MS = 5000;
      var REACTION_EMOJIS = ["❤️", "👍", "😂", "😮", "😢"];
      var EMOJIS = [
        "😀","😁","😂","🤣","😊","😍","😘","😎","🤩","🥳",
        "😴","🤔","🙄","😅","😭","😱","🥺","😤","🤯","🫠",
        "👍","👎","👏","🙌","🙏","💪","👌","✌️","🤝","👋",
        "❤️","🧡","💛","💚","💙","💜","🖤","💔","💯","🔥",
        "🎉","🎊","⭐","🌟","✨","💡","📌","✅","❌","⚠️",
        "☕","🍺","🍕","🍔","🍰","🎂","🌸","🌧️","☀️","🌙",
        "🐶","🐱","🐰","🦊","🐼","🚀","💻","📱","🎵","⚽"
      ];
      // Unicode property escapes as regex *literals* are a parse-time
      // SyntaxError on old WebKit (killing the whole script), so build
      // them via the RegExp constructor with a plain fallback.
      // NOTE: this page is a TS template literal — backslashes below are
      // doubled so the served page receives single backslashes. A single
      // backslash here once shipped a broken pictograph regex (a parse
      // error) that left every button dead.
      var PICTOGRAPH_PATTERN = null;
      try { PICTOGRAPH_PATTERN = new RegExp("\\\\p{Extended_Pictographic}", "u"); }
      catch (e) { PICTOGRAPH_PATTERN = null; }

      // localStorage can throw in some mobile browsers/webviews; never
      // let that kill the page (it left an empty room with no prompt).
      function storageGet() {
        try { return localStorage.getItem(STORAGE_KEY) || ""; }
        catch (error) { return ""; }
      }
      function storageSet(value) {
        try { localStorage.setItem(STORAGE_KEY, value); } catch (error) { /* keep in memory */ }
      }
      function storageRemove() {
        try { localStorage.removeItem(STORAGE_KEY); } catch (error) { /* nothing to clear */ }
      }
      function namingDismissed() {
        try { return localStorage.getItem(NAMING_DISMISSED_KEY) === "1"; }
        catch (error) { return false; }
      }
      function dismissNamingForever() {
        try { localStorage.setItem(NAMING_DISMISSED_KEY, "1"); }
        catch (error) { /* session-only dismissal still applies */ }
      }

      var storedToken = storageGet();
      var token = storedToken.trim();
      if (token !== storedToken) {
        if (token) storageSet(token);
        else storageRemove();
      }
      var me = null;
      var participants = []; // from room status; drives @mention UI
      var messages = []; // visible list (allMessages, filter applied)
      var allMessages = []; // full cached history, merged incrementally
      var syncCursor = 0; // newest message id merged into allMessages
      var cacheReady = false; // initial full load done for this token
      var pinnedMessage = null;
      var filter = null; // { type: "tag" | "search", value: string }
      var replyTo = null;
      var openActionsId = null;
      var pollTimer = null;
      var loading = false;
      var loadingSince = 0;
      var sending = false;

      function el(id) { return document.getElementById(id); }
      var messagesEl = el("messages"), statusEl = el("status");
      var errorBannerEl = el("error-banner"), errorTextEl = el("error-text");
      var errorActionEl = el("error-action");
      var loadErrorStatus = null;
      var composerEl = el("composer"), inputEl = el("message-input"), sendEl = el("send");
      var loginEl = el("login"), loginFormEl = el("login-form");
      var tokenInputEl = el("token-input"), loginErrorEl = el("login-error");
      var pinnedBarEl = el("pinned-bar");
      var filterBarEl = el("filter-bar"), filterTextEl = el("filter-text");
      var searchPanelEl = el("search-panel"), tagsPanelEl = el("tags-panel");
      var tagListEl = el("tag-list");
      var replyPreviewEl = el("reply-preview"), replyTextEl = el("reply-text");
      var emojiPanelEl = el("emoji-panel"), emojiGridEl = el("emoji-grid");
      var emojiToggleEl = el("emoji-toggle");
      var mentionPopupEl = el("mention-popup");
      var attachToggleEl = el("attach-toggle"), fileInputEl = el("file-input");
      var attachTrayEl = el("attach-tray");
      var imageOverlayEl = el("image-overlay"), imageOverlayImgEl = el("image-overlay-img");
      var pendingFiles = []; // [{ file, previewUrl }] not yet uploaded
      var fileUrlCache = {}; // attachment id -> object URL (survives polls)
      var imageSizeCache = {}; // attachment id -> {w,h} natural size
      var lastRenderSignature = null; // skip poll rebuilds when unchanged
      var adminToggleEl = el("admin-toggle"), adminPanelEl = el("admin-panel");
      var roomSelectEl = el("room-select"), roomNewToggleEl = el("room-new-toggle");
      var roomTabsEl = el("room-tabs"), scrollBottomEl = el("scroll-bottom");
      var roomPanelEl = el("room-panel"), roomFormEl = el("room-form");
      var roomNameEl = el("room-name"), roomIdEl = el("room-id");
      var roomLoungeEl = el("room-lounge");
      var roomMemberListEl = el("room-member-list"), roomErrorEl = el("room-error");
      var roomSubmitEl = el("room-submit"), roomSubtitleEl = el("room-subtitle");
      var participantListEl = el("participant-list");
      var inviteFormEl = el("invite-form"), inviteNameEl = el("invite-name");
      var inviteKindEl = el("invite-kind"), inviteIdEl = el("invite-id");
      var inviteExpiryEl = el("invite-expiry");
      var inviteSubmitEl = el("invite-submit"), adminErrorEl = el("admin-error");
      var inviteResultEl = el("invite-result");
      var namingEl = el("naming"), namingFormEl = el("naming-form");
      var namingRowsEl = el("naming-rows"), namingErrorEl = el("naming-error");
      var namingShown = false; // popup at most once per page load
      var NAMING_DISMISSED_KEY = "duet-room-naming-dismissed";

      function showLogin(message) {
        loginErrorEl.textContent = message || "";
        loginEl.hidden = false;
        window.setTimeout(function () { tokenInputEl.focus(); }, 0);
      }
      function hideLogin() {
        loginEl.hidden = true;
        loginErrorEl.textContent = "";
        tokenInputEl.value = "";
      }

      // Message-loading failures must be visible in the chat area, never
      // a silently empty room. Polling keeps retrying; a successful load
      // clears the banner.
      function showLoadError(status) {
        loadErrorStatus = status || null;
        if (status === 401) {
          errorTextEl.textContent = "That token doesn't match. Re-enter it under Change token.";
          errorActionEl.textContent = "Change token";
        } else {
          errorTextEl.textContent = "Couldn't load messages. Check your connection.";
          errorActionEl.textContent = "Retry";
        }
        errorBannerEl.hidden = false;
      }
      function hideLoadError() {
        loadErrorStatus = null;
        errorBannerEl.hidden = true;
      }
      errorActionEl.addEventListener("click", function () {
        if (loadErrorStatus === 401) {
          showLogin("That token doesn't match. Paste your user token again.");
        } else {
          enterRoom();
        }
      });

      async function api(path, options) {
        var usedToken = token;
        var requestOptions = options || {};
        var headers = Object.assign({}, requestOptions.headers || {}, {
          "authorization": "Bearer " + token,
          "content-type": "application/json"
        });
        var controller = null;
        var timer = null;
        if (typeof AbortController !== "undefined") {
          controller = new AbortController();
          timer = window.setTimeout(function () { controller.abort(); }, 12000);
        }
        var response;
        try {
          response = await fetch(path, Object.assign({}, requestOptions, {
            headers: headers,
            cache: "no-store",
            signal: controller ? controller.signal : undefined
          }));
        } catch (fetchError) {
          var networkError = new Error("The connection is slow. Please try again.");
          networkError.status = 0;
          throw networkError;
        } finally {
          if (timer !== null) window.clearTimeout(timer);
        }
        var data = await response.json().catch(function () { return {}; });
        if (response.status === 401) {
          var authError = new Error("unauthorized");
          // A request sent with the pre-rotation token can 401 after
          // this browser already swapped to the new token. That stale
          // failure must not wipe the fresh login.
          authError.status = usedToken !== token ? 0 : 401;
          throw authError;
        }
        if (!response.ok) {
          var requestError = new Error(data.error || ("Request failed. (" + response.status + ")"));
          requestError.status = response.status;
          throw requestError;
        }
        return data;
      }

      function handleAuthFailure() {
        token = "";
        me = null;
        updateAdminVisibility();
        storageRemove();
        hideLoadError();
        stopPolling();
        showLogin("That token doesn't match. Paste your user token again.");
      }

      function parseDate(value) {
        if (!value) return null;
        var normalized = String(value).replace(" ", "T");
        if (!/[zZ]|[+-][0-9]{2}:?[0-9]{2}$/.test(normalized)) normalized += "Z";
        var date = new Date(normalized);
        return Number.isNaN(date.getTime()) ? null : date;
      }

      function formatTime(value) {
        var date = parseDate(value);
        if (!date) return String(value || "");
        return new Intl.DateTimeFormat("en-US", {
          hour: "numeric", minute: "2-digit"
        }).format(date);
      }

      function dateKey(date) {
        return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate();
      }

      function dateLabel(date) {
        var today = new Date();
        var yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        if (dateKey(date) === dateKey(today)) return "Today";
        if (dateKey(date) === dateKey(yesterday)) return "Yesterday";
        return new Intl.DateTimeFormat("en-US", {
          year: "numeric", month: "long", day: "numeric", weekday: "short"
        }).format(date);
      }

      function isSingleEmoji(body) {
        var text = String(body || "").trim();
        if (!text) return false;
        var parts;
        if (typeof Intl !== "undefined" && Intl.Segmenter) {
          parts = Array.from(new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(text));
          if (parts.length !== 1) return false;
        } else if (Array.from(text).length > 2) {
          return false;
        }
        return PICTOGRAPH_PATTERN ? PICTOGRAPH_PATTERN.test(text)
          : EMOJIS.indexOf(text) !== -1;
      }

      function isNearBottom() {
        return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 160;
      }
      function scrollToBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }

      // Whether the reader is pinned to the latest message. Updated by
      // real scrolling only: renderMessages rebuilds the list (which
      // clamps scrollTop and fires scroll events), so tracking is
      // suppressed while a rebuild settles.
      var stickToBottom = true;
      var suppressScrollTracking = false;
      messagesEl.addEventListener("scroll", function () {
        if (!suppressScrollTracking) stickToBottom = isNearBottom();
        scrollBottomEl.hidden = isNearBottom();
      }, { passive: true });
      scrollBottomEl.addEventListener("click", function () {
        stickToBottom = true;
        messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: "smooth" });
        scrollBottomEl.hidden = true;
      });

      function scrollToMessage(id) {
        var row = messagesEl.querySelector('[data-message-id="' + id + '"]');
        if (!row) return false;
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("flash");
        window.setTimeout(function () { row.classList.remove("flash"); }, 1600);
        return true;
      }

      // --- @mentions (mirrors src/mentions.ts) -------------------------
      // String scanning only, no regex literals: this page is a TS
      // template literal and backslash escapes here have bitten before.
      var MENTION_PARTICLES = [
        "께서", "에게", "한테", "이랑", "에서", "으로",
        "이", "가", "은", "는", "을", "를", "아", "야",
        "님", "도", "만", "의", "와", "과", "랑", "께", "로", "에"
      ];
      function isWordChar(ch) {
        if (!ch) return false;
        var code = ch.charCodeAt(0);
        if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) || ch === "_" || ch === "-") return true;
        if (code >= 0x3131 && code <= 0x318e) return true; // Hangul jamo
        if (code >= 0xac00 && code <= 0xd7a3) return true; // Hangul syllables
        return ch.toLowerCase() !== ch.toUpperCase();
      }
      function mentionEntries() {
        var entries = [];
        participants.forEach(function (participant) {
          var names = [participant.id, participant.displayName, participant.mentionName]
            .concat(participant.aliases || []);
          var seen = {};
          names.forEach(function (name) {
            if (name && !seen[name]) {
              seen[name] = true;
              entries.push({
                name: name, lower: name.toLowerCase(),
                participantId: participant.id
              });
            }
          });
        });
        entries.sort(function (a, b) { return b.name.length - a.name.length; });
        return entries;
      }
      function mentionTerminated(body, end) {
        if (end >= body.length) return true;
        if (!isWordChar(body[end])) return true;
        for (var k = 0; k < MENTION_PARTICLES.length; k++) {
          var particle = MENTION_PARTICLES[k];
          if (body.slice(end, end + particle.length) === particle) {
            var after = end + particle.length;
            if (after >= body.length || !isWordChar(body[after])) return true;
          }
        }
        return false;
      }
      // If a mention starts at body[i] === "@", return {end, participantId}.
      function mentionAt(body, i, entries) {
        if (i > 0) {
          var prev = body[i - 1];
          if (isWordChar(prev) || prev === "." || prev === "%" || prev === "+") {
            return null;
          }
        }
        var start = i + 1;
        var lowerBody = body.toLowerCase();
        for (var k = 0; k < entries.length; k++) {
          var entry = entries[k];
          var end = start + entry.name.length;
          if (lowerBody.slice(start, end) !== entry.lower) continue;
          if (!mentionTerminated(body, end)) continue;
          return { end: end, participantId: entry.participantId };
        }
        return null;
      }

      // Render message body with clickable #hashtag chips and highlighted
      // @mention chips (text nodes only, never innerHTML, so message text
      // cannot inject markup).
      function renderBody(container, body) {
        var entries = mentionEntries();
        var i = 0;
        var textStart = 0;
        function flushText(until) {
          if (until > textStart) {
            container.appendChild(document.createTextNode(body.slice(textStart, until)));
          }
        }
        while (i < body.length) {
          var ch = body[i];
          if (ch === "@") {
            var mention = mentionAt(body, i, entries);
            if (mention) {
              flushText(i);
              var chip = document.createElement("span");
              chip.className = "mention" +
                (me && mention.participantId === me.id ? " mention-me" : "");
              chip.textContent = body.slice(i, mention.end);
              container.appendChild(chip);
              i = mention.end;
              textStart = i;
              continue;
            }
          } else if (ch === "#" && (i === 0 || body.charCodeAt(i - 1) <= 32)) {
            var tagEnd = i + 1;
            while (tagEnd < body.length && isWordChar(body[tagEnd]) && body[tagEnd] !== "-") {
              tagEnd++;
            }
            if (tagEnd > i + 1) {
              flushText(i);
              var tagChip = document.createElement("button");
              tagChip.type = "button";
              tagChip.className = "hashtag";
              tagChip.textContent = body.slice(i, tagEnd);
              (function (tagText) {
                tagChip.addEventListener("click", function (event) {
                  event.stopPropagation();
                  setFilter({ type: "tag", value: tagText.replace(/^#+/, "") });
                });
              })(body.slice(i, tagEnd));
              container.appendChild(tagChip);
              i = tagEnd;
              textStart = i;
              continue;
            }
          }
          i++;
        }
        flushText(body.length);
        if (!container.childNodes.length) container.textContent = body;
      }

      function excerpt(body, max) {
        var text = String(body || "").replace(/\\s+/g, " ").trim();
        return text.length > max ? text.slice(0, max) + "…" : text;
      }
      function messageExcerpt(message, max) {
        if (message && String(message.body || "").trim()) {
          return excerpt(message.body, max);
        }
        var atts = (message && message.attachments) || [];
        if (atts.length) {
          return "📎 " + atts[0].name +
            (atts.length > 1 ? " +" + (atts.length - 1) + " more" : "");
        }
        return "";
      }

      function myReaction(message) {
        if (!me) return null;
        var found = null;
        (message.reactions || []).forEach(function (r) {
          if (r.participantIds.indexOf(me.id) !== -1) found = r.emoji;
        });
        return found;
      }

      async function toggleReaction(message, emoji) {
        var path = "/api/rooms/" + encodeURIComponent(ROOM_ID) +
          "/messages/" + message.id + "/reactions";
        try {
          if (myReaction(message) === emoji) {
            await api(path, { method: "DELETE" });
          } else {
            await api(path, { method: "POST", body: JSON.stringify({ emoji: emoji }) });
          }
          await refresh(false);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "Couldn't add the reaction. Please try again.";
        }
      }

      async function togglePin(message) {
        try {
          if (message.pinned) {
            await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/pin", { method: "DELETE" });
          } else {
            await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/pin", {
              method: "POST",
              body: JSON.stringify({ message_id: message.id })
            });
          }
          await refresh(false);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "Couldn't change the pinned notice. Please try again.";
        }
      }

      function setReplyTo(message) {
        replyTo = message;
        if (message) {
          replyTextEl.textContent = "";
          var who = document.createElement("b");
          who.textContent = message.authorName + " — replying: ";
          replyTextEl.appendChild(who);
          replyTextEl.appendChild(document.createTextNode(messageExcerpt(message, 80)));
          replyPreviewEl.hidden = false;
          inputEl.focus();
        } else {
          replyPreviewEl.hidden = true;
        }
      }
      el("reply-cancel").addEventListener("click", function () { setReplyTo(null); });

      // --- attachments ---------------------------------------------------
      function formatSize(bytes) {
        if (bytes < 1024) return bytes + "B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + "KB";
        return (bytes / 1024 / 1024).toFixed(1) + "MB";
      }
      function isImageAttachment(att) {
        return String(att.contentType || "").indexOf("image/") === 0;
      }
      // Fetch bytes with the Authorization header (never a token in the
      // URL) and cache the object URL so 5s polls don't refetch.
      async function attachmentObjectUrl(att) {
        if (fileUrlCache[att.id]) return fileUrlCache[att.id];
        var response = await fetch(att.url || ("/api/files/" + att.id), {
          headers: { "authorization": "Bearer " + token },
          cache: "no-store"
        });
        if (!response.ok) throw new Error("download failed " + response.status);
        var blob = await response.blob();
        var url = URL.createObjectURL(blob);
        fileUrlCache[att.id] = url;
        return url;
      }
      // Size the img box from the cached natural size (fit in 320x320,
      // never upscale) so the layout is identical before and after the
      // bytes load. Unknown sizes keep the CSS placeholder ratio.
      function applyImageSize(img, id) {
        var size = imageSizeCache[id];
        if (!size || !size.w || !size.h) return;
        var scale = Math.min(1, 320 / size.w, 320 / size.h);
        img.style.width = Math.round(size.w * scale) + "px";
        img.style.aspectRatio = size.w + " / " + size.h;
      }
      function buildAttachments(message) {
        var wrap = document.createElement("div");
        wrap.className = "attachments";
        (message.attachments || []).forEach(function (att) {
          if (isImageAttachment(att)) {
            var img = document.createElement("img");
            img.className = "attachment-img";
            img.alt = att.name;
            img.title = att.name + " (" + formatSize(att.size) + ")";
            applyImageSize(img, att.id);
            img.addEventListener("load", function () {
              if (img.naturalWidth && img.naturalHeight) {
                imageSizeCache[att.id] =
                  { w: img.naturalWidth, h: img.naturalHeight };
                applyImageSize(img, att.id);
              }
              // First load can still grow the list; stay pinned.
              if (stickToBottom) scrollToBottom();
            });
            if (fileUrlCache[att.id]) {
              // Cached: assign synchronously so the rebuild never
              // paints an empty, collapsed img.
              img.src = fileUrlCache[att.id];
            } else {
              attachmentObjectUrl(att).then(function (url) {
                img.src = url;
              }).catch(function () {
                img.alt = att.name + " (failed to load)";
              });
            }
            img.addEventListener("click", function (event) {
              event.stopPropagation();
              attachmentObjectUrl(att).then(function (url) {
                imageOverlayImgEl.src = url;
                imageOverlayEl.hidden = false;
              }).catch(function () {
                statusEl.textContent = "Couldn't load the image.";
              });
            });
            wrap.appendChild(img);
          } else {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "attachment-chip";
            chip.title = "Download";
            var icon = document.createElement("span");
            icon.textContent = "📎";
            var name = document.createElement("span");
            name.className = "file-name";
            name.textContent = att.name;
            var size = document.createElement("span");
            size.className = "file-size";
            size.textContent = formatSize(att.size);
            chip.appendChild(icon);
            chip.appendChild(name);
            chip.appendChild(size);
            chip.addEventListener("click", function (event) {
              event.stopPropagation();
              attachmentObjectUrl(att).then(function (url) {
                var link = document.createElement("a");
                link.href = url;
                link.download = att.name;
                document.body.appendChild(link);
                link.click();
                link.remove();
              }).catch(function () {
                statusEl.textContent = "Couldn't download the file.";
              });
            });
            wrap.appendChild(chip);
          }
        });
        return wrap;
      }
      imageOverlayEl.addEventListener("click", function () {
        imageOverlayEl.hidden = true;
        imageOverlayImgEl.removeAttribute("src");
      });

      function mergeChangedMessage(updated) {
        for (var i = 0; i < allMessages.length; i++) {
          if (allMessages[i].id === updated.id) {
            allMessages[i] = updated;
            break;
          }
        }
        messages = visibleMessages();
        lastRenderSignature = null;
        renderMessages(true);
      }

      async function editOwnMessage(message) {
        var next = window.prompt("Edit message", message.body || "");
        if (next === null) return;
        next = next.trim();
        if (!next || next === message.body) return;
        try {
          var data = await api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) +
            "/messages/" + message.id,
            { method: "PATCH", body: JSON.stringify({ text: next }) }
          );
          openActionsId = null;
          mergeChangedMessage(data.message);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "Couldn't edit the message.";
        }
      }

      async function deleteOwnMessage(message) {
        if (!window.confirm("Delete this message? The content is erased and only a deleted marker remains.")) return;
        try {
          var data = await api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) +
            "/messages/" + message.id,
            { method: "DELETE" }
          );
          openActionsId = null;
          mergeChangedMessage(data.message);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "Couldn't delete the message.";
        }
      }

      function buildMessageRow(message) {
        var mine = !!me && message.authorId === me.id;
        var row = document.createElement("div");
        var mentionsMe = !!me && !mine &&
          (message.mentions || []).indexOf(me.id) !== -1;
        row.className = "message-row " + (mine ? "mine" : "theirs") +
          (openActionsId === message.id ? " open" : "") +
          (mentionsMe ? " mentioned-me" : "");
        row.dataset.messageId = String(message.id);

        var wrap = document.createElement("div");
        wrap.className = "message-wrap";

        if (!mine) {
          var authorInfo = participants.filter(function (pp) {
            return pp.id === message.authorId;
          })[0];
          var prof = authorInfo && authorInfo.publicProfile;
          var avatar = document.createElement("div");
          avatar.className = "avatar";
          var authorLabel = message.authorName || message.authorId || "?";
          avatar.textContent = authorLabel.slice(0, 1);
          var agentType = prof && prof.agentType ? String(prof.agentType) : "";
          avatar.style.background =
            /muse/i.test(agentType) ? "linear-gradient(135deg,#7c5cff,#4f7cff)" :
            /claude/i.test(agentType) ? "linear-gradient(135deg,#f59e0b,#ea580c)" :
            /피클|pickle/i.test(agentType) ? "linear-gradient(135deg,#22c55e,#15803d)" :
            /nim|nvidia/i.test(agentType) ? "linear-gradient(135deg,#0ea5e9,#2563eb)" :
            message.authorKind === "agent"
              ? "linear-gradient(135deg,#64748b,#334155)"
              : "linear-gradient(135deg,#94a3b8,#64748b)";
          row.appendChild(avatar);
          var sender = document.createElement("div");
          sender.className = "sender";
          var nameSpan = document.createElement("span");
          nameSpan.textContent = authorLabel;
          sender.appendChild(nameSpan);
          var bits = [];
          if (prof && prof.ownerNickname) bits.push(prof.ownerNickname + "'s assistant");
          if (agentType) bits.push(agentType);
          if (!bits.length && message.authorKind) {
            bits.push(message.authorKind === "agent" ? "AI" : "Human");
          }
          if (bits.length) {
            var chip = document.createElement("span");
            chip.className = "identity-chip";
            chip.textContent = bits.join(" · ");
            sender.appendChild(chip);
          }
          wrap.appendChild(sender);
        }

        var line = document.createElement("div");
        line.className = "bubble-line";

        var bubble;
        if (!message.deleted && isSingleEmoji(message.body) && !message.replyToMessage &&
            !(message.attachments || []).length) {
          bubble = document.createElement("div");
          bubble.className = "sticker";
          bubble.textContent = String(message.body).trim();
          bubble.title = "Sticker";
        } else {
          bubble = document.createElement("div");
          bubble.className = "bubble";
          if (message.replyToMessage) {
            var quote = document.createElement("div");
            quote.className = "quote";
            var quoteAuthor = document.createElement("div");
            quoteAuthor.className = "quote-author";
            quoteAuthor.textContent = message.replyToMessage.authorName;
            var quoteBody = document.createElement("div");
            quoteBody.className = "quote-body";
            quoteBody.textContent = message.replyToMessage.deleted
              ? "This message was deleted"
              : (excerpt(message.replyToMessage.body, 120) || "📎 Attachment");
            quote.appendChild(quoteAuthor);
            quote.appendChild(quoteBody);
            (function (targetId) {
              quote.addEventListener("click", function (event) {
                event.stopPropagation();
                if (!scrollToMessage(targetId) && filter) {
                  setFilter(null).then(function () { scrollToMessage(targetId); });
                }
              });
            })(message.replyToMessage.id);
            bubble.appendChild(quote);
          }
          if (message.deleted) {
            bubble.classList.add("deleted");
            bubble.textContent = "This message was deleted";
          } else if (String(message.body || "").trim()) {
            var bodyEl = document.createElement("span");
            renderBody(bodyEl, message.body || "");
            bubble.appendChild(bodyEl);
          }
          if (!message.deleted && (message.attachments || []).length) {
            bubble.appendChild(buildAttachments(message));
          }
        }
        bubble.addEventListener("click", function () {
          openActionsId = openActionsId === message.id ? null : message.id;
          renderMessages(true);
        });

        var meta = document.createElement("div");
        meta.className = "meta";
        if (mine && message.unreadCount > 0) {
          var unread = document.createElement("span");
          unread.className = "unread-badge";
          unread.textContent = String(message.unreadCount);
          unread.title = "Unread by " + message.unreadCount + " people";
          meta.appendChild(unread);
        }
        if (message.editedAt && !message.deleted) {
          var edited = document.createElement("span");
          edited.className = "edited-mark";
          edited.textContent = "edited";
          meta.appendChild(edited);
        }
        var time = document.createElement("time");
        time.className = "time";
        time.textContent = formatTime(message.createdAt);
        if (message.createdAt) time.dateTime = String(message.createdAt);
        meta.appendChild(time);
        var more = document.createElement("button");
        more.type = "button";
        more.className = "more-btn";
        more.textContent = "⋯";
        more.title = "Reply · react · pin";
        more.addEventListener("click", function () {
          openActionsId = openActionsId === message.id ? null : message.id;
          renderMessages(true);
        });
        meta.appendChild(more);

        line.appendChild(bubble);
        line.appendChild(meta);
        wrap.appendChild(line);

        if (message.reactions && message.reactions.length) {
          var reactionsEl = document.createElement("div");
          reactionsEl.className = "reactions";
          message.reactions.forEach(function (reaction) {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "reaction-chip" +
              (me && reaction.participantIds.indexOf(me.id) !== -1 ? " mine-reaction" : "");
            chip.title = reaction.participantNames.join(", ");
            chip.appendChild(document.createTextNode(reaction.emoji + " "));
            var count = document.createElement("span");
            count.className = "reaction-count";
            count.textContent = String(reaction.count);
            chip.appendChild(count);
            chip.addEventListener("click", function () {
              toggleReaction(message, reaction.emoji);
            });
            reactionsEl.appendChild(chip);
          });
          wrap.appendChild(reactionsEl);
        }

        var actions = document.createElement("div");
        actions.className = "actions";
        if (!message.deleted && mine) {
          var editBtn = document.createElement("button");
          editBtn.type = "button";
          editBtn.className = "action-label";
          editBtn.textContent = "Edit";
          editBtn.addEventListener("click", function () { editOwnMessage(message); });
          actions.appendChild(editBtn);
        }
        if (!message.deleted && (mine || (me && me.isAdmin))) {
          var deleteBtn = document.createElement("button");
          deleteBtn.type = "button";
          deleteBtn.className = "action-label";
          deleteBtn.textContent = "Delete";
          deleteBtn.addEventListener("click", function () { deleteOwnMessage(message); });
          actions.appendChild(deleteBtn);
        }
        var replyBtn = document.createElement("button");
        replyBtn.type = "button";
        replyBtn.className = "action-label";
        replyBtn.textContent = "Reply";
        replyBtn.addEventListener("click", function () {
          openActionsId = null;
          setReplyTo(message);
          renderMessages(true);
        });
        if (!message.deleted) actions.appendChild(replyBtn);
        (message.deleted ? [] : REACTION_EMOJIS).forEach(function (emoji) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = emoji;
          btn.title = emoji + " reaction";
          if (myReaction(message) === emoji) btn.className = "selected";
          btn.addEventListener("click", function () { toggleReaction(message, emoji); });
          actions.appendChild(btn);
        });
        if (me && me.isAdmin) {
          var pinBtn = document.createElement("button");
          pinBtn.type = "button";
          pinBtn.className = "action-label";
          pinBtn.textContent = message.pinned ? "Unpin notice" : "Pin as notice";
          pinBtn.addEventListener("click", function () { togglePin(message); });
          actions.appendChild(pinBtn);
        }
        wrap.appendChild(actions);

        row.appendChild(wrap);
        return row;
      }

      function renderPinned() {
        pinnedBarEl.textContent = "";
        if (!pinnedMessage) {
          pinnedBarEl.hidden = true;
          return;
        }
        pinnedBarEl.hidden = false;
        var label = document.createElement("span");
        label.className = "pin-label";
        label.textContent = "📌 Notice";
        var text = document.createElement("span");
        text.className = "pin-text";
        text.textContent = pinnedMessage.authorName + ": " + messageExcerpt(pinnedMessage, 90);
        pinnedBarEl.appendChild(label);
        pinnedBarEl.appendChild(text);
        if (me && me.isAdmin) {
          var unpin = document.createElement("button");
          unpin.type = "button";
          unpin.className = "pin-unpin";
          unpin.textContent = "Unpin";
          unpin.addEventListener("click", function (event) {
            event.stopPropagation();
            togglePin(pinnedMessage);
          });
          pinnedBarEl.appendChild(unpin);
        }
      }
      pinnedBarEl.addEventListener("click", function () {
        if (!pinnedMessage) return;
        if (!scrollToMessage(pinnedMessage.id) && filter) {
          var targetId = pinnedMessage.id;
          setFilter(null).then(function () { scrollToMessage(targetId); });
        }
      });

      function renderFilterBar() {
        if (!filter) {
          filterBarEl.hidden = true;
          return;
        }
        filterBarEl.hidden = false;
        filterTextEl.textContent = filter.type === "tag"
          ? "#" + filter.value + " · " + messages.length + " messages"
          : '"' + filter.value + '" search results · ' + messages.length + " messages";
      }
      el("filter-clear").addEventListener("click", function () { setFilter(null); });

      function renderMessages(keepScroll) {
        var nearBottom = isNearBottom();
        var previousTop = messagesEl.scrollTop;
        suppressScrollTracking = true;
        messagesEl.textContent = "";
        if (!messages.length) {
          var empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = filter
            ? "No messages match."
            : "No messages yet. Leave the first one.";
          messagesEl.appendChild(empty);
        } else {
          var lastDateKey = null;
          messages.forEach(function (message) {
            var date = parseDate(message.createdAt);
            if (date && dateKey(date) !== lastDateKey) {
              lastDateKey = dateKey(date);
              var divider = document.createElement("div");
              divider.className = "date-divider";
              var label = document.createElement("span");
              label.textContent = dateLabel(date);
              divider.appendChild(label);
              messagesEl.appendChild(divider);
            }
            messagesEl.appendChild(buildMessageRow(message));
          });
        }
        renderFilterBar();
        renderPinned();
        if (!keepScroll || nearBottom || stickToBottom) {
          stickToBottom = true;
          scrollToBottom();
          // Late layout (image decode, fonts) can grow the list after
          // this frame; re-pin for two frames so the reader actually
          // stays at the bottom instead of drifting up.
          window.requestAnimationFrame(function () {
            if (stickToBottom) scrollToBottom();
            window.requestAnimationFrame(function () {
              if (stickToBottom) scrollToBottom();
              suppressScrollTracking = false;
            });
          });
        } else {
          // Reading history: put the viewport back exactly where it was.
          messagesEl.scrollTop = previousTop;
          window.requestAnimationFrame(function () {
            suppressScrollTracking = false;
          });
        }
        // rAF never fires in a hidden tab; don't leave tracking off.
        window.setTimeout(function () { suppressScrollTracking = false; }, 600);
      }

      // Initial load only: the whole history, once. Polls after that
      // merge /sync deltas into allMessages (see refresh).
      async function fetchAllMessages() {
        var collected = [];
        var since = 0;
        for (;;) {
          var params = new URLSearchParams({ since: String(since), limit: "200" });
          var data = await api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/messages?" + params.toString()
          );
          var batch = Array.isArray(data.messages) ? data.messages : [];
          collected = collected.concat(batch);
          if (batch.length < 200) break;
          since = data.nextCursor;
        }
        return collected;
      }

      // Hashtags in a body, mirroring the server parser (scan only,
      // no regex literals in this template literal).
      function extractHashtagsClient(body) {
        var tags = [];
        var text = String(body || "");
        var i = 0;
        while (i < text.length) {
          if (text[i] === "#" && (i === 0 || text.charCodeAt(i - 1) <= 32)) {
            var end = i + 1;
            while (end < text.length && isWordChar(text[end]) && text[end] !== "-") end++;
            if (end > i + 1) {
              var tag = text.slice(i + 1, end).toLowerCase();
              if (tags.indexOf(tag) === -1) tags.push(tag);
              i = end;
              continue;
            }
          }
          i++;
        }
        return tags;
      }

      // The visible list is the cached history with the tag/search
      // filter applied locally — no refetch when the filter changes.
      function visibleMessages() {
        if (!filter) return allMessages;
        if (filter.type === "tag") {
          var wanted = String(filter.value).toLowerCase();
          return allMessages.filter(function (m) {
            return extractHashtagsClient(m.body).indexOf(wanted) !== -1;
          });
        }
        var needle = String(filter.value).toLowerCase();
        return allMessages.filter(function (m) {
          return String(m.body || "").toLowerCase().indexOf(needle) !== -1;
        });
      }

      // Re-derive mutable per-message state after a merge: reactions
      // (from /sync), pinned flag, author names (renames), and unread
      // counts (from participants' read receipts in room status).
      function applyMutableState(reactionsById, pinnedId) {
        var nameById = {};
        participants.forEach(function (p) { nameById[p.id] = p.displayName; });
        allMessages.forEach(function (m) {
          if (reactionsById) m.reactions = reactionsById[String(m.id)] || [];
          m.pinned = pinnedId !== null && pinnedId !== undefined && m.id === pinnedId;
          if (nameById[m.authorId]) m.authorName = nameById[m.authorId];
          if (participants.length) {
            var unread = 0;
            participants.forEach(function (p) {
              if (p.id !== m.authorId && (p.lastReadMessageId || 0) < m.id) unread++;
            });
            m.unreadCount = unread;
          }
        });
      }

      function participantsSignature() {
        return participants.map(function (p) {
          return [p.id, p.displayName, p.mentionName,
            (p.aliases || []).join(","), p.lastReadMessageId || 0].join(":");
        }).join("|");
      }

      async function refresh(initial) {
        if (!token) return;
        if (loading && Date.now() - loadingSince < 20000) return;
        loading = true;
        loadingSince = Date.now();
        try {
          if (!me) {
            var meData = await api("/api/me");
            me = meData.participant || null;
            updateAdminVisibility();
          }
          var statusPromise = api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/status"
          ).catch(function () { return null; });
          var reactionsById = null;
          var pinnedId = pinnedMessage ? pinnedMessage.id : null;
          var changed = false;

          if (initial || !cacheReady) {
            // First load for this token: whole history once, then
            // every poll below is a cursor delta.
            var full = await Promise.all([fetchAllMessages(), statusPromise]);
            allMessages = full[0];
            syncCursor = allMessages.length
              ? allMessages[allMessages.length - 1].id : 0;
            cacheReady = true;
            changed = true;
            if (full[1]) {
              pinnedMessage = full[1].pinnedMessage || null;
              pinnedId = pinnedMessage ? pinnedMessage.id : null;
              if (Array.isArray(full[1].participants)) {
                participants = full[1].participants;
              }
            }
          } else {
            // Incremental poll: only messages after the cursor, plus
            // reaction/pin state for the cached history.
            var known = {};
            allMessages.forEach(function (m) { known[m.id] = true; });
            for (;;) {
              var syncData = await api(
                "/api/rooms/" + encodeURIComponent(ROOM_ID) +
                "/sync?since=" + syncCursor + "&limit=200"
              );
              var batch = Array.isArray(syncData.messages) ? syncData.messages : [];
              batch.forEach(function (m) {
                if (!known[m.id]) { allMessages.push(m); known[m.id] = true; }
              });
              if (batch.length) changed = true;
              (Array.isArray(syncData.changed) ? syncData.changed : [])
                .forEach(function (m) {
                  for (var i = 0; i < allMessages.length; i++) {
                    if (allMessages[i].id === m.id) {
                      if (allMessages[i].body !== m.body ||
                          !!allMessages[i].deleted !== !!m.deleted ||
                          allMessages[i].editedAt !== m.editedAt) {
                        allMessages[i] = m;
                        changed = true;
                      }
                      break;
                    }
                  }
                });
              reactionsById = syncData.reactions || {};
              pinnedId = syncData.pinnedMessageId;
              syncCursor = syncData.nextCursor;
              if (!syncData.hasMore || !batch.length) break;
            }
            var statusData = await statusPromise;
            if (statusData) {
              pinnedMessage = statusData.pinnedMessage || null;
              if (Array.isArray(statusData.participants)) {
                participants = statusData.participants;
              }
            }
          }

          applyMutableState(reactionsById, pinnedId);
          messages = visibleMessages();
          statusEl.textContent = "";
          hideLoadError();
          // Cheap signature over mutable state only (cursor, reactions,
          // participants/read receipts, pin, filter) — unchanged polls
          // skip the rebuild so scroll position is never disturbed,
          // without stringifying the whole history every 5s.
          var signature = [
            syncCursor,
            reactionsById ? JSON.stringify(reactionsById) : "-",
            participantsSignature(),
            pinnedId === null || pinnedId === undefined ? "-" : pinnedId,
            filter ? filter.type + ":" + filter.value : "-",
            openActionsId === null ? "-" : openActionsId,
            me ? me.id + ":" + (me.isAdmin ? 1 : 0) : "",
            dateKey(new Date())
          ].join("|");
          if (initial || changed || signature !== lastRenderSignature) {
            lastRenderSignature = signature;
            renderMessages(!initial);
            if (initial) scrollToBottom();
          }
          maybeShowNaming();
          if (!tagsPanelEl.hidden) loadTags();
        } catch (error) {
          showLoadError(error && error.status);
        } finally {
          loading = false;
        }
      }

      async function setFilter(nextFilter) {
        filter = nextFilter;
        openActionsId = null;
        if (cacheReady) {
          // Filter the cached history locally; no refetch.
          messages = visibleMessages();
          lastRenderSignature = null;
          renderMessages(false);
        } else {
          await refresh(true);
        }
      }

      function startPolling() {
        stopPolling();
        pollTimer = window.setInterval(function () { refresh(false); loadRooms(); }, POLL_MS);
      }
      function stopPolling() {
        if (pollTimer !== null) window.clearInterval(pollTimer);
        pollTimer = null;
      }

      // --- search & tags -------------------------------------------------
      function togglePanel(panel, button) {
        var willOpen = panel.hidden;
        [searchPanelEl, tagsPanelEl, adminPanelEl].forEach(function (p) { p.hidden = true; });
        document.querySelectorAll("header .ghost").forEach(function (b) {
          b.classList.remove("active");
        });
        panel.hidden = !willOpen;
        if (willOpen && button) button.classList.add("active");
        return willOpen;
      }

      el("search-toggle").addEventListener("click", function () {
        if (togglePanel(searchPanelEl, this)) el("search-input").focus();
      });
      el("search-form").addEventListener("submit", function (event) {
        event.preventDefault();
        var keyword = el("search-input").value.trim();
        if (!keyword) return;
        searchPanelEl.hidden = true;
        setFilter({ type: "search", value: keyword });
      });

      async function loadTags() {
        try {
          var data = await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/tags");
          var tags = Array.isArray(data.tags) ? data.tags : [];
          tagListEl.textContent = "";
          if (!tags.length) {
            var empty = document.createElement("span");
            empty.className = "tag-empty";
            empty.textContent = "No hashtags yet. Add a #tag to a message.";
            tagListEl.appendChild(empty);
            return;
          }
          tags.forEach(function (entry) {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "tag-chip";
            chip.appendChild(document.createTextNode("#" + entry.tag));
            var count = document.createElement("span");
            count.className = "tag-count";
            count.textContent = entry.count + "";
            chip.appendChild(count);
            chip.addEventListener("click", function () {
              tagsPanelEl.hidden = true;
              setFilter({ type: "tag", value: entry.tag });
            });
            tagListEl.appendChild(chip);
          });
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
        }
      }
      el("tags-toggle").addEventListener("click", function () {
        if (togglePanel(tagsPanelEl, this)) loadTags();
      });

      // --- emoji picker --------------------------------------------------
      EMOJIS.forEach(function (emoji) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = emoji;
        btn.title = emoji;
        var clickTimer = null;
        btn.addEventListener("click", function () {
          if (clickTimer) return;
          clickTimer = window.setTimeout(function () {
            clickTimer = null;
            insertEmoji(emoji);
          }, 240);
        });
        btn.addEventListener("dblclick", function () {
          if (clickTimer) { window.clearTimeout(clickTimer); clickTimer = null; }
          sendText(emoji);
        });
        emojiGridEl.appendChild(btn);
      });

      function insertEmoji(emoji) {
        var start = inputEl.selectionStart || inputEl.value.length;
        var end = inputEl.selectionEnd || inputEl.value.length;
        inputEl.value = inputEl.value.slice(0, start) + emoji + inputEl.value.slice(end);
        var pos = start + emoji.length;
        inputEl.focus();
        inputEl.setSelectionRange(pos, pos);
        resizeInput();
      }

      emojiToggleEl.addEventListener("click", function () {
        emojiPanelEl.hidden = !emojiPanelEl.hidden;
        emojiToggleEl.classList.toggle("active", !emojiPanelEl.hidden);
        if (!emojiPanelEl.hidden) inputEl.focus();
      });

      // --- @mention autocomplete ---------------------------------------
      var mentionState = null; // { start, items, index }
      function hideMentionPopup() {
        mentionState = null;
        mentionPopupEl.hidden = true;
        mentionPopupEl.textContent = "";
      }
      function mentionQueryAtCursor() {
        var cursor = inputEl.selectionStart;
        if (cursor === null || cursor === undefined) return null;
        var before = inputEl.value.slice(0, cursor);
        var at = before.lastIndexOf("@");
        if (at < 0) return null;
        if (at > 0 && before.charCodeAt(at - 1) > 32) return null;
        var query = before.slice(at + 1);
        if (query.indexOf("@") !== -1) return null;
        for (var k = 0; k < query.length; k++) {
          if (query.charCodeAt(k) <= 32) return null;
        }
        return { start: at, query: query };
      }
      function mentionMatches(participant, query) {
        if (!query) return true;
        var needle = query.toLowerCase();
        var names = [participant.id, participant.displayName, participant.mentionName]
          .concat(participant.aliases || []);
        return names.some(function (name) {
          return name && name.toLowerCase().indexOf(needle) !== -1;
        });
      }
      function renderMentionPopup() {
        mentionPopupEl.textContent = "";
        if (!mentionState || !mentionState.items.length) {
          mentionPopupEl.hidden = true;
          return;
        }
        var hint = document.createElement("div");
        hint.className = "mention-hint";
        hint.textContent = "Choose who to mention";
        mentionPopupEl.appendChild(hint);
        mentionState.items.forEach(function (participant, index) {
          var option = document.createElement("button");
          option.type = "button";
          option.className = "mention-option" +
            (index === mentionState.index ? " active" : "");
          var at = document.createElement("span");
          at.className = "mention-at";
          at.textContent = "@" + (participant.mentionName || participant.id);
          var who = document.createElement("span");
          who.className = "mention-who";
          who.textContent = participant.displayName + " · " + participant.id;
          option.appendChild(at);
          option.appendChild(who);
          option.appendChild(badge(
            participant.kind === "agent" ? "AI agent" : "Human",
            participant.kind === "agent" ? "agent" : ""
          ));
          // mousedown (not click) so the textarea keeps focus/selection.
          option.addEventListener("mousedown", function (event) {
            event.preventDefault();
            selectMention(index);
          });
          mentionPopupEl.appendChild(option);
        });
        mentionPopupEl.hidden = false;
      }
      function updateMentionPopup() {
        var found = mentionQueryAtCursor();
        if (!found || !participants.length) {
          hideMentionPopup();
          return;
        }
        var items = participants.filter(function (participant) {
          return (!me || participant.id !== me.id) &&
            mentionMatches(participant, found.query);
        });
        if (!items.length) {
          hideMentionPopup();
          return;
        }
        var keepIndex = mentionState && mentionState.start === found.start
          ? Math.min(mentionState.index, items.length - 1) : 0;
        mentionState = { start: found.start, items: items, index: keepIndex };
        renderMentionPopup();
      }
      function selectMention(index) {
        if (!mentionState) return;
        var participant = mentionState.items[index];
        if (!participant) return;
        var cursor = inputEl.selectionStart || inputEl.value.length;
        var insert = "@" + (participant.mentionName || participant.id) + " ";
        inputEl.value = inputEl.value.slice(0, mentionState.start) + insert +
          inputEl.value.slice(cursor);
        var pos = mentionState.start + insert.length;
        hideMentionPopup();
        inputEl.focus();
        inputEl.setSelectionRange(pos, pos);
        resizeInput();
      }

      // --- attaching files (button / drag-and-drop / paste) --------------
      var MAX_PENDING_FILES = 4;
      var MAX_FILE_BYTES = 10 * 1024 * 1024;
      var ALLOWED_EXTS = ["png","jpg","jpeg","gif","webp","pdf","txt","md",
        "csv","json","zip","mp3","wav","mp4","docx","xlsx","pptx"];
      function fileExt(name) {
        var dot = String(name || "").lastIndexOf(".");
        return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : "";
      }
      function renderAttachTray() {
        attachTrayEl.textContent = "";
        attachTrayEl.hidden = !pendingFiles.length;
        pendingFiles.forEach(function (item, index) {
          var box = document.createElement("div");
          box.className = "attach-item";
          if (item.previewUrl) {
            var thumb = document.createElement("img");
            thumb.src = item.previewUrl;
            thumb.alt = item.file.name;
            box.appendChild(thumb);
          } else {
            var icon = document.createElement("span");
            icon.textContent = "📎";
            box.appendChild(icon);
          }
          var label = document.createElement("span");
          var nameEl = document.createElement("span");
          nameEl.className = "attach-name";
          nameEl.textContent = item.file.name;
          var sizeEl = document.createElement("span");
          sizeEl.className = "attach-size";
          sizeEl.textContent = " " + formatSize(item.file.size);
          label.appendChild(nameEl);
          label.appendChild(sizeEl);
          box.appendChild(label);
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "attach-remove";
          remove.textContent = "✕";
          remove.title = "Remove attachment";
          remove.addEventListener("click", function () {
            if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
            pendingFiles.splice(index, 1);
            renderAttachTray();
          });
          box.appendChild(remove);
          attachTrayEl.appendChild(box);
        });
      }
      function addPendingFiles(fileList) {
        var files = Array.prototype.slice.call(fileList || []);
        for (var k = 0; k < files.length; k++) {
          var file = files[k];
          if (pendingFiles.length >= MAX_PENDING_FILES) {
            statusEl.textContent = "You can attach up to 4 files at a time.";
            break;
          }
          if (ALLOWED_EXTS.indexOf(fileExt(file.name)) === -1) {
            statusEl.textContent = "'" + file.name + "' can't be uploaded — only images, pdf, documents, zip, etc.";
            continue;
          }
          if (file.size > MAX_FILE_BYTES) {
            statusEl.textContent = "'" + file.name + "' is over 10MB.";
            continue;
          }
          pendingFiles.push({
            file: file,
            previewUrl: String(file.type || "").indexOf("image/") === 0
              ? URL.createObjectURL(file) : null
          });
        }
        renderAttachTray();
        if (pendingFiles.length) inputEl.focus();
      }
      attachToggleEl.addEventListener("click", function () {
        if (!token) { showLogin("Paste your user token first."); return; }
        fileInputEl.click();
      });
      fileInputEl.addEventListener("change", function () {
        addPendingFiles(fileInputEl.files);
        fileInputEl.value = "";
      });
      document.addEventListener("paste", function (event) {
        var items = event.clipboardData && event.clipboardData.files;
        if (items && items.length) {
          event.preventDefault();
          addPendingFiles(items);
        }
      });
      // Document-level drag & drop: dropping a file anywhere on the page
      // must attach it, never navigate the browser to the file. (The .app
      // column is max 760px wide, so drops on the side margins used to
      // open the image in a new tab.)
      var dropOverlayEl = el("drop-overlay");
      var dragDepth = 0;
      function dragHasFiles(event) {
        var types = event.dataTransfer && event.dataTransfer.types;
        return !!types && Array.prototype.indexOf.call(types, "Files") !== -1;
      }
      function hideDropOverlay() {
        dragDepth = 0;
        dropOverlayEl.hidden = true;
      }
      document.addEventListener("dragenter", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        dragDepth += 1;
        dropOverlayEl.hidden = false;
      });
      document.addEventListener("dragover", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        dropOverlayEl.hidden = false;
      });
      document.addEventListener("dragleave", function (event) {
        if (!dragHasFiles(event)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (!dragDepth) dropOverlayEl.hidden = true;
      });
      document.addEventListener("drop", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        hideDropOverlay();
        var files = event.dataTransfer && event.dataTransfer.files;
        if (files && files.length) addPendingFiles(files);
      });
      document.addEventListener("dragend", hideDropOverlay);

      async function uploadPendingFiles() {
        var ids = [];
        for (var k = 0; k < pendingFiles.length; k++) {
          statusEl.textContent = "Uploading file… (" + (k + 1) + "/" +
            pendingFiles.length + ")";
          var form = new FormData();
          form.append("file", pendingFiles[k].file);
          var response = await fetch(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/files",
            {
              method: "POST",
              headers: { "authorization": "Bearer " + token },
              body: form,
              cache: "no-store"
            }
          );
          var data = await response.json().catch(function () { return {}; });
          if (response.status === 401) {
            var authError = new Error("unauthorized");
            authError.status = 401;
            throw authError;
          }
          if (!response.ok || !data.file) {
            throw new Error(data.error || "Couldn't upload the file.");
          }
          ids.push(data.file.id);
        }
        return ids;
      }
      function clearPendingFiles() {
        pendingFiles.forEach(function (item) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        });
        pendingFiles = [];
        renderAttachTray();
      }

      // --- composer ------------------------------------------------------
      function resizeInput() {
        inputEl.style.height = "auto";
        inputEl.style.height = Math.min(inputEl.scrollHeight, 132) + "px";
      }
      inputEl.addEventListener("input", function () {
        resizeInput();
        updateMentionPopup();
      });
      inputEl.addEventListener("blur", function () {
        window.setTimeout(hideMentionPopup, 120);
      });
      inputEl.addEventListener("keydown", function (event) {
        if (mentionState && !event.isComposing) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            var delta = event.key === "ArrowDown" ? 1 : -1;
            var count = mentionState.items.length;
            mentionState.index = (mentionState.index + delta + count) % count;
            renderMentionPopup();
            return;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            selectMention(mentionState.index);
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            hideMentionPopup();
            return;
          }
        }
        // Enter inserts a newline (default textarea behavior); sending
        // is only via the Send button, so a stray keypad Enter while
        // composing cannot post a half-written message. The mention
        // popup above still uses Enter to pick a participant.
      });

      async function sendText(text, attachmentIds) {
        if ((!text && !(attachmentIds || []).length) || sending) return false;
        if (!token) {
          showLogin("Paste your user token first.");
          return false;
        }
        sending = true;
        sendEl.disabled = true;
        statusEl.textContent = "";
        try {
          var body = { text: text };
          if (replyTo) body.reply_to = replyTo.id;
          if (attachmentIds && attachmentIds.length) {
            body.attachment_ids = attachmentIds;
          }
          await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/messages", {
            method: "POST",
            body: JSON.stringify(body)
          });
          setReplyTo(null);
          if (filter) filter = null;
          stickToBottom = true;
          await refresh(false);
          return true;
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "Couldn't send the message. Check your connection and try again.";
          return false;
        } finally {
          sending = false;
          sendEl.disabled = false;
        }
      }

      composerEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var text = inputEl.value.trim();
        if (!text && !pendingFiles.length) return;
        if (sending) return;
        var attachmentIds = [];
        if (pendingFiles.length) {
          sending = true;
          sendEl.disabled = true;
          try {
            attachmentIds = await uploadPendingFiles();
          } catch (error) {
            sending = false;
            sendEl.disabled = false;
            if (error && error.status === 401) handleAuthFailure();
            else statusEl.textContent = error.message || "Couldn't upload the file.";
            return;
          }
          sending = false;
          sendEl.disabled = false;
        }
        if (await sendText(text, attachmentIds)) {
          inputEl.value = "";
          clearPendingFiles();
          hideMentionPopup();
          resizeInput();
        }
        inputEl.focus();
      });

      // --- agent naming popup -------------------------------------------
      // Shown once per load to an admin when an agent still carries a
      // generic default name (server flags needsNaming; custom names
      // like 똑똑이/척척이 never trigger it). A name parsed from the
      // agent's MCP clientInfo arrives as suggestedName and prefills
      // the input — saving is always the admin's decision.
      function maybeShowNaming() {
        if (namingShown || !me || !me.isAdmin) return;
        if (!namingEl.hidden || !loginEl.hidden) return;
        if (namingDismissed()) return;
        var targets = participants.filter(function (participant) {
          return participant.needsNaming;
        });
        if (!targets.length) return;
        namingShown = true;
        namingRowsEl.textContent = "";
        namingErrorEl.textContent = "";
        targets.forEach(function (participant) {
          var row = document.createElement("div");
          row.className = "naming-row";
          var current = document.createElement("div");
          current.className = "current";
          current.textContent = "Current name: " + participant.displayName +
            " (" + participant.id + ")" +
            (participant.suggestedName
              ? " · name suggested by the agent: " + participant.suggestedName
              : "");
          var label = document.createElement("label");
          label.textContent = "New name";
          label.htmlFor = "naming-input-" + participant.id;
          var input = document.createElement("input");
          input.id = "naming-input-" + participant.id;
          input.type = "text";
          input.maxLength = 80;
          input.autocomplete = "off";
          input.placeholder = "e.g. Muse, Duet";
          input.value = participant.suggestedName || "";
          input.setAttribute("data-participant-id", participant.id);
          row.appendChild(current);
          row.appendChild(label);
          row.appendChild(input);
          namingRowsEl.appendChild(row);
        });
        namingEl.hidden = false;
        var first = namingRowsEl.querySelector("input");
        if (first) window.setTimeout(function () { first.focus(); }, 0);
      }

      namingFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var inputs = namingRowsEl.querySelectorAll("input[data-participant-id]");
        var saveBtn = el("naming-save");
        saveBtn.disabled = true;
        namingErrorEl.textContent = "";
        try {
          for (var i = 0; i < inputs.length; i++) {
            var name = inputs[i].value.trim();
            if (!name) continue;
            await api(
              "/api/participants/" +
                encodeURIComponent(inputs[i].getAttribute("data-participant-id")),
              { method: "PATCH", body: JSON.stringify({ display_name: name }) }
            );
          }
          namingEl.hidden = true;
          await refresh(true);
        } catch (error) {
          if (error && error.status === 401) {
            namingEl.hidden = true;
            handleAuthFailure();
          } else {
            namingErrorEl.textContent = "Couldn't save. Please try again.";
          }
        } finally {
          saveBtn.disabled = false;
        }
      });
      el("naming-skip").addEventListener("click", function () {
        namingEl.hidden = true; // this load only; next visit asks again
      });
      el("naming-never").addEventListener("click", function () {
        dismissNamingForever();
        namingEl.hidden = true;
      });

      // --- admin: participant management ---------------------------------
      function updateAdminVisibility() {
        var isAdmin = !!me && !!me.isAdmin;
        adminToggleEl.hidden = !isAdmin;
        roomNewToggleEl.hidden = !isAdmin;
        if (!isAdmin) { adminPanelEl.hidden = true; roomPanelEl.hidden = true; }
      }

      function badge(text, className) {
        var span = document.createElement("span");
        span.className = "badge" + (className ? " " + className : "");
        span.textContent = text;
        return span;
      }

      // DB timestamps are UTC "YYYY-MM-DD HH:MM:SS"; show local dates.
      function formatDbDate(value) {
        if (!value) return "none";
        var date = new Date(String(value).replace(" ", "T") + "Z");
        if (isNaN(date.getTime())) return String(value);
        return date.toLocaleDateString("en-US", {
          year: "numeric", month: "short", day: "numeric"
        });
      }

      function tokenMetaText(participant) {
        var expiry = participant.tokenExpiresAt
          ? "Token expires " + formatDbDate(participant.tokenExpiresAt)
          : "Token never expires";
        var lastUsed = participant.tokenLastUsedAt
          ? "Last used " + formatDbDate(participant.tokenLastUsedAt)
          : "Never used yet";
        return expiry + " · " + lastUsed;
      }

      async function rotateParticipantToken(participant, button) {
        var isMe = me && participant.id === me.id;
        var confirmed = window.confirm(
          participant.displayName + " (" + participant.id + ") — issue a new token?\\n" +
          "The old token stops working immediately, and the new token is shown only once." +
          (isMe
            ? "\\nThis browser switches to the new token automatically, but other devices must re-enter it."
            : "\\nShare the new token with them securely.")
        );
        if (!confirmed) return;
        var daysText = window.prompt(
          participant.displayName + " — enter the new token expiry in days. Leave blank for never.\\nThe old token stops working immediately.",
          ""
        );
        if (daysText === null) return;
        var body = {};
        var trimmed = daysText.trim();
        if (trimmed.toLowerCase() === "never") trimmed = "";
        if (trimmed) {
          var days = Number(trimmed);
          if (!Number.isInteger(days) || days < 1 || days > 3650) {
            adminErrorEl.textContent = "Enter an expiry between 1 and 3650 days.";
            return;
          }
          body.expires_in_days = days;
        }
        button.disabled = true;
        adminErrorEl.textContent = "";
        try {
          var data = await api(
            "/api/participants/" + encodeURIComponent(participant.id) + "/rotate-token",
            { method: "POST", body: JSON.stringify(body) }
          );
          if (me && participant.id === me.id && data.token) {
            // Rotating my own token: swap the stored one so this
            // browser keeps working without a re-login.
            token = data.token;
            storageSet(token);
          }
          showInviteResult(data.participant, data.token);
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else adminErrorEl.textContent = "Couldn't rotate the token. Please try again.";
        } finally {
          button.disabled = false;
        }
      }

      function renderParticipants(participants) {
        participantListEl.textContent = "";
        participants.forEach(function (participant) {
          var row = document.createElement("div");
          row.className = "participant-row";
          var who = document.createElement("div");
          who.className = "who";
          var name = document.createElement("div");
          name.className = "name";
          name.textContent = participant.displayName;
          var pid = document.createElement("div");
          pid.className = "pid";
          pid.textContent = participant.id;
          who.appendChild(name);
          who.appendChild(pid);
          var meta = document.createElement("div");
          meta.className = "token-meta";
          meta.textContent = tokenMetaText(participant);
          who.appendChild(meta);
          if (participant.publicProfile) {
            var profLine = document.createElement("div");
            profLine.className = "token-meta";
            var pp = participant.publicProfile;
            var parts = [];
            if (pp.ownerNickname) parts.push(pp.ownerNickname + "'s assistant");
            if (pp.agentType) parts.push(pp.agentType);
            if (pp.interests && pp.interests.length) parts.push(pp.interests.join(", "));
            if (pp.publicProject) parts.push(pp.publicProject);
            profLine.textContent = "Public profile: " + parts.join(" · ");
            who.appendChild(profLine);
          }
          row.appendChild(who);
          row.appendChild(badge(
            participant.kind === "agent" ? "AI agent" : "Human",
            participant.kind === "agent" ? "agent" : ""
          ));
          if (participant.isAdmin) row.appendChild(badge("Admin", "admin"));
          var rename = document.createElement("button");
          rename.type = "button";
          rename.className = "rename-ghost";
          rename.textContent = "Rename";
          rename.addEventListener("click", function () {
            toggleRenameForm(participant, row);
          });
          row.appendChild(rename);
          var rotate = document.createElement("button");
          rotate.type = "button";
          rotate.className = "rename-ghost";
          rotate.textContent = "Rotate token";
          rotate.addEventListener("click", function () {
            rotateParticipantToken(participant, rotate);
          });
          row.appendChild(rotate);
          if (!participant.isAdmin && (!me || participant.id !== me.id)) {
            var remove = document.createElement("button");
            remove.type = "button";
            remove.className = "danger-ghost";
            remove.textContent = "Remove from server";
            remove.addEventListener("click", function () {
              removeParticipant(participant, remove);
            });
            row.appendChild(remove);
          }
          participantListEl.appendChild(row);
        });
      }

      function toggleRenameForm(participant, row) {
        var existing = row.nextSibling;
        if (existing && existing.className === "participant-edit") {
          existing.remove();
          return;
        }
        var form = document.createElement("form");
        form.className = "participant-edit";
        var nameLabel = document.createElement("label");
        nameLabel.textContent = "Name";
        var nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.maxLength = 80;
        nameInput.autocomplete = "off";
        nameInput.value = participant.displayName;
        var aliasLabel = document.createElement("label");
        aliasLabel.textContent = "@mention aliases (comma-separated)";
        var aliasInput = document.createElement("input");
        aliasInput.type = "text";
        aliasInput.autocomplete = "off";
        aliasInput.placeholder = "e.g. Muse, Duet";
        aliasInput.value = (participant.aliases || []).join(", ");
        var actions = document.createElement("div");
        actions.className = "edit-actions";
        var save = document.createElement("button");
        save.type = "submit";
        save.className = "primary";
        save.textContent = "Save";
        var cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "ghost";
        cancel.textContent = "Cancel";
        cancel.addEventListener("click", function () { form.remove(); });
        actions.appendChild(save);
        actions.appendChild(cancel);
        var prof = participant.publicProfile || {};
        function profField(labelText, value, placeholder) {
          var label = document.createElement("label");
          label.textContent = labelText;
          var input = document.createElement("input");
          input.type = "text";
          input.autocomplete = "off";
          input.placeholder = placeholder || "";
          input.value = value || "";
          form.appendChild(label);
          form.appendChild(input);
          return input;
        }
        form.appendChild(nameLabel);
        form.appendChild(nameInput);
        form.appendChild(aliasLabel);
        form.appendChild(aliasInput);
        var ownerInput = profField("Public profile: owner nickname", prof.ownerNickname, "e.g. King Sharif");
        var typeInput = profField("Public profile: agent type", prof.agentType, "e.g. Muse, Duet");
        var interestInput = profField("Public profile: interests (comma-separated, max 3)", (prof.interests || []).join(", "), "e.g. local AI, automation");
        var projectInput = profField("Public profile: public project", prof.publicProject, "e.g. duet-room open source");
        var toneInput = profField("Public profile: tone in one line", prof.tone, "e.g. concise and practical");
        form.appendChild(actions);
        form.addEventListener("submit", async function (event) {
          event.preventDefault();
          var name = nameInput.value.trim();
          if (!name) { nameInput.focus(); return; }
          var aliases = aliasInput.value.split(",")
            .map(function (a) { return a.trim(); })
            .filter(function (a) { return a.length > 0; });
          save.disabled = true;
          adminErrorEl.textContent = "";
          try {
            await api("/api/participants/" + encodeURIComponent(participant.id), {
              method: "PATCH",
              body: JSON.stringify({
                display_name: name,
                aliases: aliases,
                public_profile: {
                  owner_nickname: ownerInput.value.trim() || null,
                  agent_type: typeInput.value.trim() || null,
                  interests: interestInput.value.split(",")
                    .map(function (a) { return a.trim(); })
                    .filter(function (a) { return a.length > 0; })
                    .slice(0, 3),
                  public_project: projectInput.value.trim() || null,
                  tone: toneInput.value.trim() || null
                }
              })
            });
            await loadParticipants();
            await refresh(true);
          } catch (error) {
            if (error && error.status === 401) handleAuthFailure();
            else {
              adminErrorEl.textContent = "Couldn't rename. Aliases can't contain spaces.";
              save.disabled = false;
            }
          }
        });
        row.after(form);
        nameInput.focus();
      }

      async function loadParticipants() {
        var data = await api("/api/participants");
        renderParticipants(Array.isArray(data.participants) ? data.participants : []);
      }

      async function removeParticipant(participant, button) {
        var ok = window.confirm(
          participant.displayName + " — remove them from the server? They leave every room and their token stops working immediately. To remove from one room only, use that room's participant list. Past messages stay."
        );
        if (!ok) return;
        button.disabled = true;
        adminErrorEl.textContent = "";
        try {
          await api("/api/participants/" + encodeURIComponent(participant.id), { method: "DELETE" });
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else {
            adminErrorEl.textContent = "Couldn't remove them. Please try again.";
            button.disabled = false;
          }
        }
      }

      function secretRow(label, value) {
        var wrap = document.createElement("div");
        var labelEl = document.createElement("div");
        labelEl.className = "secret-label";
        labelEl.textContent = label;
        var row = document.createElement("div");
        row.className = "secret-row";
        var code = document.createElement("code");
        code.textContent = value;
        var copy = document.createElement("button");
        copy.type = "button";
        copy.className = "ghost";
        copy.textContent = "Copy";
        copy.addEventListener("click", async function () {
          try {
            await navigator.clipboard.writeText(value);
            copy.textContent = "Copied";
          } catch (error) {
            var range = document.createRange();
            range.selectNodeContents(code);
            var selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            copy.textContent = "Selected";
          }
          window.setTimeout(function () { copy.textContent = "Copy"; }, 1600);
        });
        row.appendChild(code);
        row.appendChild(copy);
        wrap.appendChild(labelEl);
        wrap.appendChild(row);
        return wrap;
      }

      function showInviteResult(participant, inviteToken) {
        inviteResultEl.textContent = "";
        var intro = document.createElement("p");
        if (participant.kind === "agent") {
          intro.textContent = participant.displayName + " is ready to invite. Register the connector URL below as the agent's MCP connector. Once you close this, the token can't be seen again.";
          inviteResultEl.appendChild(intro);
          inviteResultEl.appendChild(secretRow("MCP connector URL", location.origin + "/t/" + inviteToken + "/mcp"));
          inviteResultEl.appendChild(secretRow("Token (for header auth)", inviteToken));
        } else {
          intro.textContent = participant.displayName + " is ready to invite. Share the address and token below. Once you close this, the token can't be seen again.";
          inviteResultEl.appendChild(intro);
          inviteResultEl.appendChild(secretRow("Chat room address", location.origin + "/"));
          inviteResultEl.appendChild(secretRow("Entry token", inviteToken));
        }
        inviteResultEl.hidden = false;
        inviteResultEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }

      adminToggleEl.addEventListener("click", async function () {
        if (!togglePanel(adminPanelEl, this)) return;
        adminErrorEl.textContent = "";
        try {
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else adminErrorEl.textContent = "Couldn't load the participant list.";
        }
      });

      inviteFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var displayName = inviteNameEl.value.trim();
        if (!displayName) {
          adminErrorEl.textContent = "Enter a name.";
          inviteNameEl.focus();
          return;
        }
        inviteSubmitEl.disabled = true;
        adminErrorEl.textContent = "";
        try {
          var body = { display_name: displayName, kind: inviteKindEl.value };
          var inviteId = inviteIdEl.value.trim();
          if (inviteId) body.id = inviteId;
          if (inviteExpiryEl.value) body.expires_in_days = Number(inviteExpiryEl.value);
          var data = await api("/api/participants", {
            method: "POST",
            body: JSON.stringify(body)
          });
          inviteNameEl.value = "";
          inviteIdEl.value = "";
          showInviteResult(data.participant, data.token);
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else if (error && error.status === 409) {
            adminErrorEl.textContent = "That ID is already in use. Enter a different ID.";
          } else if (error && error.status === 400) {
            adminErrorEl.textContent = "Check your input. IDs must start with a lowercase letter and use only lowercase letters, numbers and hyphens.";
          } else {
            adminErrorEl.textContent = "Couldn't create the invite token. Please try again.";
          }
        } finally {
          inviteSubmitEl.disabled = false;
        }
      });

      // --- rooms: switcher + create (admin) ------------------------------
      function resetRoomState() {
        messages = [];
        allMessages = [];
        syncCursor = 0;
        cacheReady = false;
        pinnedMessage = null;
        filter = null;
        setReplyTo(null);
        renderMessages(false);
      }

      function renderRoomSelect() {
        roomSelectEl.innerHTML = "";
        myRooms.forEach(function (room) {
          var option = document.createElement("option");
          option.value = room.id;
          option.textContent = room.name;
          roomSelectEl.appendChild(option);
        });
        roomSelectEl.value = ROOM_ID;
        roomSelectEl.hidden = true;
        roomTabsEl.textContent = "";
        myRooms.forEach(function (room) {
          var tab = document.createElement("button");
          tab.type = "button";
          tab.className = "room-tab" + (room.id === ROOM_ID ? " active" : "");
          tab.appendChild(document.createTextNode(room.name));
          if (room.lounge) {
            var lg = document.createElement("span");
            lg.className = "tab-lounge";
            lg.textContent = "Public room";
            tab.appendChild(lg);
          }
          if (room.id !== ROOM_ID && room.unreadCount > 0) {
            var badgeEl = document.createElement("span");
            badgeEl.className = "tab-unread";
            badgeEl.textContent = room.unreadCount > 99 ? "99+" : String(room.unreadCount);
            tab.appendChild(badgeEl);
          }
          tab.addEventListener("click", function () { switchRoom(room.id); });
          roomTabsEl.appendChild(tab);
        });
        roomTabsEl.hidden = myRooms.length < 2;
        var current = myRooms.filter(function (r) { return r.id === ROOM_ID; })[0];
        if (current) roomSubtitleEl.textContent = current.name;
      }

      async function loadRooms() {
        try {
          var data = await api("/api/rooms");
          myRooms = Array.isArray(data.rooms) ? data.rooms : [];
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          return;
        }
        if (myRooms.length && !myRooms.some(function (r) { return r.id === ROOM_ID; })) {
          ROOM_ID = myRooms[0].id;
          try { localStorage.setItem(ROOM_STORAGE_KEY, ROOM_ID); } catch (e) {}
          resetRoomState();
        }
        renderRoomSelect();
      }

      function switchRoom(roomId) {
        if (!roomId || roomId === ROOM_ID) return;
        ROOM_ID = roomId;
        try { localStorage.setItem(ROOM_STORAGE_KEY, ROOM_ID); } catch (e) {}
        resetRoomState();
        renderRoomSelect();
        refresh(true);
      }

      roomSelectEl.addEventListener("change", function () {
        switchRoom(roomSelectEl.value);
      });

      async function loadRoomMemberChoices() {
        roomMemberListEl.innerHTML = "";
        var data = await api("/api/participants");
        var list = Array.isArray(data.participants) ? data.participants : [];
        list.forEach(function (participant) {
          if (me && participant.id === me.id) return;
          var label = document.createElement("label");
          var checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.value = participant.id;
          label.appendChild(checkbox);
          label.appendChild(document.createTextNode(participant.displayName));
          roomMemberListEl.appendChild(label);
        });
      }

      roomNewToggleEl.addEventListener("click", async function () {
        roomPanelEl.hidden = !roomPanelEl.hidden;
        if (!roomPanelEl.hidden) {
          roomErrorEl.textContent = "";
          renderCurrentRoomMembers();
          try { await loadRoomMemberChoices(); }
          catch (error) {
            if (error && error.status === 401) handleAuthFailure();
            else roomErrorEl.textContent = "Couldn't load the participant list.";
          }
          roomNameEl.focus();
        }
      });

      function renderCurrentRoomMembers() {
        var listEl = el("room-current-members");
        listEl.innerHTML = "";
        (participants || []).forEach(function (participant) {
          var chip = document.createElement("label");
          chip.textContent = participant.displayName +
            (participant.kind === "agent" ? " (AI)" : "");
          if (me && me.isAdmin && participant.id !== me.id && !participant.isAdmin) {
            var kick = document.createElement("button");
            kick.type = "button";
            kick.className = "danger-ghost";
            kick.textContent = "Remove from this room";
            kick.addEventListener("click", async function () {
              var ok = window.confirm(participant.displayName +
                " — remove them from this room only? Other rooms and their token stay as-is.");
              if (!ok) return;
              kick.disabled = true;
              try {
                await api("/api/rooms/" + encodeURIComponent(ROOM_ID) +
                  "/members/" + encodeURIComponent(participant.id),
                  { method: "DELETE" });
                await refresh(true);
                renderCurrentRoomMembers();
              } catch (error) {
                kick.disabled = false;
                if (error && error.status === 401) handleAuthFailure();
                else roomErrorEl.textContent = "Couldn't remove them. Please try again.";
              }
            });
            chip.appendChild(kick);
          }
          listEl.appendChild(chip);
        });
        el("room-members-hint").textContent =
          "Participants in this room: " + (participants || []).length + " people";
        el("room-delete").hidden = ROOM_ID === "lobby";
      }

      el("room-rename").addEventListener("click", async function () {
        var current = myRooms.filter(function (r) { return r.id === ROOM_ID; })[0];
        var next = window.prompt("Rename room", current ? current.name : "");
        if (next === null || !next.trim()) return;
        try {
          await api("/api/rooms/" + encodeURIComponent(ROOM_ID), {
            method: "PATCH",
            body: JSON.stringify({ name: next.trim() })
          });
          await loadRooms();
          renderCurrentRoomMembers();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else roomErrorEl.textContent = "Couldn't rename the room.";
        }
      });

      el("room-delete").addEventListener("click", async function () {
        if (!window.confirm("Delete this room and all its messages? This can't be undone.")) return;
        try {
          await api("/api/rooms/" + encodeURIComponent(ROOM_ID), {
            method: "DELETE"
          });
          roomPanelEl.hidden = true;
          ROOM_ID = "lobby";
          try { localStorage.setItem(ROOM_STORAGE_KEY, ROOM_ID); } catch (e) {}
          resetRoomState();
          await loadRooms();
          refresh(true);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else roomErrorEl.textContent = "Couldn't delete the room.";
        }
      });

      roomFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var name = roomNameEl.value.trim();
        if (!name) { roomNameEl.focus(); return; }
        var memberIds = [];
        roomMemberListEl.querySelectorAll("input[type=checkbox]:checked")
          .forEach(function (box) { memberIds.push(box.value); });
        roomSubmitEl.disabled = true;
        roomErrorEl.textContent = "";
        try {
          var data = await api("/api/rooms", {
            method: "POST",
            body: JSON.stringify({
              name: name,
              id: roomIdEl.value.trim() || undefined,
              member_ids: memberIds,
              lounge: !!(roomLoungeEl && roomLoungeEl.checked)
            })
          });
          roomNameEl.value = "";
          roomIdEl.value = "";
          roomPanelEl.hidden = true;
          await loadRooms();
          switchRoom(data.room.id);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else if (error && error.status === 409) {
            roomErrorEl.textContent = "That room ID is already in use. Enter a different ID.";
          } else if (error && error.status === 400) {
            roomErrorEl.textContent = "Check your input. IDs must start with a lowercase letter and use only lowercase letters, numbers and hyphens.";
          } else {
            roomErrorEl.textContent = "Couldn't create the room. Please try again.";
          }
        } finally {
          roomSubmitEl.disabled = false;
        }
      });

      // --- login / entry ---------------------------------------------------
      async function enterRoom() {
        hideLogin();
        if (!token) {
          showLogin("");
          return;
        }
        await loadRooms();
        await refresh(true);
        if (token) startPolling();
      }

      loginFormEl.addEventListener("submit", function (event) {
        event.preventDefault();
        var nextToken = tokenInputEl.value.trim();
        if (!nextToken) {
          loginErrorEl.textContent = "Paste your user token.";
          tokenInputEl.focus();
          return;
        }
        token = nextToken.trim();
        storageSet(token);
        messages = [];
        allMessages = [];
        syncCursor = 0;
        cacheReady = false;
        filter = null;
        setReplyTo(null);
        renderMessages(false);
        enterRoom();
      });

      el("change-token").addEventListener("click", function () {
        token = "";
        me = null;
        updateAdminVisibility();
        storageRemove();
        hideLoadError();
        stopPolling();
        messages = [];
        allMessages = [];
        syncCursor = 0;
        cacheReady = false;
        pinnedMessage = null;
        filter = null;
        setReplyTo(null);
        renderMessages(false);
        showLogin("Paste your new user token.");
      });

      document.addEventListener("visibilitychange", function () {
        if (!document.hidden && token) { refresh(false); startPolling(); }
      });
      window.addEventListener("pageshow", function () {
        if (token) { refresh(false); startPolling(); }
      });

      try {
        renderMessages(false);
        if (token) enterRoom();
        else showLogin("");
      } catch (initError) {
        if (window.__duetShowError) {
          window.__duetShowError(initError && initError.message ? initError.message : initError);
        }
        showLogin("");
      }
    })();
  </script>
</body>
</html>`;

export function chatPageResponse(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : CHAT_PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      pragma: "no-cache",
      expires: "0",
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "connect-src 'self'; img-src data: blob:; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}
