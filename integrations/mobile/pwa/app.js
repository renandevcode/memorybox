/* global document, window, URL, URLSearchParams, fetch, sessionStorage, localStorage, navigator */
'use strict';

const HUB_URL_STORAGE_KEY = 'memorybox_capture_hub_url';
const HUB_TOKEN_SESSION_KEY = 'memorybox_capture_session_token';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function validateHubUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return null;
    }
    if (parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/+$/, '');
    }
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return parsed.toString().replace(/\/+$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

function setStatus(el, message, kind) {
  el.textContent = message;
  el.className = kind;
}

function hydrateFromShareParams() {
  const params = new URLSearchParams(window.location.search);
  const sharedTitle = params.get('title') || '';
  const sharedText = params.get('text') || '';
  const sharedUrl = params.get('url') || '';

  const titleInput = document.getElementById('note-title');
  const textInput = document.getElementById('note-text');
  const urlInput = document.getElementById('note-url');

  if (sharedTitle && titleInput) {
    titleInput.value = sharedTitle.slice(0, 200);
  }
  if (sharedUrl && urlInput) {
    urlInput.value = sharedUrl.slice(0, 1000);
  }
  if (textInput) {
    const combined = sharedText || sharedTitle || sharedUrl;
    if (combined) {
      textInput.value = combined.slice(0, 8000);
    }
  }
}

function initCaptureApp() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const form = document.getElementById('capture-form');
  const statusEl = document.getElementById('status');
  const submitBtn = document.getElementById('submit-btn');
  const hubUrlInput = document.getElementById('hub-url');
  const hubTokenInput = document.getElementById('hub-token');
  const detailsEl = document.getElementById('connection-details');

  const savedHubUrl = localStorage.getItem(HUB_URL_STORAGE_KEY) || '';
  const savedToken = sessionStorage.getItem(HUB_TOKEN_SESSION_KEY) || '';
  if (savedHubUrl) {
    hubUrlInput.value = savedHubUrl;
  }
  if (savedToken) {
    hubTokenInput.value = savedToken;
  }
  if (savedHubUrl && savedToken && detailsEl) {
    detailsEl.open = false;
  }

  hydrateFromShareParams();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const validHubUrl = validateHubUrl(hubUrlInput.value);
    if (!validHubUrl) {
      setStatus(
        statusEl,
        'Sync Hub URL must use https:// (http:// is allowed only for localhost).',
        'err',
      );
      return;
    }

    const token = hubTokenInput.value.trim();
    if (!token) {
      setStatus(statusEl, 'Bearer session token is required.', 'err');
      return;
    }

    const text = document.getElementById('note-text').value.trim();
    if (!text) {
      setStatus(statusEl, 'Note text is required.', 'err');
      return;
    }

    localStorage.setItem(HUB_URL_STORAGE_KEY, validHubUrl);
    sessionStorage.setItem(HUB_TOKEN_SESSION_KEY, token);

    const title = document.getElementById('note-title').value.trim();
    const url = document.getElementById('note-url').value.trim();
    const projectId = document.getElementById('project-id').value.trim();
    const epistemicType = document.getElementById('epistemic-type').value;

    const payload = {
      text,
      epistemic_type: epistemicType,
      source: 'pwa-share',
    };
    if (title) {
      payload.title = title;
    }
    if (url) {
      payload.url = url;
    }
    if (projectId) {
      payload.project_id = projectId;
    }

    submitBtn.disabled = true;
    setStatus(statusEl, 'Sending to Sync Hub...', '');

    try {
      const response = await fetch(`${validHubUrl}/v1/capture/note`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const code = typeof body.code === 'string' ? body.code : `HTTP_${response.status}`;
        const msg = typeof body.message === 'string' ? body.message : 'Capture failed.';
        setStatus(statusEl, `[${code}] ${msg}`, 'err');
        return;
      }

      document.getElementById('note-text').value = '';
      document.getElementById('note-title').value = '';
      document.getElementById('note-url').value = '';
      setStatus(
        statusEl,
        `Proposed ${body.scope} ${body.epistemic_type} ${body.id} (lifecycle=${body.lifecycle})`,
        'ok',
      );
    } catch {
      setStatus(
        statusEl,
        'Network or CORS error. Confirm Sync Hub URL and SYNC_HUB_CORS_ORIGINS.',
        'err',
      );
    } finally {
      submitBtn.disabled = false;
    }
  });
}

document.addEventListener('DOMContentLoaded', initCaptureApp);
