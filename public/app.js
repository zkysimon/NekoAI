import { readChatStream } from './chat-stream.js';
import { createConversationStore } from './conversation-store.js?v=20261214c';

const STORAGE_KEY = 'nekoai.conversations';
const ACCESS_KEY_STORAGE = 'nekoai.accessKey';
const MODEL_STORAGE = 'nekoai.selectedModel';
const API_BASE_URL = (window.NEKOAI_CONFIG?.API_BASE_URL || '').replace(/\/$/, '');
const MAX_ATTACHMENT_SIZE = 15 * 1024 * 1024;
const MAX_CONTEXT_CHARS = 256 * 1024;
const MAX_STORED_TRACE_ITEMS = 8;
const MAX_STORED_TEXT_CHARS = 400;
const MAX_STORED_SOURCES = 5;
const MAX_DOC_IMAGES = 12;
const MAX_DOC_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_PDF_PAGES = 10;
const PDF_RENDER_SCALE = 1.6;
const MAX_PDF_CANVAS_EDGE = 2048;
const PDFJS_BASE_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/';
const ATTACHMENT_LIBRARIES = {
  JSZip: [
    'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
    'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG',
  ],
  mammoth: [
    'https://cdn.jsdelivr.net/npm/mammoth@1.13.0/mammoth.browser.min.js',
    'sha384-8NWE3bZDrmRI4IePMoQaEoLhAQ1MmRMJkdNgnGiHRFanTqsFKr0TmK6aSZvFJ/PO',
  ],
  XLSX: [
    'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
    'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT',
  ],
};
const attachmentScripts = new Map();
let pdfLibrary;

const regenerating = new WeakMap();
function sanitizeForStorage(conversation) {
  const previous = regenerating.get(conversation);
  if (!previous) return sanitizeConversation(conversation);
  const messages = [...conversation.messages];
  messages[previous.index] = previous.message;
  return sanitizeConversation({ ...conversation, messages });
}
const conversationStore = createConversationStore(STORAGE_KEY, sanitizeForStorage, localStorage, navigator.locks);
const state = {
  conversations: [],
  historyReadOnly: false,
  activeId: null,
  models: [],
  selectedModel: localStorage.getItem(MODEL_STORAGE) || '',
  sending: false,
  savingRequest: false,
  abortController: null,
  loadingAttachments: false,
  pendingAttachments: [],
  authenticated: false,
  conversionAvailable: true,
  mcpTools: [],
  mcpLoaded: false,
};

const loginScreenEl = document.getElementById('loginScreen');
const appShellEl = document.getElementById('appShell');
const loginFormEl = document.getElementById('loginForm');
const loginAccessKeyInputEl = document.getElementById('loginAccessKeyInput');
const loginErrorEl = document.getElementById('loginError');
const conversationListEl = document.getElementById('conversationList');
const messagesEl = document.getElementById('messages');
const chatFormEl = document.getElementById('chatForm');
const messageInputEl = document.getElementById('messageInput');
const newChatBtnEl = document.getElementById('newChatBtn');
const sendBtnEl = document.getElementById('sendBtn');
const composerHintEl = document.getElementById('composerHint');
const clearAllBtnEl = document.getElementById('clearAllBtn');
const modelDropdownEl = document.getElementById('modelDropdown');
const modelDropdownButtonEl = document.getElementById('modelDropdownButton');
const modelDropdownMenuEl = document.getElementById('modelDropdownMenu');
const modelDropdownLabelEl = document.getElementById('modelDropdownLabel');
const mobileSidebarToggleEl = document.getElementById('mobileSidebarToggle');
const mobileSidebarBackdropEl = document.getElementById('mobileSidebarBackdrop');
const fileInputEl = document.getElementById('fileInput');
const attachBtnEl = document.getElementById('attachBtn');
const attachmentListEl = document.getElementById('attachmentList');
const stopBtnEl = document.getElementById('stopBtn');
const scrollBottomBtnEl = document.getElementById('scrollBottomBtn');
const exportBtnEl = document.getElementById('exportBtn');
const modalRootEl = document.getElementById('modalRoot');
const modalBackdropEl = document.getElementById('modalBackdrop');
const modalCardEl = document.getElementById('modalCard');
const modalIconEl = document.getElementById('modalIcon');
const modalTitleEl = document.getElementById('modalTitle');
const modalBodyEl = document.getElementById('modalBody');
const modalActionsEl = document.getElementById('modalActions');
const toastRootEl = document.getElementById('toastRoot');

// 上一次渲染的会话 id：用于区分「切换会话」和「同一会话流式更新」
let lastRenderedConversationId = null;
let pendingMessageFrame = null;
const messageRows = new Map();

async function boot() {
  applyThemeByTime();

  const savedKey = localStorage.getItem(ACCESS_KEY_STORAGE) || '';
  loginAccessKeyInputEl.value = savedKey;
  const storageWarning = await loadConversations();

  if (!state.conversations.length && !state.historyReadOnly) {
    const id = createConversation();
    state.activeId = id;
  } else {
    state.activeId = state.conversations[0]?.id ?? null;
  }

  bindEvents();
  autoResizeTextarea();
  renderConversationList();
  renderMessages();
  renderAttachments();
  renderModelDropdown();
  updateSendingState();

  if (savedKey) {
    loginWithKey(savedKey, false);
  } else {
    showLogin();
  }
  if (storageWarning) showToast(storageWarning, 'warn');
}

function bindEvents() {
  loginFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = loginAccessKeyInputEl.value.trim();
    if (!key) {
      setLoginError('请先输入访问密钥');
      return;
    }
    await loginWithKey(key, true);
  });

  newChatBtnEl.addEventListener('click', () => {
    if (rejectReadOnlyAction() || state.savingRequest) return;
    state.activeId = createConversation();
    persistConversations();
    renderConversationList();
    renderMessages();
    renderModelDropdown();
    focusComposer();
  });

  clearAllBtnEl.addEventListener('click', async () => {
    if (rejectReadOnlyAction() || state.sending || !state.conversations.length) return;
    const ids = state.conversations.map(({ id }) => id);
    const confirmed = await confirmDialog({
      icon: '🗑️',
      title: '清空全部会话',
      message: `将删除全部 ${state.conversations.length} 个会话，此操作无法恢复。`,
      confirmLabel: '全部清空',
      danger: true,
    });
    if (!confirmed || state.sending) return;

    if (!await persistConversations({ remove: ids, clear: true })) return;
    state.activeId = createConversation();
    renderConversationList();
    renderMessages();
    renderModelDropdown();
    focusComposer();
    showToast('已清空全部会话', 'success');
  });

  modelDropdownButtonEl.addEventListener('click', () => {
    if (!state.models.length) return;
    const expanded = modelDropdownEl.classList.toggle('open');
    modelDropdownButtonEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  });

  document.addEventListener('click', (event) => {
    if (!modelDropdownEl.contains(event.target)) {
      modelDropdownEl.classList.remove('open');
      modelDropdownButtonEl.setAttribute('aria-expanded', 'false');
    }
  });

  mobileSidebarToggleEl?.addEventListener('click', () => {
    appShellEl.classList.add('mobile-sidebar-open');
    mobileSidebarBackdropEl?.classList.remove('hidden');
  });

  mobileSidebarBackdropEl?.addEventListener('click', () => {
    closeMobileSidebar();
  });


  attachBtnEl.addEventListener('click', () => {
    if (!rejectReadOnlyAction()) fileInputEl.click();
  });

  fileInputEl.addEventListener('change', async () => {
    if (rejectReadOnlyAction() || state.loadingAttachments || state.sending) return;
    const files = Array.from(fileInputEl.files || []);
    if (!files.length) return;
    const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE) || '';
    fileInputEl.value = '';
    state.loadingAttachments = true;
    updateSendingState();
    try {
      await addPendingFiles(files, accessKey);
    } finally {
      state.loadingAttachments = false;
      updateSendingState();
    }
  });

  stopBtnEl.addEventListener('click', () => {
    if (state.abortController) {
      stopBtnEl.disabled = true;
      state.abortController.abort();
    }
  });

  scrollBottomBtnEl.addEventListener('click', () => {
    scrollMessagesToBottom();
  });

  // 往上翻时浮出「回到底部」按钮
  messagesEl.addEventListener('scroll', updateScrollBottomButton, { passive: true });
  messagesEl.addEventListener('click', (event) => {
    const button = event.target.closest('.copy-code-btn');
    if (!button) return;
    const code = button.previousElementSibling?.querySelector('code');
    if (code) copyToClipboard(button, code.textContent);
  });
  window.addEventListener('resize', updateScrollBottomButton);

  exportBtnEl.addEventListener('click', () => {
    exportConversation();
  });

  modalBackdropEl?.addEventListener('click', () => {
    if (modalRootEl.dataset.dismissible === '1') closeModal(false);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modalRootEl.classList.contains('hidden')) {
      if (modalRootEl.dataset.dismissible === '1') closeModal(false);
    }
  });

  messageInputEl.addEventListener('input', () => {
    autoResizeTextarea();
  });

  messageInputEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      chatFormEl.requestSubmit();
    }
  });

  chatFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (rejectReadOnlyAction() || state.sending || state.loadingAttachments) return;

    const text = messageInputEl.value.trim();
    if (!text && !state.pendingAttachments.length) return;

    const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE) || '';
    if (!accessKey) {
      showLogin();
      return;
    }

    const model = state.selectedModel;
    if (!model) {
      noticeDialog({ title: '没有可用模型', message: '当前没有可用模型，请先刷新页面重新加载模型列表。' });
      return;
    }

    const contextSize = estimateContextSize(getActiveConversation(), text);
    if (contextSize > MAX_CONTEXT_CHARS) {
      const startNew = await confirmDialog({
        icon: '📏',
        title: '会话过长',
        message:
          `当前会话内容约 ${formatBytes(contextSize)}，已超过 ${formatBytes(MAX_CONTEXT_CHARS)} 上限。\n\n` +
          '继续发送可能失败或产生高额费用，建议新开一个会话。是否现在新建会话？',
        confirmLabel: '新建会话',
        cancelLabel: '继续发送',
        danger: false,
      });
      if (startNew) {
        state.activeId = createConversation();
        persistConversations();
        renderConversationList();
        renderMessages();
        renderModelDropdown();
        focusComposer();
        return;
      }
    }

    const conversation = getActiveConversation();
    if (!conversation || rejectReadOnlyAction() || state.sending || state.loadingAttachments) return;
    const previous = { updatedAt: conversation.updatedAt, model: conversation.model, title: conversation.title };
    const messageCount = conversation.messages.length;
    conversation.updatedAt = Date.now();
    conversation.model = model;

    const userMessage = {
      role: 'user',
      content: text,
      createdAt: Date.now(),
      attachments: state.pendingAttachments.map((item) => ({
        name: item.name,
        type: item.type,
        size: item.size,
        kind: item.kind,
        imageCount: item.images.length,
      })),
    };

    conversation.messages.push(userMessage);

    if (!conversation.title || conversation.title === '新会话') {
      conversation.title = (text || state.pendingAttachments[0]?.name || '新会话').slice(0, 24);
    }

    const assistantMessage = { role: 'assistant', content: '', createdAt: Date.now() };
    conversation.messages.push(assistantMessage);

    const pendingAttachments = [...state.pendingAttachments];
    await generateReply(accessKey, model, conversation, assistantMessage, pendingAttachments, {
      rollback() {
        conversation.messages.length = messageCount;
        Object.assign(conversation, previous);
      },
      accept() {
        state.pendingAttachments = [];
        renderAttachments();
        messageInputEl.value = '';
        autoResizeTextarea();
      },
    });
  });
}

async function loginWithKey(key, surfaceError = true) {
  setLoginError('');
  loginAccessKeyInputEl.value = key;

  try {
    const response = await fetch(`${API_BASE_URL}/api/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.error || '访问密钥无效');
    }

    if (!state.historyReadOnly) localStorage.setItem(ACCESS_KEY_STORAGE, key);
    state.authenticated = true;
    state.models = Array.isArray(data.models) ? data.models : [];
    const activeConversation = getActiveConversation();
    const preferred = activeConversation?.model || state.selectedModel;
    state.selectedModel = state.models.find((item) => item.id === preferred)?.id || state.models[0]?.id || '';
    if (!state.historyReadOnly) localStorage.setItem(MODEL_STORAGE, state.selectedModel);
    renderModelDropdown();
    showApp();
    focusComposer();
    refreshServerConfig(key);
    return true;
  } catch (error) {
    state.authenticated = false;
    state.models = [];
    state.selectedModel = '';
    if (!state.historyReadOnly) {
      localStorage.removeItem(MODEL_STORAGE);
      localStorage.removeItem(ACCESS_KEY_STORAGE);
    }
    renderModelDropdown();
    if (surfaceError) {
      setLoginError(error.message || '登录失败');
      showLogin();
    }
    return false;
  }
}

function showLogin() {
  loginScreenEl.classList.remove('hidden');
  appShellEl.classList.add('hidden');
}

function showApp() {
  loginScreenEl.classList.add('hidden');
  appShellEl.classList.remove('hidden');
  // 登录/进入后默认贴底，避免长会话停在最上面（尤其手机端）
  scrollMessagesToBottom();
}

function closeMobileSidebar() {
  appShellEl.classList.remove('mobile-sidebar-open');
  mobileSidebarBackdropEl?.classList.add('hidden');
}

function setLoginError(text) {
  loginErrorEl.textContent = text || '';
}


async function refreshServerConfig(key) {
  try {
    const response = await fetch(`${API_BASE_URL}/api/config`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (data?.documentConversion) {
      state.conversionAvailable = Boolean(data.documentConversion.enabled);
    }
    if (data?.mcp?.enabled === false) state.mcpLoaded = true;
    else ensureMcpTools(key);
  } catch {
    // 配置读取失败时保持默认可用
  }
}

function renderModelDropdown() {
  const activeConversation = getActiveConversation();
  if (activeConversation?.model && state.models.find((item) => item.id === activeConversation.model)) {
    state.selectedModel = activeConversation.model;
  }

  const current = state.models.find((item) => item.id === state.selectedModel);
  modelDropdownLabelEl.textContent = current?.label || current?.id || '选择模型';
  modelDropdownMenuEl.innerHTML = '';
  modelDropdownButtonEl.disabled = state.historyReadOnly || !state.models.length;
  modelDropdownButtonEl.setAttribute('aria-expanded', modelDropdownEl.classList.contains('open') ? 'true' : 'false');

  if (!state.models.length) {
    modelDropdownEl.classList.remove('open');
    modelDropdownButtonEl.setAttribute('aria-expanded', 'false');
    const empty = document.createElement('div');
    empty.className = 'model-option empty';
    empty.textContent = '暂无模型';
    modelDropdownMenuEl.appendChild(empty);
    return;
  }

  state.models.forEach((model) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `model-option${model.id === state.selectedModel ? ' active' : ''}`;
    button.textContent = model.label || model.id;
    button.addEventListener('click', () => {
      if (rejectReadOnlyAction()) return;
      state.selectedModel = model.id;
      localStorage.setItem(MODEL_STORAGE, model.id);
      const conversation = getActiveConversation();
      if (conversation) {
        conversation.model = model.id;
        conversation.updatedAt = Date.now();
        persistConversations();
        renderConversationList();
      }
      modelDropdownEl.classList.remove('open');
      modelDropdownButtonEl.setAttribute('aria-expanded', 'false');
      renderModelDropdown();
    });
    modelDropdownMenuEl.appendChild(button);
  });
}

async function addPendingFiles(files, accessKey) {
  for (const file of files) {
    if (file.size > MAX_ATTACHMENT_SIZE) {
      showToast(`${file.name} 超过 15MB，已跳过`, 'warn');
      continue;
    }

    const kind = getAttachmentKind(file);
    let dataUrl = '';
    let parsedText = null;
    let parseError = null;
    let images = [];

    try {
      if (kind === 'image') {
        dataUrl = await readFileAsDataURL(file);
      } else if (kind === 'archive') {
        parsedText = await extractArchiveText(file);
      } else if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
        const result = await extractOfficeContent(file, kind);
        parsedText = result.text;
        images = result.images;
      } else if (kind === 'pdf') {
        const result = await extractPdfContent(file);
        parsedText = result.text;
        images = result.images;
      } else if (kind === 'document') {
        parsedText = await extractServerDocument(file, accessKey);
      } else if (kind === 'text') {
        parsedText = await file.text();
      }
    } catch (err) {
      parseError = err.message || String(err);
      console.warn('附件解析失败', file.name, err);
    }

    state.pendingAttachments.push({
      id: crypto.randomUUID(),
      name: file.name,
      type: file.type || 'application/octet-stream',
      size: file.size,
      kind,
      dataUrl,
      parsedText,
      parseError,
      images,
    });
  }

  renderAttachments();
}

// 仅在对应类型首次上传时下载；失败不缓存，下一次选择文件可以重试。
function loadAttachmentScript(name) {
  if (window[name]) return Promise.resolve(window[name]);
  if (!attachmentScripts.has(name)) {
    const [url, integrity] = ATTACHMENT_LIBRARIES[name];
    const loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.integrity = integrity;
      script.crossOrigin = 'anonymous';
      script.onload = () => window[name] ? resolve(window[name]) : reject(new Error(`解析组件不可用：${name}`));
      script.onerror = () => {
        script.remove();
        reject(new Error(`无法加载解析组件：${name}`));
      };
      document.head.appendChild(script);
    }).catch((error) => {
      attachmentScripts.delete(name);
      throw error;
    });
    attachmentScripts.set(name, loading);
  }
  return attachmentScripts.get(name);
}

async function extractOfficeContent(file, kind) {
  const arrayBuffer = await file.arrayBuffer();

  if (kind === 'docx') {
    const mammoth = await loadAttachmentScript('mammoth');
    const result = await mammoth.extractRawText({ arrayBuffer });
    const images = await extractZipImages(arrayBuffer, /^word\/media\//i);
    return { text: (result.value || '').trim() || null, images };
  }

  if (kind === 'xlsx') {
    const xlsx = await loadAttachmentScript('XLSX');
    return {
      text: extractSpreadsheetText(xlsx, arrayBuffer),
      images: await extractZipImages(arrayBuffer, /^xl\/media\//i),
    };
  }

  if (kind === 'pptx') {
    const { text, mediaOrder } = await extractPptxContent(arrayBuffer);
    const images = await extractZipImages(arrayBuffer, /^ppt\/media\//i, mediaOrder);
    return { text, images };
  }

  return { text: null, images: [] };
}

function extractSpreadsheetText(xlsx, arrayBuffer) {
  const workbook = xlsx.read(arrayBuffer, { type: 'array' });
  const chunks = [];
  workbook.SheetNames.forEach((sheetName) => {
    const csv = xlsx.utils.sheet_to_csv(workbook.Sheets[sheetName]);
    if (csv.trim()) chunks.push(`## Sheet: ${sheetName}\n${csv}`);
  });
  return chunks.join('\n\n').trim() || null;
}

// 提取 pptx 文字，并按「第几页用了哪张图」返回媒体文件顺序
async function extractPptxContent(arrayBuffer) {
  const JSZip = await loadAttachmentScript('JSZip');
  const zip = await JSZip.loadAsync(arrayBuffer);
  const slidePaths = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => slideNumber(a) - slideNumber(b));

  const slides = [];
  const mediaOrder = [];
  const seen = new Set();

  for (const path of slidePaths) {
    const xml = await zip.file(path).async('string');
    const text = xmlToText(xml);
    if (text) slides.push(`## 第 ${slideNumber(path)} 页\n${text}`);

    // a:blip r:embed="rIdX" -> 记录该页图片资源
    const relPath = `ppt/slides/_rels/${path.split('/').pop()}.rels`;
    const relFile = zip.file(relPath);
    if (!relFile) continue;
    const relXml = await relFile.async('string');
    [...relXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]*media\/[^"]+)"/gi)].forEach((m) => {
      const target = m[2].replace(/^\.\.\//, 'ppt/').replace(/^\.\.\//, '');
      const normalized = target.startsWith('ppt/') ? target : `ppt/${target}`;
      if (seen.has(normalized)) return;
      seen.add(normalized);
      mediaOrder.push(normalized);
    });
  }

  const ordered = mediaOrder.filter((p) => /^ppt\/media\//i.test(p));
  return { text: slides.join('\n\n').trim() || null, mediaOrder: ordered };
}

// 按顺序提取 zip 里的图片并转成 data URL（带数量与体积上限）
async function extractZipImages(arrayBuffer, pattern, order = []) {
  let zip;
  try {
    const JSZip = await loadAttachmentScript('JSZip');
    zip = await JSZip.loadAsync(arrayBuffer);
  } catch {
    return [];
  }

  const allPaths = Object.keys(zip.files).filter(
    (name) => pattern.test(name) && !zip.files[name].dir && isImagePath(name),
  );
  const paths = order && order.length
    ? [...order.filter((p) => allPaths.includes(p)), ...allPaths.filter((p) => !order.includes(p))]
    : allPaths;

  const images = [];
  let budget = MAX_DOC_IMAGE_BYTES * 4;

  for (const path of paths.slice(0, MAX_DOC_IMAGES * 2)) {
    if (images.length >= MAX_DOC_IMAGES) break;
    if (budget <= 0) break;

    let blob;
    try {
      blob = await zip.file(path).async('blob');
    } catch {
      continue;
    }
    const buffer = await blob.arrayBuffer();
    if (buffer.byteLength > MAX_DOC_IMAGE_BYTES) continue;
    budget -= buffer.byteLength;

    const mime = mimeFromPath(path) || blob.type || 'image/png';
    images.push({ name: path.split('/').pop(), dataUrl: `data:${mime};base64,${arrayBufferToBase64(buffer)}` });
  }

  return images;
}

function isImagePath(path) {
  return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(path);
}

function mimeFromPath(path) {
  const ext = String(path).toLowerCase().split('.').pop();
  const map = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff' };
  return map[ext] || '';
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function canvasToDataUrl(canvas) {
  try {
    return canvas.toDataURL('image/jpeg', 0.82);
  } catch {
    return '';
  }
}

function slideNumber(path) {
  const match = String(path).match(/slide(\d+)\.xml$/i);
  return match ? Number(match[1]) : 0;
}

async function extractArchiveText(file) {
  const [JSZip, arrayBuffer] = await Promise.all([loadAttachmentScript('JSZip'), file.arrayBuffer()]);
  const zip = await JSZip.loadAsync(arrayBuffer);
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);

  if (!entries.length) return null;

  const parts = [];
  const skipped = [];
  let budget = 400000;

  for (const entry of entries.slice(0, 100)) {
    const lower = entry.name.toLowerCase();
    const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';

    if (TEXT_EXTENSIONS.includes(ext)) {
      const text = await entry.async('string');
      const clipped = text.slice(0, Math.min(text.length, 20000));
      budget -= clipped.length;
      parts.push(`### ${entry.name}\n\`\`\`\n${clipped}\n\`\`\``);
    } else {
      skipped.push(entry.name);
    }

    if (budget <= 0) break;
  }

  const summary = [`压缩包共 ${entries.length} 个文件。`];
  if (parts.length) summary.push('', '其中文本文件内容如下：', '', ...parts);
  if (skipped.length) {
    summary.push('', `未展开的二进制文件（${skipped.length} 个）：${skipped.slice(0, 30).join('、')}`);
  }

  return summary.join('\n').trim() || null;
}

async function extractPdfContent(file) {
  pdfLibrary ??= import(`${PDFJS_BASE_URL}legacy/build/pdf.min.mjs`).catch((error) => {
    pdfLibrary = null;
    throw error;
  });
  const [pdfjs, arrayBuffer] = await Promise.all([pdfLibrary, file.arrayBuffer()]);
  pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE_URL}legacy/build/pdf.worker.min.mjs`;
  const task = pdfjs.getDocument({
    data: arrayBuffer,
    cMapUrl: `${PDFJS_BASE_URL}cmaps/`,
    standardFontDataUrl: `${PDFJS_BASE_URL}standard_fonts/`,
    wasmUrl: `${PDFJS_BASE_URL}wasm/`,
  });

  try {
    const pdf = await task.promise;
    const pageTexts = [];
    const images = [];
    const renderPages = Math.min(pdf.numPages, MAX_PDF_PAGES);

    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items.map((item) => item.str).join(' ');
      if (pageText.trim()) pageTexts.push(`[第 ${i} 页]\n${pageText}`);

      if (i <= renderPages) {
        const canvas = document.createElement('canvas');
        try {
          const size = page.getViewport({ scale: 1 });
          const scale = Math.min(PDF_RENDER_SCALE, MAX_PDF_CANVAS_EDGE / Math.max(size.width, size.height));
          const viewport = page.getViewport({ scale });
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext('2d');
          await page.render({ canvas, canvasContext: context, viewport }).promise;
          const dataUrl = canvasToDataUrl(canvas);
          if (dataUrl) images.push({ name: `page-${i}.jpg`, dataUrl });
        } catch (err) {
          console.warn(`PDF 第 ${i} 页渲染失败`, err);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      page.cleanup();
    }
    return { text: pageTexts.join('\n\n').trim() || null, images };
  } finally {
    await task.destroy();
  }
}

async function extractServerDocument(file, accessKey) {
  if (state.conversionAvailable === false || !accessKey) {
    return null;
  }

  const form = new FormData();
  form.append('files', file);

  let response;
  try {
    response = await fetch(`${API_BASE_URL}/api/convert`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessKey}` },
      body: form,
    });
  } catch (err) {
    throw new Error(`云端文档转换失败：${err.message}`);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `云端文档转换失败（HTTP ${response.status}）`);
  }

  const result = Array.isArray(data?.results) ? data.results[0] : null;
  if (!result) return null;
  if (result.format === 'error') {
    throw new Error(result.error || '云端文档转换失败');
  }
  return (result.data || '').trim() || null;
}

function xmlToText(xml) {
  return String(xml || '')
    .replace(/<a:br\s*\/?>/gi, '\n')
    .replace(/<\/a:p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function renderAttachments() {
  attachmentListEl.innerHTML = '';
  if (!state.pendingAttachments.length) return;

  state.pendingAttachments.forEach((file) => {
    const item = document.createElement('div');
    const imageCount = Array.isArray(file.images) ? file.images.length : 0;
    const failed = file.parseError && file.parsedText == null && !imageCount;
    item.className = `attachment-chip${failed ? ' attachment-chip-error' : ''}`;
    const extras = [];
    if (imageCount) extras.push(`${imageCount} 张图`);
    if (failed) extras.push('解析失败');
    const meta = `${formatBytes(file.size)} · ${escapeHtml(file.kind)}${extras.length ? ` · ${extras.join(' · ')}` : ''}`;
    item.innerHTML = `
      <div class="attachment-chip-main">
        <div class="attachment-name">${escapeHtml(file.name)}</div>
        <div class="attachment-meta">${meta}</div>
      </div>
      <button class="attachment-remove" type="button">×</button>
    `;
    item.querySelector('.attachment-remove').addEventListener('click', () => {
      if (state.savingRequest) return;
      state.pendingAttachments = state.pendingAttachments.filter((entry) => entry.id !== file.id);
      renderAttachments();
    });
    attachmentListEl.appendChild(item);
  });
}

const MAX_AGENT_ROUNDS = 4;
const MAX_TOOL_RESULT_CHARS = 8000;
const MAX_CALLS_PER_ROUND = 2;
const MAX_MCP_CALLS_PER_MESSAGE = 6;
const MCP_TOOL_PREFIX = 'mcp__';

function buildToolSpecs() {
  return state.mcpTools.map((tool) => ({
    type: 'function',
    function: {
      name: `${MCP_TOOL_PREFIX}${tool.server}__${tool.name}`,
      description: tool.description || `MCP 工具：${tool.server}/${tool.name}`,
      parameters: normalizeMcpSchema(tool.inputSchema),
    },
  }));
}

function normalizeMcpSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }

  let cloned;
  try {
    cloned = JSON.parse(JSON.stringify(schema));
  } catch {
    return { type: 'object', properties: {} };
  }

  delete cloned.$schema;
  if (!cloned.type) cloned.type = 'object';
  if (!cloned.properties || typeof cloned.properties !== 'object') cloned.properties = {};
  return cloned;
}

function parseMcpToolName(fullName) {
  const value = String(fullName || '');
  if (!value.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = value.slice(MCP_TOOL_PREFIX.length);
  const separator = rest.indexOf('__');
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { server: rest.slice(0, separator), name: rest.slice(separator + 2) };
}

function formatMcpArgs(args) {
  if (!args || typeof args !== 'object') return '';
  return Object.entries(args)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ')
    .slice(0, 200);
}

let mcpToolsPromise = null;

// MCP 工具列表只在页面生命周期内拉取一次；失败也静默降级，不影响普通聊天。
function ensureMcpTools(accessKey) {
  if (state.mcpLoaded) return Promise.resolve(state.mcpTools);
  if (!mcpToolsPromise) {
    mcpToolsPromise = (async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/api/mcp/tools`, {
          headers: { Authorization: `Bearer ${accessKey}` },
          signal: AbortSignal.timeout(6000),
        });
        if (response.ok) {
          const data = await response.json().catch(() => ({}));
          state.mcpTools = (Array.isArray(data?.tools) ? data.tools : []).filter(
            (tool) => tool && typeof tool.name === 'string' && tool.name.trim(),
          );
        }
      } catch {
        // MCP 不可用时跳过
      } finally {
        state.mcpLoaded = true;
      }
      return state.mcpTools;
    })();
  }
  return mcpToolsPromise;
}

async function waitForMcpTools(accessKey, signal) {
  signal.throwIfAborted();
  // 只停止本次等待，不取消登录时共享的工具发现请求。
  let onAbort;
  const stopped = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([ensureMcpTools(accessKey), stopped]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function generateReply(accessKey, model, conversation, assistantMessage, attachments, { rollback, accept, finish }) {
  if (rejectReadOnlyAction()) return;
  const controller = new AbortController();
  const { signal } = controller;
  state.abortController = controller;
  state.sending = true;
  state.savingRequest = true;
  stopBtnEl.disabled = false;
  updateSendingState();
  const save = () => persistConversations({ only: conversation, verify: true });
  let accepted = false;

  try {
    if (!await save()) {
      rollback();
      showToast('没有发送给模型，原内容仍在。恢复保存后可重试。', 'warn');
      return;
    }
    accepted = true;
    accept?.();
    state.savingRequest = false;
    updateSendingState();
    renderConversationList();
    renderMessages(true);
    signal.throwIfAborted();

    const tools = await waitForMcpTools(accessKey, signal);
    const messages = buildChatMessages(conversation, assistantMessage, attachments);
    const finishReason = await streamAgent(accessKey, model, messages, assistantMessage, tools.length > 0, signal, save);
    finalizeAssistant(assistantMessage, finishReason);
  } catch (error) {
    const status = signal.aborted ? 'stopped' : 'error';
    closeRunningActivities(assistantMessage, status);
    assistantMessage.generationStatus = status;
    if (status === 'error') assistantMessage.generationError = error?.message || '未知错误';
  } finally {
    if (pendingMessageFrame !== null) cancelAnimationFrame(pendingMessageFrame);
    pendingMessageFrame = null;
    if (accepted) {
      finish?.();
      conversation.updatedAt = Date.now();
      if (!await save()) {
        showToast('本次回复未能保存，请在刷新前复制或导出。', 'warn');
      }
    }
    state.abortController = null;
    state.sending = false;
    state.savingRequest = false;
    updateSendingState();
    renderConversationList();
    renderMessages();
  }
}

async function streamAgent(accessKey, model, messages, assistantMessage, toolsEnabled, signal, save) {
  const usedMcpCalls = new Set();

  let calls = 0;
  async function requestRound(toolChoice) {
    signal.throwIfAborted();
    // The first request already has a saved draft. Persist progress before spending on another request.
    if (calls++ > 0 && !await save()) throw new Error('无法保存聊天进度，已停止后续模型请求。');
    signal.throwIfAborted();
    return streamRound(accessKey, model, messages, assistantMessage, toolsEnabled, signal, toolChoice);
  }

  async function runRound(toolChoice) {
    try {
      return await requestRound(toolChoice);
    } catch (error) {
      signal.throwIfAborted();
      if (!toolsEnabled || !error.toolOptionsRejected) throw error;
      toolsEnabled = false;
      return await requestRound();
    }
  }

  for (let round = 0; round < MAX_AGENT_ROUNDS; round += 1) {
    const result = await runRound();
    signal.throwIfAborted();

    if (!toolsEnabled || !result.toolCalls.length) {
      return result.finishReason;
    }

    assistantMessage.content = '';
    if (result.content.trim()) {
      const note = startStep(assistantMessage, { type: 'note' });
      finishStep(note, 'done', { text: result.content.trim() });
    }

    const normalized = result.toolCalls
      .slice(0, MAX_CALLS_PER_ROUND)
      .map((call, index) => normalizeToolCall(call, index));
    messages.push({
      role: 'assistant',
      content: result.content || '',
      // 必须用 OpenAI 规范的嵌套结构回传，扁平结构会被上游拒绝
      tool_calls: normalized.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of normalized) {
      signal.throwIfAborted();
      const plan = planToolCall(call, usedMcpCalls);

      // 未知工具直接返回错误，避免把模型幻觉出来的工具名发给 MCP
      if (plan.error) {
        const step = startStep(assistantMessage, stepFromToolCall(call));
        finishStep(step, 'error', { error: plan.error });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: plan.error }) });
        scheduleMessageUpdate(assistantMessage);
        continue;
      }

      // 重复的调用直接跳过，把结果换成提示，避免无意义地反复执行
      if (plan.duplicate) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({ note: plan.reason }),
        });
        continue;
      }
      if (plan.limitReached) {
        const step = startStep(assistantMessage, stepFromToolCall(call));
        finishStep(step, 'error', { error: plan.reason });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: plan.reason }) });
        scheduleMessageUpdate(assistantMessage);
        continue;
      }

      const step = startStep(assistantMessage, stepFromToolCall(call));
      scheduleMessageUpdate(assistantMessage);

      let output;
      try {
        output = await executeTool(accessKey, call, signal);
        signal.throwIfAborted();
        finishStep(step, output.error ? 'error' : 'done', output);
      } catch (error) {
        signal.throwIfAborted();
        output = { error: error.message || '工具调用失败', content: JSON.stringify({ error: error.message || '工具调用失败' }) };
        finishStep(step, 'error', output);
      }
      // 成功或失败都记下来，避免对同一个调用反复重试
      usedMcpCalls.add(plan.key);

      messages.push({ role: 'tool', tool_call_id: call.id, content: output.content });
      scheduleMessageUpdate(assistantMessage);
    }

    // 最后一轮之前提醒模型收尾，避免无限调用工具
    if (round === MAX_AGENT_ROUNDS - 2) {
      messages.push({ role: 'system', content: '信息已经足够，请基于已获取的资料直接给出最终回答，不要再调用工具。' });
    }
  }

  // 达到轮次上限仍未给答案：明确要求模型基于已获取资料直接给出结论
  messages.push({ role: 'system', content: '已经收集到足够资料，请立刻基于上述结果用文字给出最终回答，不要再调用任何工具。' });
  const final = await runRound('none');
  signal.throwIfAborted();
  if (!String(assistantMessage.content || '').trim()) {
    assistantMessage.content = '（工具调用次数达到上限，未能生成最终回答。）';
  }
  return final.finishReason;
}

function planToolCall(call, usedMcpCalls) {
  const args = parseToolArguments(call.arguments);
  const parsed = parseMcpToolName(call.name);

  if (!parsed || !state.mcpTools.some((tool) => tool.server === parsed.server && tool.name === parsed.name)) {
    return { kind: 'unknown', key: call.name, error: `未知工具：${call.name}` };
  }

  const key = `${parsed.server}:${parsed.name}:${JSON.stringify(args)}`;
  if (usedMcpCalls.has(key)) {
    return {
      kind: 'mcp',
      key,
      server: parsed.server,
      name: parsed.name,
      duplicate: true,
      reason: '相同的 MCP 工具调用已经执行过，请直接基于已有结果作答。',
    };
  }
  if (usedMcpCalls.size >= MAX_MCP_CALLS_PER_MESSAGE) {
    return {
      kind: 'mcp',
      key,
      server: parsed.server,
      name: parsed.name,
      limitReached: true,
      reason: `本次回答最多调用 ${MAX_MCP_CALLS_PER_MESSAGE} 次 MCP 工具，请基于已有结果作答。`,
    };
  }
  return { kind: 'mcp', key, server: parsed.server, name: parsed.name };
}

async function streamRound(accessKey, model, messages, assistantMessage, toolsEnabled, signal, toolChoice) {
  const body = { model, stream: true, messages };
  if (toolsEnabled) {
    body.tools = buildToolSpecs();
    if (toolChoice) body.tool_choice = toolChoice;
  }

  const response = await fetch(`${API_BASE_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessKey}` },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.toolOptionsRejected = [400, 422].includes(response.status) && /\btools?\b|tool_(?:choice|calls)|function calling|工具/i.test(error.message);
    throw error;
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    const data = await response.json();
    const message = data?.choices?.[0]?.message || {};
    const reasoning = message.reasoning_content ?? message.reasoning;
    if (typeof reasoning === 'string' && reasoning) pushReasoning(assistantMessage, reasoning);
    closeReasoningStep(assistantMessage);
    assistantMessage.content = extractAssistantText(data);
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    scheduleMessageUpdate(assistantMessage);
    return { content: assistantMessage.content, toolCalls: calls, finishReason: data?.choices?.[0]?.finish_reason || '' };
  }

  const result = await readChatStream(response.body, {
    onText(content) {
      closeReasoningStep(assistantMessage);
      assistantMessage.content = content;
      scheduleMessageUpdate(assistantMessage);
    },
    onReasoning(chunk) {
      pushReasoning(assistantMessage, chunk);
      scheduleMessageUpdate(assistantMessage);
    },
  });
  closeReasoningStep(assistantMessage);
  scheduleMessageUpdate(assistantMessage);
  // EOF alone does not prove completion; compatible providers may send either marker.
  if (!result.completed && !result.finishReason) {
    throw new Error(result.toolCalls.length
      ? '上游工具调用未完整返回，请重试。'
      : '上游回复未完整返回，请重试。');
  }
  return result;
}

function normalizeToolCall(call, index) {
  let args = call.arguments ?? call.function?.arguments ?? '{}';
  if (typeof args !== 'string') {
    args = JSON.stringify(args);
  }

  // 上游要求回传的 arguments 必须是合法 JSON，否则整轮请求会 400
  try {
    const parsed = JSON.parse(args);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      args = '{}';
    }
  } catch {
    const repaired = parseToolArguments(args);
    args = Object.keys(repaired).length ? JSON.stringify(repaired) : '{}';
  }

  return {
    id: call.id || `call_${index}_${Date.now()}`,
    name: call.name || call.function?.name || 'unknown',
    arguments: args,
  };
}

function parseToolArguments(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};

  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // 有些模型会输出非法 JSON，尽量用正则把关键字段抠出来
    const extract = (key) => {
      const re = new RegExp(`["']?(?:${key})["']?\\s*[:=]\\s*(?:"([^"]+)"|'([^']+)'|([^\\n,}]+))`, 'i');
      const match = text.match(re);
      if (!match) return '';
      return (match[1] || match[2] || match[3] || '').trim();
    };

    const result = {};
    const query = extract('query|q');
    const url = extract('url|link|href');
    if (query) result.query = query;
    if (url) result.url = url;
    return result;
  }
}

function stepFromToolCall(call) {
  const args = parseToolArguments(call.arguments);
  const parsed = parseMcpToolName(call.name);

  return {
    type: 'mcp',
    server: parsed?.server || '',
    name: parsed?.name || call.name,
    args,
    argText: formatMcpArgs(args),
    label: 'MCP 工具',
  };
}

async function executeTool(accessKey, call, signal) {
  const args = parseToolArguments(call.arguments);
  const parsed = parseMcpToolName(call.name);

  if (!parsed) {
    return { error: `未知工具：${call.name}`, content: JSON.stringify({ error: `未知工具：${call.name}` }) };
  }

  const data = await runMcpTool(accessKey, parsed.server, parsed.name, args, signal);
  const text = String(data.text || '').slice(0, MAX_TOOL_RESULT_CHARS);
  if (data.isError) {
    const message = text || 'MCP 工具执行失败';
    return {
      error: message,
      excerpt: message.slice(0, 800),
      content: JSON.stringify({ error: message }),
    };
  }
  return {
    mcp: true,
    server: parsed.server,
    name: parsed.name,
    excerpt: text.slice(0, 800),
    content: text || JSON.stringify({ ok: true, server: parsed.server, name: parsed.name }),
  };
}

function startStep(message, step) {
  const activity = {
    id: crypto.randomUUID(),
    status: 'running',
    startedAt: Date.now(),
    ...step,
  };
  ensureTrace(message).push(activity);
  return activity;
}

function finishStep(activity, status, extra = {}) {
  Object.assign(activity, extra, { status });
  if (activity.startedAt) activity.ms = Date.now() - activity.startedAt;
}

function closeReasoningStep(message) {
  const activity = ensureTrace(message).find((item) => item.type === 'think' && item.status === 'running');
  if (activity) {
    activity.status = 'done';
    if (activity.startedAt) activity.ms = Date.now() - activity.startedAt;
  }
}

function finalizeAssistant(message, finishReason) {
  const hasReasoning = message.trace?.some((activity) => activity.type === 'think' && activity.text) ||
    THINK_ANY_RE.test(message.content);

  if (finishReason === 'length') {
    message.generationStatus = 'length';
  } else if (!cleanAssistantText(message.content)) {
    message.generationStatus = hasReasoning ? 'reasoning-only' : 'empty';
  }
}

function ensureTrace(message) {
  if (!Array.isArray(message.trace)) message.trace = [];
  return message.trace;
}

function getThinkActivity(message, create) {
  const trace = ensureTrace(message);
  const last = trace[trace.length - 1];
  if (last && last.type === 'think' && last.status === 'running') return last;

  if (!create) return null;
  const activity = { id: crypto.randomUUID(), type: 'think', text: '', status: 'running', startedAt: Date.now() };
  trace.push(activity);
  return activity;
}

function pushReasoning(message, chunk) {
  const activity = getThinkActivity(message, true);
  activity.text = `${activity.text || ''}${chunk}`;
}

function closeRunningActivities(message, status) {
  ensureTrace(message).forEach((activity) => {
    if (activity.status === 'running') {
      activity.status = status;
      if (activity.startedAt) activity.ms = Date.now() - activity.startedAt;
    }
  });
}

function estimateContextSize(conversation, pendingText = '') {
  if (!conversation) return pendingText.length;

  let total = pendingText.length;

  // 只估算文本体量；图片有独立预算，不占用 256KB 文本上限
  state.pendingAttachments.forEach((file) => {
    if (file.parsedText) total += String(file.parsedText).length;
  });

  conversation.messages.forEach((message) => {
    const content = message.content;
    if (typeof content === 'string') {
      total += content.length;
    } else if (Array.isArray(content)) {
      content.forEach((part) => {
        if (part?.type === 'text') total += String(part.text || '').length;
      });
    }
  });

  return total;
}

function buildChatMessages(conversation, assistantMessage, attachments) {
  return conversation.messages
    .filter((item) => item !== assistantMessage)
    .map((item, index, arr) => {
      if (item.role !== 'user') {
        const content = cleanAssistantText(item.content);
        return content ? { role: item.role, content } : null;
      }

      const isLastUserMessage = index === arr.length - 1;
      const attachedFiles = isLastUserMessage ? attachments : [];
      return buildUserMessage(item, attachedFiles);
    })
    .filter(Boolean);
}

function buildUserMessage(message, attachments) {
  if (!attachments.length) {
    const note = message.attachments?.length
      ? `（此消息曾附带：${message.attachments.map((file) => file.name).join('、')}。附件正文未随历史消息保存。）`
      : '';
    return { role: 'user', content: [message.content, note].filter(Boolean).join('\n\n') };
  }

  const promptText = message.content || '请读取并处理这些附件。';
  const content = [];

  // 先放主文本
  if (promptText) {
    content.push({ type: 'text', text: promptText });
  }

  const nonInlineable = [];

  attachments.forEach((file) => {
    if (file.kind === 'image' && file.dataUrl) {
      // 图片：用 image_url + base64 data URL（OpenAI 标准）
      content.push({
        type: 'image_url',
        image_url: { url: file.dataUrl },
      });
    } else if (file.kind !== 'image' && file.kind !== 'file') {
      // 文档 / 表格 / 演示 / 压缩包：文本 + 内嵌图片
      const images = Array.isArray(file.images) ? file.images : [];

      if (file.parsedText != null && file.parsedText !== '') {
        const imageNote = images.length ? `\n（该文档还包含 ${images.length} 张内嵌图片，随后附上）` : '';
        content.push({
          type: 'text',
          text: `文件名：${file.name}\n内容：\n\`\`\`\n${file.parsedText}\n\`\`\`${imageNote}`,
        });
      } else if (images.length) {
        content.push({ type: 'text', text: `文件名：${file.name}（无文字层，以下是其中的 ${images.length} 张图片）` });
      } else {
        const reason = file.parseError ? `解析失败（${file.parseError}）` : '未能提取到文本内容';
        nonInlineable.push({ name: file.name, type: file.type, size: file.size, note: reason });
      }

      images.forEach((image, index) => {
        if (index === 0) {
          content.push({ type: 'text', text: `【${file.name} 的图片】` });
        }
        content.push({ type: 'image_url', image_url: { url: image.dataUrl } });
      });
    } else {
      // 其他二进制：记录下来，后面统一追加描述
      nonInlineable.push({ ...file, note: file.parseError });
    }
  });

  // 不可内联的文件：追加描述性文本
  if (nonInlineable.length) {
    const desc = nonInlineable
      .map((f) => `- ${f.name} (${f.type || 'application/octet-stream'}, ${formatBytes(f.size)})${f.note ? `：${f.note}` : ''}`)
      .join('\n');
    content.push({
      type: 'text',
      text: `以下附件无法直接内联，仅供参考：\n${desc}`,
    });
  }

  return { role: 'user', content };
}

async function runMcpTool(accessKey, server, name, args, signal) {
  const response = await fetch(`${API_BASE_URL}/api/mcp/call`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessKey}`,
    },
    body: JSON.stringify({ server, name, arguments: args || {} }),
    signal,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `MCP 调用失败（HTTP ${response.status}）`);
  }
  return data;
}

async function regenLastAssistant() {
  if (rejectReadOnlyAction() || state.sending || state.loadingAttachments) return;
  const conversation = getActiveConversation();
  if (!conversation) return;

  const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE) || '';
  const model = state.selectedModel;
  if (!accessKey || !model) return;

  const lastIdx = conversation.messages.length - 1;
  if (conversation.messages[lastIdx]?.role !== 'assistant') return;
  if (conversation.messages[lastIdx - 1]?.attachments?.length) {
    showToast('重新生成不会附带原文件；如需再次读取，请重新上传。', 'warn');
  }
  const assistantMessage = { role: 'assistant', content: '', createdAt: Date.now() };
  const previous = conversation.messages[lastIdx];
  const updatedAt = conversation.updatedAt;
  regenerating.set(conversation, { index: lastIdx, message: previous });
  conversation.messages[lastIdx] = assistantMessage;
  conversation.updatedAt = Date.now();
  await generateReply(accessKey, model, conversation, assistantMessage, [], {
    rollback() {
      regenerating.delete(conversation);
      conversation.messages[lastIdx] = previous;
      conversation.updatedAt = updatedAt;
    },
    finish() {
      regenerating.delete(conversation);
      // Do not replace a previous answer with failed or non-displayable output.
      // Keep existing stopped/length behavior when there is visible text.
      if (assistantMessage.generationStatus === 'error' || !cleanAssistantText(assistantMessage.content)) {
        conversation.messages[lastIdx] = previous;
        const reason = assistantMessage.generationStatus === 'reasoning-only'
          ? '模型未返回正文。'
          : generationStatusText(assistantMessage) || '没有生成新回复。';
        showToast(`${reason} 原回复已保留。`, 'warn');
      }
    },
  });
}

function exportConversation() {
  const conversation = getActiveConversation();
  if (!conversation || !conversation.messages.length) {
    showToast('当前会话没有内容可以导出', 'warn');
    return;
  }

  const lines = [`# ${conversation.title || '新会话'}`, ''];
  conversation.messages.forEach((msg) => {
    const role = msg.role === 'assistant' ? '**NekoAI**' : '**用户**';
    const content = msg.role === 'assistant'
      ? cleanAssistantText(msg.content)
      : String(msg.content || '').trim();
    lines.push(`${role}\n\n${content}`, '');
    const status = generationStatusText(msg);
    if (status) lines.push(`> ${status}`, '');
    if (msg.attachments?.length) {
      msg.attachments.forEach((f) => lines.push(`> 附件：${f.name} (${formatBytes(f.size)})`, ''));
    }
    if (msg.trace?.length) {
      lines.push('<details><summary>思考过程</summary>', '');
      msg.trace.forEach((activity) => {
        if (activity.type === 'search') {
          lines.push(`- 联网搜索：${activity.query}（${activity.results?.length || 0} 条）`);
          (activity.results || []).forEach((s, i) => lines.push(`  - [${i + 1}] ${s.title} — ${s.url}`));
        } else if (activity.type === 'fetch') {
          lines.push(`- 抓取网页：${activity.url}`, '');
        } else if (activity.type === 'mcp') {
          lines.push(`- MCP 工具：${activity.server ? `${activity.server} / ` : ''}${activity.name || ''}${activity.argText ? `（${activity.argText}）` : ''}`, '');
        } else if (activity.type === 'note' && activity.text) {
          lines.push(`- 模型说明：`, '', activity.text, '');
        } else if (activity.type === 'think' && activity.text) {
          lines.push(`- 模型思考：`, '', activity.text, '');
        }
      });
      lines.push('</details>', '');
    } else if (msg.sources?.length) {
      msg.sources.forEach((s, i) => lines.push(`> [${i + 1}] ${s.title} — ${s.url}`, ''));
    }
    lines.push('---', '');
  });

  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(conversation.title || '会话').slice(0, 40)}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function extractAssistantText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => item?.text || item?.content || '')
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function createConversation() {
  const conversation = {
    id: crypto.randomUUID(),
    title: '新会话',
    model: localStorage.getItem(MODEL_STORAGE) || '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  };

  state.conversations.unshift(conversation);
  return conversation.id;
}

function sanitizeConversation(rawConversation) {
  if (!rawConversation || typeof rawConversation !== 'object') return null;

  const messages = Array.isArray(rawConversation.messages)
    ? rawConversation.messages
        .filter((message) => message && typeof message === 'object')
        .map((message) => ({
          role: message.role === 'assistant' ? 'assistant' : 'user',
          content: typeof message.content === 'string' ? message.content : '',
          createdAt: Number.isFinite(message.createdAt) ? message.createdAt : Date.now(),
          generationStatus: typeof message.generationStatus === 'string' ? message.generationStatus : undefined,
          generationError: truncate(message.generationError, MAX_STORED_TEXT_CHARS) || undefined,
          thinkMs: Number.isFinite(message.thinkMs) ? message.thinkMs : undefined,
          searchError: typeof message.searchError === 'string' ? message.searchError : undefined,
          trace: (Array.isArray(message.trace) ? message.trace : [])
            .filter((activity) => activity && typeof activity === 'object')
            .slice(-MAX_STORED_TRACE_ITEMS)
            .map((activity) => ({
              id: typeof activity.id === 'string' ? activity.id : crypto.randomUUID(),
              type: ['think', 'search', 'fetch', 'note', 'mcp'].includes(activity.type) ? activity.type : 'search',
              query: truncate(activity.query, MAX_STORED_TEXT_CHARS),
              url: truncate(activity.url, 500),
              server: truncate(activity.server, 50),
              name: truncate(activity.name, 100),
              argText: truncate(activity.argText, MAX_STORED_TEXT_CHARS),
              label: typeof activity.label === 'string' ? activity.label : '',
              excerpt: truncate(activity.excerpt, MAX_STORED_TEXT_CHARS),
              text: truncate(activity.text, MAX_STORED_TEXT_CHARS),
              status: typeof activity.status === 'string' ? activity.status : 'done',
              ms: Number.isFinite(activity.ms) ? activity.ms : undefined,
              error: truncate(activity.error, MAX_STORED_TEXT_CHARS),
              results: (Array.isArray(activity.results) ? activity.results : [])
                .filter((source) => source && typeof source === 'object')
                .slice(0, MAX_STORED_SOURCES)
                .map((source) => ({
                  title: truncate(source.title, MAX_STORED_TEXT_CHARS),
                  url: truncate(source.url, 500),
                  text: '',
                })),
            })),
          // sources 与 trace.results 重复，持久化时不再单独保存大文本
          sources: [],
          attachments: Array.isArray(message.attachments)
            ? message.attachments
                .filter((file) => file && typeof file === 'object')
                .map((file) => ({
                  name: typeof file.name === 'string' ? file.name : '未命名附件',
                  type: typeof file.type === 'string' ? file.type : 'application/octet-stream',
                  size: Number.isFinite(file.size) ? file.size : 0,
                  kind: typeof file.kind === 'string' ? file.kind : 'file',
                  imageCount: Number.isFinite(file.imageCount) ? file.imageCount : 0,
                }))
            : [],
        }))
    : [];

  return {
    id: typeof rawConversation.id === 'string' && rawConversation.id ? rawConversation.id : crypto.randomUUID(),
    title: typeof rawConversation.title === 'string' && rawConversation.title.trim() ? rawConversation.title.trim() : '新会话',
    model: typeof rawConversation.model === 'string' ? rawConversation.model : '',
    createdAt: Number.isFinite(rawConversation.createdAt) ? rawConversation.createdAt : Date.now(),
    updatedAt: Number.isFinite(rawConversation.updatedAt) ? rawConversation.updatedAt : Date.now(),
    messages,
  };
}

async function deleteConversation(id) {
  if (rejectReadOnlyAction() || state.sending) return;
  const target = state.conversations.find((item) => item.id === id);
  if (!target) return;

  const confirmed = await confirmDialog({
    icon: '🗑️',
    title: '删除会话',
    message: `将删除会话「${target.title || '新会话'}」，此操作无法恢复。`,
    confirmLabel: '删除',
    danger: true,
  });
  if (!confirmed || state.sending) return;

  if (!await persistConversations({ remove: [id] })) return;

  if (!state.conversations.length) {
    state.activeId = createConversation();
  } else if (state.activeId === id) {
    state.activeId = state.conversations[0].id;
  }

  renderConversationList();
  renderMessages();
  renderModelDropdown();
  showToast('会话已删除', 'success');
}

function getActiveConversation() {
  return state.conversations.find((item) => item.id === state.activeId);
}

function renderConversationList() {
  conversationListEl.innerHTML = '';

  state.conversations
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .forEach((conversation) => {
      const item = document.createElement('div');
      item.className = `conversation-item${conversation.id === state.activeId ? ' active' : ''}`;
      item.innerHTML = `
        <button class="conversation-main" type="button">
          <div class="conversation-title">${escapeHtml(conversation.title || '新会话')}</div>
          <small class="conversation-time">${new Date(conversation.updatedAt).toLocaleString()}</small>
        </button>
        <button class="conversation-delete" type="button" aria-label="删除会话">×</button>
      `;

      item.querySelector('.conversation-main').addEventListener('click', () => {
        state.activeId = conversation.id;
        renderConversationList();
        renderMessages();
        renderModelDropdown();
        closeMobileSidebar();
      });

      const deleteButton = item.querySelector('.conversation-delete');
      deleteButton.hidden = state.historyReadOnly;
      deleteButton.disabled = state.historyReadOnly;
      deleteButton.addEventListener('click', (event) => {
        event.stopPropagation();
        deleteConversation(conversation.id);
      });

      conversationListEl.appendChild(item);
    });
}

function renderMessages(forceBottom = false) {
  const conversation = getActiveConversation();
  const conversationChanged = conversation?.id !== lastRenderedConversationId;
  const scrollNearBottom = isMessagesNearBottom();

  if (!conversation || !conversation.messages.length) {
    messageRows.clear();
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <div class="empty-state-box">
        <h2>今天想聊点什么？</h2>
        <p>输入访问密钥，选择模型，然后直接开始对话。支持上传图片、文档、压缩包等附件。</p>
      </div>
    `;
    messagesEl.replaceChildren(empty);
    lastRenderedConversationId = conversation?.id;
    updateScrollBottomButton();
    return;
  }

  if (conversationChanged || !messageRows.size) {
    messageRows.clear();
    messagesEl.replaceChildren();
  }
  const present = new Set(conversation.messages);
  for (const [message, view] of messageRows) {
    if (!present.has(message)) {
      view.row.remove();
      messageRows.delete(message);
    }
  }
  const last = conversation.messages.at(-1);
  for (const message of conversation.messages) {
    let view = messageRows.get(message);
    if (!view) {
      view = createMessageRow(message);
      messageRows.set(message, view);
      messagesEl.appendChild(view.row);
      renderMessageContent(view, message);
    } else if (message === last) {
      renderMessageContent(view, message);
    }
    view.regen?.classList.toggle('hidden', state.historyReadOnly || message !== last || state.sending);
  }

  if (forceBottom || conversationChanged || scrollNearBottom) {
    scrollMessagesToBottom();
  }
  lastRenderedConversationId = conversation.id;
  updateScrollBottomButton();
}

// 把消息区滚到底部；内容异步撑高（图片、字体、换行重排）后再补一次
function scrollMessagesToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
  requestAnimationFrame(() => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    updateScrollBottomButton();
  });
  updateScrollBottomButton();
}

function isMessagesNearBottom(threshold = 80) {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < threshold;
}

// 内容可滚动且已经明显往上翻时，显示「回到底部」按钮
function updateScrollBottomButton() {
  const scrollable = messagesEl.scrollHeight - messagesEl.clientHeight > 120;
  const shouldShow = scrollable && !isMessagesNearBottom(120);
  scrollBottomBtnEl.classList.toggle('hidden', !shouldShow);
}

const THINK_OPEN = '<' + 'think' + '>';
const THINK_CLOSE = '<' + '/' + 'think' + '>';
const THINK_STRIP_RE = new RegExp(THINK_OPEN + '[\\s\\S]*?' + THINK_CLOSE, 'gi');
const THINK_TRAILING_RE = new RegExp(THINK_OPEN + '[\\s\\S]*$', 'i');
const THINK_ANY_RE = new RegExp(THINK_OPEN, 'i');
const THINK_CLOSED_RE = new RegExp(THINK_OPEN + '([\\s\\S]*?)' + THINK_CLOSE, 'gi');
const THINK_CLOSE_TEST_RE = new RegExp(THINK_CLOSE, 'i');

// 有些模型不会走原生 tool_calls，而是把 <tool_call>{...}</tool_call> 写进正文
const TOOL_CALL_STRIP_RE = new RegExp(String.fromCharCode(60) + 'tool_call' + String.fromCharCode(62) + '[\\s\\S]*?' + String.fromCharCode(60) + '/tool_call' + String.fromCharCode(62), 'gi');
const TOOL_CALL_CAPTURE_RE = new RegExp(String.fromCharCode(60) + 'tool_call' + String.fromCharCode(62) + '([\\s\\S]*?)' + String.fromCharCode(60) + '/tool_call' + String.fromCharCode(62), 'gi');

function stripThinkTags(text) {
  return String(text || '')
    .replace(THINK_STRIP_RE, '')
    .replace(THINK_TRAILING_RE, '')
    .trim();
}

function scheduleMessageUpdate(message) {
  if (pendingMessageFrame !== null || !messageRows.has(message)) return;
  pendingMessageFrame = requestAnimationFrame(() => {
    pendingMessageFrame = null;
    const view = messageRows.get(message);
    if (!view) return;
    const follow = isMessagesNearBottom();
    renderMessageContent(view, message);
    if (follow) messagesEl.scrollTop = messagesEl.scrollHeight;
    updateScrollBottomButton();
  });
}

function createMessageRow(message) {
  const row = document.createElement('div');
  const isAssistant = message.role === 'assistant';
  row.className = `message-row ${isAssistant ? 'assistant-row' : 'user-row'}`;
  row.innerHTML = isAssistant
    ? `<div class="avatar assistant">N</div><div class="message-bubble"><div class="message-role">NekoAI</div><div class="message-content"></div><div class="message-attachments"></div></div>`
    : `<div class="message-bubble"><div class="message-role">用户</div><div class="message-content"></div><div class="message-attachments"></div></div>`;

  const content = row.querySelector('.message-content');
  const markdown = document.createElement('div');
  content.append(markdown);

  const attachments = row.querySelector('.message-attachments');
  for (const file of message.attachments || []) {
    const chip = document.createElement('div');
    chip.className = 'message-attachment-chip';
    const images = file.imageCount ? ` · ${file.imageCount} 张图` : '';
    chip.textContent = `${file.name} · ${formatBytes(file.size)}${images}`;
    attachments.appendChild(chip);
  }

  const bubble = row.querySelector('.message-bubble');
  const copy = document.createElement('button');
  copy.className = 'message-copy-btn';
  copy.type = 'button';
  copy.textContent = '复制';
  copy.addEventListener('click', () => copyToClipboard(copy, displayedMessageText(message)));
  bubble.appendChild(copy);

  const view = { row, content, markdown };
  if (isAssistant) {
    view.status = document.createElement('div');
    view.status.className = 'message-generation-status hidden';
    content.appendChild(view.status);

    view.regen = document.createElement('button');
    view.regen.className = 'message-regen-btn hidden';
    view.regen.type = 'button';
    view.regen.textContent = '重新生成';
    view.regen.addEventListener('click', () => regenLastAssistant());
    bubble.appendChild(view.regen);
  }
  return view;
}

async function copyToClipboard(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
    button.classList.add('copied');
    setTimeout(() => {
      button.textContent = '复制';
      button.classList.remove('copied');
    }, 1500);
  } catch {
    showToast('复制失败，请手动选择并复制内容', 'warn');
  }
}

function stripLeakedToolCalls(text) {
  return String(text || '')
    .replace(TOOL_CALL_STRIP_RE, '')
    .replace(/^\s*(?:web_search|web_fetch)\s*\([^\n]*\)\s*$/gim, '')
    .trim();
}

function cleanAssistantText(text) {
  return stripLeakedToolCalls(stripThinkTags(text));
}

function extractLeakedToolCalls(text) {
  const value = String(text || '');
  const calls = [];
  let match;
  const re = new RegExp(TOOL_CALL_CAPTURE_RE.source, 'gi');
  while ((match = re.exec(value))) {
    const raw = match[1].trim();
    try {
      const json = JSON.parse(raw);
      calls.push({ name: json.name || json.tool || '', args: json.arguments || json.args || json.parameters || {} });
    } catch {
      const nameMatch = raw.match(/"?(?:name|tool)"?\s*[:=]\s*"?([A-Za-z_][\w]*)"?/);
      const queryMatch = raw.match(/"(?:query|url)"\s*:\s*"([^"]*)"/);
      calls.push({ name: nameMatch ? nameMatch[1] : 'web_search', args: queryMatch ? { query: queryMatch[1] } : {} });
    }
  }
  return calls;
}

function displayedMessageText(message) {
  return message.role === 'assistant' ? cleanAssistantText(message.content) : String(message.content || '').trim();
}

function generationStatusText(message) {
  switch (message.generationStatus) {
    case 'stopped': return '已停止生成';
    case 'error': return `请求失败：${message.generationError || '未知错误'}`;
    case 'length': return '已达到输出 token 上限。可调整服务端 MAX_TOKENS 后重试。';
    case 'reasoning-only': return '模型只返回了思考内容，可展开「思考过程」查看。';
    case 'empty': return '上游未返回正文，请重试。';
    default: return '';
  }
}

function renderMessageContent(view, message) {
  const mainText = displayedMessageText(message);
  if (message.role === 'assistant') {
    if (hasTraceContent(message)) {
      view.think ??= buildThinkBlock(view.content, message);
      refreshThinkBlock(view.think, message);
    } else if (view.think) {
      view.think.details.remove();
      view.think = null;
    }
    const status = generationStatusText(message);
    view.status.textContent = status;
    view.status.classList.toggle('hidden', !status);
  }

  if (view.markdownText !== mainText) {
    view.markdownText = mainText;
    if (mainText) renderMarkdown(view.markdown, mainText);
    else view.markdown.replaceChildren();
  }
  view.markdown.classList.toggle('hidden', !mainText);
  if (message.role === 'user') view.content.classList.toggle('hidden', !mainText);
}

function hasTraceContent(message) {
  if (Array.isArray(message.trace) && message.trace.length) return true;
  const content = String(message.content || '');
  if (THINK_ANY_RE.test(content)) return true;
  return extractLeakedToolCalls(content).length > 0;
}

/* ── Chain of Thought（参考 rikkahub：思考 + 工具调用合并为一个折叠块） ── */

function buildThinkBlock(container, message) {
  const details = document.createElement('details');
  details.className = 'cot';
  details.open = Boolean(message._thinkOpen);

  const summary = document.createElement('summary');
  summary.className = 'cot-summary';
  summary.innerHTML =
    '<span class="cot-spark">✦</span>' +
    '<span class="cot-title"></span>' +
    '<span class="cot-duration"></span>' +
    '<span class="cot-caret"></span>';
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'cot-body';
  details.appendChild(body);
  container.prepend(details);
  const view = { details, title: summary.querySelector('.cot-title'), duration: summary.querySelector('.cot-duration'), body, dirty: true };
  details.addEventListener('toggle', () => {
    message._thinkOpen = details.open;
    refreshThinkBody(view, message);
  });
  return view;
}

function refreshThinkBlock(view, message) {
  view.details.classList.toggle('is-live', hasRunningActivity(message));
  view.title.textContent = buildTraceSummary(message);
  view.duration.textContent = buildTraceDuration(message);
  view.dirty = true;
  refreshThinkBody(view, message);
}

function refreshThinkBody(view, message) {
  if (!view.details.open || !view.dirty) return;
  view.body.replaceChildren(...buildTraceItems(message, ensureTrace(message)));
  view.dirty = false;
}

function buildTraceItems(message, trace) {
  const items = [];

  trace.forEach((activity) => {
    switch (activity.type) {
      case 'search':
        items.push(buildStepItem({
          kind: 'search',
          status: activity.status,
          name: '联网搜索',
          detail: activity.query,
          meta: describeActivity(activity),
          results: activity.results,
          error: activity.error,
        }));
        break;
      case 'fetch':
        items.push(buildStepItem({
          kind: 'fetch',
          status: activity.status,
          name: '抓取网页',
          detail: activity.url,
          link: activity.url,
          meta: describeActivity(activity),
          excerpt: activity.excerpt,
          error: activity.error,
        }));
        break;
      case 'mcp':
        items.push(buildStepItem({
          kind: 'mcp',
          status: activity.status,
          name: 'MCP 工具',
          detail: (activity.server ? `${activity.server} / ` : '') + activity.name + (activity.argText ? `(${activity.argText})` : ''),
          meta: describeActivity(activity),
          excerpt: activity.excerpt,
          error: activity.error,
        }));
        break;
      case 'note':
        if (activity.text) {
          items.push(buildStepItem({
            kind: 'note',
            status: activity.status,
            name: '模型说明',
            markdown: activity.text,
            meta: describeActivity(activity),
          }));
        }
        break;
      case 'think': {
        const text = activity.text ? String(activity.text).trim() : '';
        if (text) {
          items.push(buildStepItem({
            kind: 'think',
            status: activity.status,
            name: '思考过程',
            markdown: text,
            meta: describeActivity(activity),
          }));
        }
        break;
      }
    }
  });

  // 正文里残留的 thinking / tool_call 文本也归入折叠块，避免露在外面
  const taggedThinking = extractTaggedThinking(message.content);
  if (taggedThinking && !trace.some((a) => a.type === 'think' && a.text)) {
    items.push(buildStepItem({ kind: 'think', status: 'done', name: '思考过程', markdown: taggedThinking, meta: '完成' }));
  }

  const leaked = extractLeakedToolCalls(message.content);
  if (leaked.length) {
    leaked.forEach((call) => {
      const isFetch = /fetch/i.test(call.name);
      items.push(buildStepItem({
        kind: isFetch ? 'fetch' : 'search',
        status: 'done',
        name: isFetch ? '抓取网页' : '联网搜索',
        detail: isFetch ? call.args.url : call.args.query,
        link: isFetch ? call.args.url : '',
        meta: '来自模型输出',
      }));
    });
  }

  return items;
}

function buildStepItem({ kind, status, name, detail, link, meta, markdown, results, excerpt, error }) {
  const item = document.createElement('div');
  item.className = 'cot-step cot-' + kind + ' status-' + (status || 'done');

  const head = document.createElement('div');
  head.className = 'cot-step-head';
  head.innerHTML =
    '<span class="cot-step-icon">' + stepIcon(kind, status) + '</span>' +
    '<span class="cot-step-name">' + escapeHtml(name) + '</span>' +
    '<span class="cot-step-meta">' + escapeHtml(meta || '') + '</span>';
  item.appendChild(head);

  const body = document.createElement('div');
  body.className = 'cot-step-body';

  if (kind === 'think' || kind === 'note') {
    if (markdown) {
      const div = document.createElement('div');
      div.className = 'cot-markdown';
      renderMarkdown(div, markdown);
      body.appendChild(div);
    }
  } else {
    if (detail) {
      const line = document.createElement('div');
      line.className = 'cot-step-detail';
      const url = webUrl(link);
      if (url) {
        const a = document.createElement('a');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = detail;
        line.appendChild(a);
      } else {
        line.textContent = detail;
      }
      body.appendChild(line);
    }

    if (excerpt) {
      const pre = document.createElement('div');
      pre.className = 'cot-step-excerpt';
      pre.textContent = String(excerpt).replace(/\s+/g, ' ').slice(0, 300);
      body.appendChild(pre);
    }

    if (results && results.length) {
      const list = document.createElement('div');
      list.className = 'cot-step-results';
      results.forEach((source, index) => {
        const url = webUrl(source.url);
        const item = document.createElement(url ? 'a' : 'span');
        item.className = 'cot-source';
        if (url) {
          item.href = url;
          item.target = '_blank';
          item.rel = 'noopener noreferrer';
        }
        item.textContent = '[' + (index + 1) + '] ' + (source.title || source.url || '来源');
        list.appendChild(item);
      });
      body.appendChild(list);
    }
  }

  if (error) {
    const err = document.createElement('div');
    err.className = 'cot-step-error';
    err.textContent = error;
    body.appendChild(err);
  }

  if (body.childNodes.length) item.appendChild(body);
  return item;
}

function stepIcon(kind, status) {
  if (status === 'running') return '◍';
  if (status === 'error') return '⚠';
  if (kind === 'search') return '🔍';
  if (kind === 'fetch') return '🌐';
  if (kind === 'mcp') return '🛠';
  if (kind === 'think') return '💭';
  return '•';
}

function describeActivity(activity) {
  const ms = activity.status === 'running' && activity.startedAt
    ? Date.now() - activity.startedAt
    : activity.ms || 0;

  if (activity.status === 'running') {
    if (activity.type === 'search') return '搜索中…';
    if (activity.type === 'fetch') return '抓取中…';
    if (activity.type === 'mcp') return '调用中…';
    return '思考中…';
  }
  if (activity.status === 'error') return '失败';
  if (activity.status === 'stopped') return '已停止';

  if (activity.type === 'search') {
    return (activity.results ? activity.results.length : 0) + ' 条 · ' + formatThinkDuration(ms);
  }
  return formatThinkDuration(ms);
}

function buildTraceSummary(message) {
  const trace = ensureTrace(message);
  const running = trace.find((activity) => activity.status === 'running');
  if (running) {
    if (running.type === 'search') return '正在联网搜索';
    if (running.type === 'fetch') return '正在抓取网页';
    if (running.type === 'mcp') return '正在调用 MCP 工具';
    return '正在思考';
  }

  const searches = trace.filter((activity) => activity.type === 'search');
  const fetches = trace.filter((activity) => activity.type === 'fetch');
  const hasThink = trace.some((activity) => activity.type === 'think' && activity.text);

  if (!trace.length) {
    return hasThink || THINK_ANY_RE.test(String(message.content || '')) ? '思考过程' : '思考过程';
  }

  const parts = [];
  if (hasThink || THINK_ANY_RE.test(String(message.content || ''))) parts.push('已深度思考');

  // 按 URL 去重，避免重复搜索把条数虚高
  const uniqueUrls = new Set();
  searches.forEach((activity) => {
    (activity.results || []).forEach((item) => {
      if (item?.url) uniqueUrls.add(String(item.url).replace(/\/+$/, ''));
    });
  });
  if (uniqueUrls.size) parts.push('联网 ' + uniqueUrls.size + ' 条');
  else if (searches.length) parts.push('联网 ' + searches.length + ' 次');

  const uniqueFetchUrls = new Set(fetches.map((activity) => String(activity.url || '').replace(/\/+$/, '')).filter(Boolean));
  if (uniqueFetchUrls.size) parts.push('抓取 ' + uniqueFetchUrls.size + ' 页');

  const mcpCalls = trace.filter((activity) => activity.type === 'mcp');
  if (mcpCalls.length) parts.push('MCP ' + mcpCalls.length + ' 次');

  return parts.length ? parts.join(' · ') : '思考过程';
}

function buildTraceDuration(message) {
  const trace = ensureTrace(message);
  const total = trace.reduce((sum, activity) => sum + (Number(activity.ms) || 0), 0);
  if (hasRunningActivity(message)) return '进行中';
  if (!total) return '';
  return formatThinkDuration(total);
}

function hasRunningActivity(message) {
  return Array.isArray(message.trace) && message.trace.some((activity) => activity.status === 'running');
}

function extractTaggedThinking(text) {
  const value = String(text || '');
  const parts = [...value.matchAll(THINK_CLOSED_RE)].map((m) => m[1].trim());

  const lastOpen = value.toLowerCase().lastIndexOf(THINK_OPEN.toLowerCase());
  if (lastOpen !== -1) {
    const after = value.slice(lastOpen + THINK_OPEN.length);
    if (!THINK_CLOSE_TEST_RE.test(after)) parts.push(after.trim());
  }

  return parts.filter(Boolean).join('\n\n');
}

function renderMarkdown(container, input) {
  const { marked, DOMPurify } = window;
  if (!marked || !DOMPurify?.isSupported) {
    container.textContent = input;
    container.classList.add('message-plain-text');
    return;
  }
  container.classList.remove('message-plain-text');
  const renderer = new marked.Renderer();

  renderer.html = ({ text }) => escapeHtml(text);

  renderer.code = ({ text }) => {
    const escaped = escapeHtml(text);
    return `<pre class="md-pre"><code>${escaped}</code></pre>`;
  };

  renderer.image = ({ href, title, text }) => {
    const url = safeImageUrl(href);
    if (!url) return escapeHtml(text || '');
    const isVideo = /\.(mp4|webm|ogg|mov)([?#]|$)/i.test(url) || /video/i.test(url);
    if (isVideo) {
      return `<video class="message-inline-video" controls playsinline preload="metadata"><source src="${escapeHtml(url)}"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">点击查看视频</a></video>`;
    }
    return `<img class="message-inline-image" src="${escapeHtml(url)}" alt="${escapeHtml(text || title || '')}">`;
  };

  renderer.link = ({ href, text }) => {
    const url = webUrl(href) || (/^mailto:/i.test(href) ? href : '');
    if (!url) return escapeHtml(text || '');
    const isVideo = /\.(mp4|webm|ogg|mov)([?#]|$)/i.test(url) || /video/i.test(url);
    if (isVideo) {
      return `<video class="message-inline-video" controls playsinline preload="metadata"><source src="${escapeHtml(url)}"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">点击查看视频</a></video>`;
    }
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text || url)}</a>`;
  };

  const fragment = DOMPurify.sanitize(marked.parse(input, { renderer, breaks: true }), {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style'],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ['target'],
  });
  // 可信交互控件在净化之后由 DOM API 创建，不让模型内容注入按钮。
  for (const pre of fragment.querySelectorAll('pre.md-pre')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'md-pre-wrap';
    pre.replaceWith(wrapper);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code-btn';
    button.textContent = '复制';
    wrapper.append(pre, button);
  }
  container.replaceChildren(fragment);
}

function extractImageDataUrls(text) {
  const matches = String(text || '').match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\n\r]+/g);
  return matches ? matches.map((item) => item.replace(/[\n\r]/g, '')) : [];
}

function formatThinkDuration(ms) {
  if (!ms) return '0.0 秒';
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(1);
  return `${minutes} 分 ${seconds} 秒`;
}

function removeImageDataUrls(text) {
  return String(text || '').replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\n\r]+/g, '').trim();
}

const HISTORY_READ_ONLY_NOTICE = '聊天记录暂时只读，只能查看和导出。请刷新后重试。';

function rejectReadOnlyAction() {
  if (!state.historyReadOnly) return false;
  showToast(HISTORY_READ_ONLY_NOTICE, 'warn');
  return true;
}

function updateSendingState() {
  const { historyReadOnly } = state;
  const busy = state.sending || state.loadingAttachments;
  sendBtnEl.disabled = historyReadOnly || busy;
  attachBtnEl.disabled = historyReadOnly || busy;
  messageInputEl.disabled = historyReadOnly || state.savingRequest;
  newChatBtnEl.disabled = historyReadOnly || state.savingRequest;
  clearAllBtnEl.disabled = historyReadOnly || state.sending;
  if (historyReadOnly) composerHintEl.textContent = HISTORY_READ_ONLY_NOTICE;
  sendBtnEl.textContent = state.loadingAttachments ? '解析附件中…' : '发送';
  stopBtnEl.classList.toggle('hidden', !state.sending);
  sendBtnEl.classList.toggle('hidden', state.sending);
}

function autoResizeTextarea() {
  messageInputEl.style.height = '32px';
  const maxHeight = 220;
  const nextHeight = Math.min(Math.max(messageInputEl.scrollHeight, 32), maxHeight);
  messageInputEl.style.height = `${nextHeight}px`;
  messageInputEl.style.overflowY = messageInputEl.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

function focusComposer() {
  messageInputEl.focus();
}

function applyThemeByTime() {
  const hour = new Date().getHours();
  const isLight = hour >= 7 && hour < 19;
  document.body.classList.toggle('theme-light', isLight);
}

async function persistConversations(options) {
  try {
    const result = await conversationStore.commit(state, options);
    if (result === 'forked') {
      renderConversationList();
      showToast('其他标签页也修改了此会话，已将本页内容另存为冲突副本。', 'warn');
    } else if (result === 'stale-delete') {
      showToast('其他标签页已更新会话，未删除。请刷新后重新确认。', 'warn');
      return false;
    } else if (result === 'deleted') {
      showToast('其他标签页已删除会话，本页对该会话的改动未保存，请先导出。', 'warn');
      return false;
    }
    return true;
  } catch (error) {
    console.warn('本地存储写入失败', error);
    showToast(navigator.locks
      ? '无法保存新改动，已有记录未删除。请先导出重要会话。'
      : '当前浏览器不支持安全保存，请导出会话并使用支持 Web Locks 的 HTTPS 页面。', 'warn');
    return false;
  }
}

async function loadConversations() {
  try {
    state.conversations = await conversationStore.load();
    state.historyReadOnly = conversationStore.readOnly || !navigator.locks;
    return state.historyReadOnly
      ? HISTORY_READ_ONLY_NOTICE
      : '';
  } catch (error) {
    console.warn('本地存储读取失败', error);
    state.historyReadOnly = true;
    return '无法读取本地聊天记录。原记录未改动，请不要清除网站数据。';
  }
}

const TEXT_EXTENSIONS = [
  '.txt', '.md', '.markdown', '.csv', '.json', '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.conf', '.log', '.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx',
  '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php', '.swift', '.kt',
  '.scala', '.r', '.sql', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
];

const TEXT_EXT_RE = new RegExp(
  `\\.(${TEXT_EXTENSIONS.map((ext) => ext.slice(1)).join('|')})$`,
  'i',
);

const ARCHIVE_EXT_RE = /\.(zip|jar|apk|epub|whl|egg|aar)$/i;
const DOCUMENT_EXT_RE = /\.(doc|docx|xls|xlsx|xlsm|xlsb|et|ods|odt|numbers|rtf|html|htm|xml|csv)$/i;

function getAttachmentKind(file) {
  const name = String(file.name || '');
  if (file.type?.startsWith('image/')) return 'image';
  if (name.toLowerCase().endsWith('.pptx') || name.toLowerCase().endsWith('.ppt')) return 'pptx';
  if (name.toLowerCase().endsWith('.docx')) return 'docx';
  if (name.toLowerCase().endsWith('.xlsx') || name.toLowerCase().endsWith('.xls')) return 'xlsx';
  if (ARCHIVE_EXT_RE.test(name)) return 'archive';

  const textTypes = [
    'text/',
    'application/json',
    'application/xml',
    'application/javascript',
    'application/typescript',
    'application/x-yaml',
    'application/x-sh',
    'application/x-python',
  ];
  if (textTypes.some((t) => file.type?.startsWith(t))) return 'text';
  if (TEXT_EXT_RE.test(name)) return 'text';
  if (file.type === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (DOCUMENT_EXT_RE.test(name)) return 'document';
  return 'file';
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function truncate(value, max) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* ── 自定义弹窗与提示（替代原生 confirm/alert） ── */

let modalResolver = null;

function closeModal(result) {
  modalRootEl.classList.add('hidden');
  modalCardEl.classList.remove('modal-enter');
  const resolve = modalResolver;
  modalResolver = null;
  if (resolve) resolve(result);
}

function openModal({ icon, title, body, actions, dismissible = true }) {
  return new Promise((resolve) => {
    if (modalResolver) {
      const prev = modalResolver;
      modalResolver = null;
      prev(false);
    }
    modalResolver = resolve;

    modalIconEl.textContent = icon || '';
    modalIconEl.classList.toggle('hidden', !icon);
    modalTitleEl.textContent = title || '';
    modalBodyEl.innerHTML = '';
    if (typeof body === 'string') {
      modalBodyEl.innerHTML = body;
    } else if (body instanceof Node) {
      modalBodyEl.appendChild(body);
    }
    modalBodyEl.classList.toggle('hidden', !modalBodyEl.childNodes.length && !body);

    modalActionsEl.innerHTML = '';
    const list = actions && actions.length
      ? actions
      : [{ label: '知道了', value: true, variant: 'primary' }];

    list.forEach((action) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `modal-btn modal-btn-${action.variant || 'ghost'}`;
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        closeModal(action.value !== undefined ? action.value : true);
      });
      modalActionsEl.appendChild(btn);
    });

    modalRootEl.dataset.dismissible = dismissible ? '1' : '0';
    modalRootEl.classList.remove('hidden');
    requestAnimationFrame(() => modalCardEl.classList.add('modal-enter'));
    focusFirstModalButton();
  });
}

function focusFirstModalButton() {
  const btn = modalActionsEl.querySelector('.modal-btn-primary') || modalActionsEl.querySelector('.modal-btn');
  if (btn) btn.focus();
}

function confirmDialog({ title, message, confirmLabel = '确认', cancelLabel = '取消', danger = false, icon = '⚠️' }) {
  return openModal({
    icon,
    title,
    body: `<p>${escapeHtml(message)}</p>`,
    actions: [
      { label: cancelLabel, value: false, variant: 'ghost' },
      { label: confirmLabel, value: true, variant: danger ? 'danger' : 'primary' },
    ],
  });
}

function noticeDialog({ title, message, icon = 'ℹ️', confirmLabel = '知道了' }) {
  return openModal({
    icon,
    title,
    body: `<p>${escapeHtml(message)}</p>`,
    actions: [{ label: confirmLabel, value: true, variant: 'primary' }],
  });
}

function showToast(message, variant = 'info') {
  if (!toastRootEl) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${variant}`;
  toast.textContent = message;
  toastRootEl.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('toast-enter'));
  setTimeout(() => {
    toast.classList.remove('toast-enter');
    setTimeout(() => toast.remove(), 220);
  }, 2600);
}

function webUrl(url) {
  const value = String(url || '').trim();
  return /^https?:\/\//i.test(value) ? value : '';
}

function safeImageUrl(url) {
  const value = String(url || '').trim();
  return webUrl(value) || (/^data:image\/(?:png|jpe?g|gif|webp|bmp|tiff?);base64,/i.test(value) ? value : '');
}

// 在文件末尾启动，确保所有 const 常量都已初始化
boot();
