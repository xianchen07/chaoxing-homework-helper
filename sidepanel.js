// 配置离线 PDF.js Worker
if (typeof pdfjsLib !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.js');
}

const state = {
  tabId: null,
  frameId: 0,
  assignmentTitle: '',
  allQuestions: [],
  // 解析后的页面条目：{ id, label, rawCanvas, displayCanvas, dataUrl, targetCxId, status, statusText }
  pages: [],
  rawFileName: '',
  pdfDoc: null,
  totalPages: 0,
  savedDownloadIds: []
};

// DOM 引用
const els = {
  toggleAiConfigBtn: document.getElementById('toggleAiConfigBtn'),
  aiConfigBox: document.getElementById('aiConfigBox'),
  aiProviderSelect: document.getElementById('aiProviderSelect'),
  geminiKeyInput: document.getElementById('geminiKeyInput'),
  customEndpointRow: document.getElementById('customEndpointRow'),
  aiBaseUrlInput: document.getElementById('aiBaseUrlInput'),
  geminiModelSelect: document.getElementById('geminiModelSelect'),
  openaiModelInput: document.getElementById('openaiModelInput'),
  fetchModelsBtn: document.getElementById('fetchModelsBtn'),
  apiKeyLink: document.getElementById('apiKeyLink'),
  saveAiConfigBtn: document.getElementById('saveAiConfigBtn'),
  testAiConnBtn: document.getElementById('testAiConnBtn'),
  aiTestResult: document.getElementById('aiTestResult'),
  aiSplitMatchBtn: document.getElementById('aiSplitMatchBtn'),
  rescanBtn: document.getElementById('rescanBtn'),
  pageStatus: document.getElementById('pageStatus'),
  exportWorksheetBtn: document.getElementById('exportWorksheetBtn'),
  dropZone: document.getElementById('dropZone'),
  pdfInput: document.getElementById('pdfInput'),
  autoCropCheck: document.getElementById('autoCropCheck'),
  onlySubjectiveCheck: document.getElementById('onlySubjectiveCheck'),
  lastPagesOnlyCheck: document.getElementById('lastPagesOnlyCheck'),
  rangeBar: document.getElementById('rangeBar'),
  startPageInput: document.getElementById('startPageInput'),
  endPageInput: document.getElementById('endPageInput'),
  totalPagesHint: document.getElementById('totalPagesHint'),
  applyRangeBtn: document.getElementById('applyRangeBtn'),
  pdfSummary: document.getElementById('pdfSummary'),
  batchFileBar: document.getElementById('batchFileBar'),
  saveAllBtn: document.getElementById('saveAllBtn'),
  cleanSavedBtn: document.getElementById('cleanSavedBtn'),
  pageList: document.getElementById('pageList'),
  uploadAllBtn: document.getElementById('uploadAllBtn'),
  undoAllBtn: document.getElementById('undoAllBtn'),
  previewModal: document.getElementById('previewModal'),
  previewImg: document.getElementById('previewImg'),
  closeModalBtn: document.getElementById('closeModalBtn'),
  splitModal: document.getElementById('splitModal'),
  splitTitle: document.getElementById('splitTitle'),
  splitCountHint: document.getElementById('splitCountHint'),
  splitStage: document.getElementById('splitStage'),
  splitImg: document.getElementById('splitImg'),
  splitLinesLayer: document.getElementById('splitLinesLayer'),
  splitUndoBtn: document.getElementById('splitUndoBtn'),
  splitClearBtn: document.getElementById('splitClearBtn'),
  splitCancelBtn: document.getElementById('splitCancelBtn'),
  splitConfirmBtn: document.getElementById('splitConfirmBtn'),
  toast: document.getElementById('toast')
};

const splitState = {
  pageIndex: -1,
  ratios: [] // 0..1 之间的水平切分线 Y 比例
};

let toastTimer = null;
function showToast(msg, duration = 2400) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), duration);
}

function getTargetQuestions() {
  if (els.onlySubjectiveCheck.checked) {
    const subj = state.allQuestions.filter((q) => q.hasEditor);
    if (subj.length > 0) return subj;
  }
  return state.allQuestions;
}

/**
 * 快速扫描当前活动标签页（优先直扫主 frame，0.1s 响应，彻底避免 UEditor 子 iframe 拖垮超时）
 */
async function scanActiveTab() {
  els.pageStatus.className = 'status-pill status-idle';
  els.pageStatus.textContent = '正在扫描当前页面...';
  els.exportWorksheetBtn.disabled = true;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      setPageStatus('warn', '未检测到活动标签页。');
      return;
    }
    state.tabId = tab.id;
    const url = tab.url || '';

    if (!/^https?:\/\//i.test(url)) {
      setPageStatus(
        'warn',
        '当前是浏览器系统页，请切换到学习通作业标签页后点“刷新页面”（不影响测试 AI 或拖入 PDF）。'
      );
      state.allQuestions = [];
      updateUploadAllButton();
      return;
    }

    const withTimeout = (p, ms) =>
      Promise.race([
        p,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
      ]);

    const scanInTarget = async (allFrames) => {
      try {
        await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId: tab.id, allFrames },
            files: ['content.js']
          }),
          allFrames ? 2500 : 2000
        );
      } catch (_) {}

      const results = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames },
          func: () => {
            if (typeof window.__CX_HELPER_SCAN__ === 'function') {
              return window.__CX_HELPER_SCAN__();
            }
            return null;
          }
        }),
        allFrames ? 2500 : 2000
      );

      const frames = [];
      for (const r of results || []) {
        if (r && r.result && r.result.questions && r.result.questions.length > 0) {
          frames.push({ frameId: r.frameId, ...r.result });
        }
      }
      return frames;
    };

    // 第 1 步：先只扫顶层主页面（极快，绝大多数学习通独立作业页直接命中）
    let frames = [];
    try {
      frames = await scanInTarget(false);
    } catch (_) {}

    // 第 2 步：主页面没找到题目时，再扫所有子 frame（兼容章节内嵌作业）
    if (frames.length === 0) {
      try {
        frames = await scanInTarget(true);
      } catch (_) {}
    }

    if (frames.length === 0) {
      setPageStatus(
        'warn',
        '当前页面未识别到作业题目。请进入具体的“做作业”答题页后点“刷新页面”。'
      );
      state.allQuestions = [];
      updateUploadAllButton();
      return;
    }

    frames.sort((a, b) => {
      const aSubj = a.questions.filter((q) => q.hasEditor).length;
      const bSubj = b.questions.filter((q) => q.hasEditor).length;
      if (bSubj !== aSubj) return bSubj - aSubj;
      return b.questions.length - a.questions.length;
    });

    const best = frames[0];
    state.frameId = best.frameId;
    state.assignmentTitle = best.assignmentTitle || '学习通作业';
    state.allQuestions = best.questions || [];

    const subjCount = state.allQuestions.filter((q) => q.hasEditor).length;
    setPageStatus(
      'ok',
      `已连接：${state.assignmentTitle}（共 ${state.allQuestions.length} 题，检测到 ${subjCount} 道大题输入框）`
    );
    els.exportWorksheetBtn.disabled = false;

    if (state.pages.length > 0) {
      autoAssignQuestions();
      renderPageList();
    }
    updateUploadAllButton();
  } catch (err) {
    setPageStatus('warn', `扫描失败：${err.message || err}`);
  }
}

function setPageStatus(kind, text) {
  els.pageStatus.className = `status-pill status-${kind}`;
  els.pageStatus.textContent = text;
}

/**
 * 导出“一题一页”GoodNotes 答题纸
 */
async function handleExportWorksheet() {
  if (!state.allQuestions.length) {
    showToast('当前页面没有可导出的题目');
    return;
  }
  await chrome.storage.local.set({
    cx_export_payload: {
      assignmentTitle: state.assignmentTitle,
      questions: state.allQuestions,
      createdAt: Date.now()
    }
  });
  chrome.tabs.create({ url: chrome.runtime.getURL('print.html') });
}

/**
 * 裁剪 Canvas 四周多余白边（自动忽略极淡的横线/方格底纹，保留彩色笔迹与深色文字）
 */
function cropCanvasWhitespace(srcCanvas) {
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const imgData = ctx.getImageData(0, 0, w, h).data;

  let top = h, bottom = 0, left = w, right = 0;
  let found = false;

  // 步长 2 像素扫描，兼顾速度与精度
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const idx = (y * w + x) * 4;
      const r = imgData[idx];
      const g = imgData[idx + 1];
      const b = imgData[idx + 2];
      const a = imgData[idx + 3];

      if (a < 20) continue;

      const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxDiff = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));

      // 深色字迹（亮度 < 210）或彩色笔迹（色差 > 20）视为有效内容，忽略浅灰横线/纯白背景
      if (brightness < 210 || maxDiff > 20) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
        found = true;
      }
    }
  }

  if (!found || bottom <= top || right <= left) {
    return srcCanvas;
  }

  const pad = 28;
  const cx = Math.max(0, left - pad);
  const cy = Math.max(0, top - pad);
  const cw = Math.min(w - cx, right - left + pad * 2);
  const ch = Math.min(h - cy, bottom - top + pad * 2);

  const out = document.createElement('canvas');
  out.width = cw;
  out.height = ch;
  const outCtx = out.getContext('2d');
  outCtx.fillStyle = '#ffffff';
  outCtx.fillRect(0, 0, cw, ch);
  outCtx.drawImage(srcCanvas, cx, cy, cw, ch, 0, 0, cw, ch);
  return out;
}

/**
 * 渲染已加载 PDF 的指定页码范围 [startPage, endPage]
 */
async function renderPdfRange(startPage, endPage) {
  if (!state.pdfDoc) return;
  const total = state.totalPages;
  const s = Math.max(1, Math.min(total, Math.floor(startPage)));
  const e = Math.max(s, Math.min(total, Math.floor(endPage)));

  els.startPageInput.value = s;
  els.endPageInput.value = e;
  els.startPageInput.max = total;
  els.endPageInput.max = total;
  els.totalPagesHint.textContent = `/ 共 ${total} 页`;
  els.rangeBar.classList.remove('hidden');

  els.pdfSummary.classList.remove('hidden');
  els.pageList.innerHTML = '';

  const newPages = [];
  for (let i = s; i <= e; i++) {
    els.pdfSummary.textContent = `正在渲染第 ${i} 页（范围 ${s}~${e} / 共 ${total} 页）...`;
    const page = await state.pdfDoc.getPage(i);
    const viewport = page.getViewport({ scale: 2.0 });

    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = Math.floor(viewport.width);
    rawCanvas.height = Math.floor(viewport.height);
    const ctx = rawCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rawCanvas.width, rawCanvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;

    const displayCanvas = els.autoCropCheck.checked
      ? cropCanvasWhitespace(rawCanvas)
      : rawCanvas;

    newPages.push({
      id: `p_${Date.now()}_${i}`,
      label: `第 ${i} 页`,
      rawCanvas,
      displayCanvas,
      dataUrl: displayCanvas.toDataURL('image/png'),
      targetCxId: '',
      status: 'pending',
      statusText: '待上传'
    });
  }

  state.pages = newPages;
  autoAssignQuestions();
  renderPageList();
  updatePdfSummary();
  updateUploadAllButton();
  showToast(`已加载第 ${s}~${e} 页（共 ${newPages.length} 张）`);
}

/**
 * 解析上传/拖入的 PDF 文件
 */
async function handlePdfFile(file) {
  if (!file || !file.name.toLowerCase().endsWith('.pdf')) {
    showToast('请选择 PDF 文件');
    return;
  }

  state.rawFileName = file.name;
  els.pdfSummary.classList.remove('hidden');
  els.pdfSummary.textContent = `正在读取 ${file.name} ...`;
  els.pageList.innerHTML = '';

  try {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    state.pdfDoc = pdf;
    state.totalPages = pdf.numPages;

    let start = 1;
    const end = pdf.numPages;

    if (els.lastPagesOnlyCheck.checked) {
      const targetCount = getTargetQuestions().length;
      if (targetCount > 0 && pdf.numPages > targetCount) {
        start = pdf.numPages - targetCount + 1;
      } else if (targetCount === 0 && pdf.numPages > 10) {
        start = pdf.numPages - 4;
      }
    }

    await renderPdfRange(start, end);
  } catch (err) {
    console.error('PDF 解析失败:', err);
    els.pdfSummary.textContent = `解析失败：${err.message || err}`;
    showToast('PDF 解析失败，请确认文件未加密');
  }
}

function updatePdfSummary() {
  if (!state.pages.length) {
    els.pdfSummary.classList.add('hidden');
    els.aiSplitMatchBtn.classList.add('hidden');
    updateBatchFileBar();
    return;
  }
  els.pdfSummary.classList.remove('hidden');
  els.aiSplitMatchBtn.classList.remove('hidden');
  els.pdfSummary.innerHTML = `<span>已加载：<strong>${escapeHtml(state.rawFileName)}</strong></span><span>共 ${state.pages.length} 张图</span>`;
  updateBatchFileBar();
}

function updateBatchFileBar() {
  const hasPages = state.pages.length > 0;
  const savedCount = state.savedDownloadIds.length;
  els.batchFileBar.classList.toggle('hidden', !hasPages && savedCount === 0);
  els.saveAllBtn.classList.toggle('hidden', !hasPages);
  els.cleanSavedBtn.classList.toggle('hidden', savedCount === 0);
  els.cleanSavedBtn.textContent = `清理已存图 (${savedCount})`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (s) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[s]));
}

/**
 * 自动按顺序将 PDF 页面映射到学习通题目
 */
function autoAssignQuestions() {
  const targetQs = getTargetQuestions();
  state.pages.forEach((p, idx) => {
    if (targetQs[idx]) {
      p.targetCxId = targetQs[idx].cxId;
    } else {
      p.targetCxId = '';
    }
  });
}

/**
 * 切换“自动裁白边”时实时重新生成所有图片
 */
function rebuildDisplayImages() {
  const shouldCrop = els.autoCropCheck.checked;
  for (const p of state.pages) {
    p.displayCanvas = shouldCrop ? cropCanvasWhitespace(p.rawCanvas) : p.rawCanvas;
    p.dataUrl = p.displayCanvas.toDataURL('image/png');
  }
  renderPageList();
}

/**
 * 按 Y 轴比例数组（0~1）将 Canvas 切分为多张独立小图
 */
function sliceCanvasByRatios(srcCanvas, ratios) {
  const sorted = [...ratios]
    .filter((r) => r > 0.02 && r < 0.98)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return [];

  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const cuts = [0, ...sorted.map((r) => Math.round(r * h)), h];
  const parts = [];

  for (let i = 0; i < cuts.length - 1; i++) {
    const y0 = cuts[i];
    const y1 = cuts[i + 1];
    const ch = y1 - y0;
    if (ch < 24) continue;

    const part = document.createElement('canvas');
    part.width = w;
    part.height = ch;
    const ctx = part.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, ch);
    ctx.drawImage(srcCanvas, 0, y0, w, ch, 0, 0, w, ch);
    parts.push(part);
  }
  return parts;
}

/**
 * 用切分后的多张 Canvas 替换指定索引的页面，并自动顺延题号
 */
function applySplitParts(pageIndex, rawParts) {
  if (!rawParts || rawParts.length <= 1) return;
  const orig = state.pages[pageIndex];
  const shouldCrop = els.autoCropCheck.checked;

  const newItems = rawParts.map((partCanvas, i) => {
    const displayCanvas = shouldCrop ? cropCanvasWhitespace(partCanvas) : partCanvas;
    return {
      id: `p_${Date.now()}_${pageIndex}_${i}`,
      label: `${orig.label}(${i + 1})`,
      rawCanvas: partCanvas,
      displayCanvas,
      dataUrl: displayCanvas.toDataURL('image/png'),
      targetCxId: '',
      status: 'pending',
      statusText: '待上传'
    };
  });

  state.pages.splice(pageIndex, 1, ...newItems);
  autoAssignQuestions();
  renderPageList();
  updatePdfSummary();
  updateUploadAllButton();
}

/**
 * 自动按大块水平留白将一页拆成多道题
 */
function autoSplitPageByWhitespace(pageIndex) {
  const p = state.pages[pageIndex];
  if (!p) return;

  const src = p.displayCanvas;
  const w = src.width;
  const h = src.height;
  const ctx = src.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, w, h).data;

  // 统计每行（步长 2px）是否包含有效笔迹
  const rowHasInk = new Uint8Array(h);
  for (let y = 0; y < h; y += 2) {
    let inkPixels = 0;
    for (let x = 0; x < w; x += 3) {
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const a = data[idx + 3];
      if (a < 20) continue;
      const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxDiff = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
      if (brightness < 210 || maxDiff > 20) {
        inkPixels++;
        if (inkPixels >= 4) {
          rowHasInk[y] = 1;
          if (y + 1 < h) rowHasInk[y + 1] = 1;
          break;
        }
      }
    }
  }

  // 找出所有大块空白带（高度 >= 4.5% 页高且至少 68px）
  const minGap = Math.max(68, Math.floor(h * 0.045));
  const minBlock = Math.max(40, Math.floor(h * 0.03));
  const cutRatios = [];

  let firstInk = -1;
  let lastInk = -1;
  for (let y = 0; y < h; y++) {
    if (rowHasInk[y]) {
      if (firstInk === -1) firstInk = y;
      lastInk = y;
    }
  }

  if (firstInk === -1 || lastInk - firstInk < minBlock * 2) {
    showToast('当前页未检测到多道题的大块留白，建议点「切分」手动点一下');
    return;
  }

  let gapStart = -1;
  let lastCutY = firstInk;

  for (let y = firstInk; y <= lastInk; y++) {
    if (!rowHasInk[y]) {
      if (gapStart === -1) gapStart = y;
    } else {
      if (gapStart !== -1) {
        const gapLen = y - gapStart;
        const midY = Math.floor((gapStart + y) / 2);
        if (gapLen >= minGap && midY - lastCutY >= minBlock && lastInk - midY >= minBlock) {
          cutRatios.push(midY / h);
          lastCutY = midY;
        }
        gapStart = -1;
      }
    }
  }

  if (cutRatios.length === 0) {
    showToast('未检测到明显大块留白，请点「切分」手动点一下画线切开', 3000);
    return;
  }

  const parts = sliceCanvasByRatios(src, cutRatios);
  if (parts.length <= 1) {
    showToast('切分结果不足 2 份，请尝试手动「切分」');
    return;
  }

  applySplitParts(pageIndex, parts);
  showToast(`已自动拆分为 ${parts.length} 道题，题号已顺延`);
}

/**
 * 打开手动点击切分弹窗
 */
function openSplitModal(pageIndex) {
  const p = state.pages[pageIndex];
  if (!p) return;
  splitState.pageIndex = pageIndex;
  splitState.ratios = [];
  els.splitTitle.textContent = `切分 ${p.label}`;
  els.splitImg.src = p.displayCanvas.toDataURL('image/png');
  renderSplitLines();
  els.splitModal.classList.remove('hidden');
}

function renderSplitLines() {
  els.splitLinesLayer.innerHTML = '';
  const sorted = [...splitState.ratios].sort((a, b) => a - b);
  sorted.forEach((r) => {
    const line = document.createElement('div');
    line.className = 'split-line';
    line.style.top = `${(r * 100).toFixed(2)}%`;
    els.splitLinesLayer.appendChild(line);
  });

  if (sorted.length === 0) {
    els.splitCountHint.textContent = '在两道题之间点一下画分割线';
    els.splitConfirmBtn.disabled = true;
    els.splitConfirmBtn.textContent = '确认切分';
  } else {
    els.splitCountHint.textContent = `已画 ${sorted.length} 刀，将切分为 ${sorted.length + 1} 张图`;
    els.splitConfirmBtn.disabled = false;
    els.splitConfirmBtn.textContent = `确认切分为 ${sorted.length + 1} 张`;
  }
}

/**
 * 合并当前页与下一页为一张垂直长图（解决一道大题写两页的问题）
 */
function mergeWithNextPage(index) {
  if (index < 0 || index >= state.pages.length - 1) return;
  const cur = state.pages[index];
  const next = state.pages[index + 1];

  const c1 = cur.displayCanvas;
  const c2 = next.displayCanvas;
  const gap = 16;
  const width = Math.max(c1.width, c2.width);
  const height = c1.height + c2.height + gap;

  const merged = document.createElement('canvas');
  merged.width = width;
  merged.height = height;
  const ctx = merged.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(c1, Math.floor((width - c1.width) / 2), 0);
  ctx.drawImage(c2, Math.floor((width - c2.width) / 2), c1.height + gap);

  cur.label = `${cur.label} + ${next.label.replace(/^第\s*/, '')}`;
  cur.rawCanvas = merged;
  cur.displayCanvas = els.autoCropCheck.checked ? cropCanvasWhitespace(merged) : merged;
  cur.dataUrl = cur.displayCanvas.toDataURL('image/png');
  cur.status = 'pending';
  cur.statusText = '待上传';

  state.pages.splice(index + 1, 1);
  autoAssignQuestions();
  renderPageList();
  updatePdfSummary();
  updateUploadAllButton();
  showToast('已合并为一张长图，题号已自动顺延');
}

/**
 * 复制图片到系统剪贴板
 */
async function copyPageImage(pageObj) {
  try {
    const blob = await new Promise((resolve) =>
      pageObj.displayCanvas.toBlob(resolve, 'image/png')
    );
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast(`已复制 ${pageObj.label}，可直接 Ctrl+V 粘贴`);
    return true;
  } catch (err) {
    console.error('复制失败:', err);
    showToast('复制失败，请点击侧边栏后再试');
    return false;
  }
}

/**
 * 下载单题高清 PNG 到下载目录的 chaoxing_temp 子目录，并记录 downloadId 方便交完一键删除
 */
async function downloadPageImage(pageObj, silent = false) {
  const safeName = (pageObj.label || 'homework')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const filename = `chaoxing_temp/${safeName || 'answer'}.png`;

  if (chrome.downloads && typeof chrome.downloads.download === 'function') {
    try {
      const downloadId = await chrome.downloads.download({
        url: pageObj.dataUrl,
        filename,
        conflictAction: 'overwrite',
        saveAs: false
      });
      if (typeof downloadId === 'number' && !state.savedDownloadIds.includes(downloadId)) {
        state.savedDownloadIds.push(downloadId);
        await chrome.storage.local.set({ cx_saved_download_ids: state.savedDownloadIds });
        updateBatchFileBar();
      }
      if (!silent) {
        showToast(`已存到 下载/${filename}（传完可点「清理已存图」删除）`, 3000);
      }
      return true;
    } catch (err) {
      console.warn('[CX-Helper] downloads.download 失败，回退普通下载:', err);
    }
  }

  const a = document.createElement('a');
  a.href = pageObj.dataUrl;
  a.download = `${safeName || 'answer'}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (!silent) showToast(`已保存到下载文件夹：${a.download}`);
  return true;
}

/**
 * 一键保存当前列表中的所有题图到 下载/chaoxing_temp/
 */
async function handleSaveAllImages() {
  if (!state.pages.length) return;
  els.saveAllBtn.disabled = true;
  let ok = 0;
  for (const p of state.pages) {
    if (await downloadPageImage(p, true)) ok++;
  }
  els.saveAllBtn.disabled = false;
  showToast(`已一键保存 ${ok} 张图到「下载/chaoxing_temp」，传完点「清理已存图」即可删除`, 3600);
}

/**
 * 一键从硬盘和浏览器下载记录中彻底删除本次保存的临时图片
 */
async function handleCleanSavedImages() {
  const ids = [...state.savedDownloadIds];
  if (ids.length === 0) return;

  els.cleanSavedBtn.disabled = true;
  let removed = 0;
  for (const id of ids) {
    try {
      await chrome.downloads.removeFile(id);
      removed++;
    } catch (_) {
      // 文件可能已被用户手动删过，继续清下载记录
    }
    try {
      await chrome.downloads.erase({ id });
    } catch (_) {}
  }

  state.savedDownloadIds = [];
  await chrome.storage.local.set({ cx_saved_download_ids: [] });
  els.cleanSavedBtn.disabled = false;
  updateBatchFileBar();
  showToast(`已彻底清理 ${removed} 张临时图片及下载记录 ✓`, 3000);
}

/**
 * 上传单个页面到学习通对应题目输入框
 */
async function uploadSinglePage(pageObj) {
  if (!state.tabId || !state.allQuestions.length) {
    await copyPageImage(pageObj);
    showToast('未检测到学习通题目，已为你复制图片，可直接 Ctrl+V');
    return false;
  }

  if (!pageObj.targetCxId) {
    showToast('该页未指定对应题号（已设为跳过）');
    return false;
  }

  pageObj.status = 'uploading';
  pageObj.statusText = '上传中...';
  renderPageList();

  const fileName = `homework_${pageObj.targetCxId}.png`;
  let resp = null;
  try {
    resp = await chrome.tabs.sendMessage(
      state.tabId,
      {
        type: 'UPLOAD_IMAGE',
        cxId: pageObj.targetCxId,
        dataUrl: pageObj.dataUrl,
        fileName
      },
      { frameId: state.frameId }
    );
  } catch (err) {
    resp = { ok: false, error: err?.message || String(err) };
  }

  if (resp && resp.ok) {
    pageObj.status = 'done';
    pageObj.statusText = resp.verified ? '已上传 ✓' : '已触发上传 ✓';
    renderPageList();
    updateUploadAllButton();
    return true;
  }

  // 兜底处理：区分“禁止粘贴需点上传按钮选图”与“可手动 Ctrl+V”
  if (resp && resp.needFileUpload) {
    pageObj.status = 'manual';
    pageObj.statusText = '禁粘贴，请点「存图」上传';
    renderPageList();
    updateUploadAllButton();
    showToast(resp.error, 3600);
    return false;
  }

  await copyPageImage(pageObj);
  pageObj.status = 'manual';
  pageObj.statusText = '已复制，请按 Ctrl+V';
  renderPageList();
  updateUploadAllButton();
  return false;
}

/**
 * 撤回单道题刚刚插入的图片
 */
async function undoSinglePage(pageObj) {
  if (!state.tabId || !pageObj.targetCxId) return false;
  try {
    const resp = await chrome.tabs.sendMessage(
      state.tabId,
      { type: 'UNDO_UPLOAD', cxId: pageObj.targetCxId },
      { frameId: state.frameId }
    );
    if (resp && resp.ok) {
      pageObj.status = 'pending';
      pageObj.statusText = '已撤回';
      renderPageList();
      updateUploadAllButton();
      showToast(`已撤回 ${pageObj.label} 刚才插入的图片`);
      return true;
    }
    showToast(resp?.error || '没有可撤回的记录');
    return false;
  } catch (err) {
    showToast(`撤回失败：${err.message || err}`);
    return false;
  }
}

/**
 * 一键撤回本次已上传的所有题目图片
 */
async function handleUndoAll() {
  const uploaded = state.pages.filter((p) => p.status === 'done' && p.targetCxId);
  if (uploaded.length === 0) {
    showToast('当前没有可撤回的上传记录');
    return;
  }
  let count = 0;
  for (const p of uploaded) {
    const ok = await undoSinglePage(p);
    if (ok) count++;
  }
  showToast(`已一键撤回 ${count} 道题的图片`);
}

/**
 * 一键自动填入所有已匹配题目
 */
async function handleUploadAll() {
  const tasks = state.pages.filter((p) => !!p.targetCxId);
  if (tasks.length === 0) {
    showToast('没有已匹配题号的页面');
    return;
  }

  els.uploadAllBtn.disabled = true;
  els.uploadAllBtn.textContent = `正在依次自动上传 (0/${tasks.length})...`;

  let okCount = 0;
  for (let i = 0; i < tasks.length; i++) {
    els.uploadAllBtn.textContent = `正在依次自动上传 (${i + 1}/${tasks.length})...`;
    const ok = await uploadSinglePage(tasks[i]);
    if (ok) okCount++;
    // 间隔 800ms 防止超星并发上传限流
    if (i < tasks.length - 1) {
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  els.uploadAllBtn.textContent = '一键自动填入所有已匹配题目';
  updateUploadAllButton();
  showToast(`完成！已自动处理 ${okCount}/${tasks.length} 题，请核对后手动提交`, 3600);
}

function updateUploadAllButton() {
  const hasMatched =
    state.allQuestions.length > 0 && state.pages.some((p) => !!p.targetCxId);
  els.uploadAllBtn.disabled = !hasMatched;

  const hasUploaded = state.pages.some((p) => p.status === 'done' && !!p.targetCxId);
  els.undoAllBtn.classList.toggle('hidden', !hasUploaded);
}

/**
 * 渲染页面卡片列表
 */
function renderPageList() {
  els.pageList.innerHTML = '';
  const targetQs = getTargetQuestions();

  state.pages.forEach((p, idx) => {
    const item = document.createElement('div');
    item.className = `page-item ${
      p.status === 'done' ? 'status-done' : p.status === 'manual' ? 'status-manual' : ''
    }`;

    const top = document.createElement('div');
    top.className = 'page-top';

    const thumb = document.createElement('img');
    thumb.className = 'page-thumb';
    thumb.src = p.dataUrl;
    thumb.title = '点击放大预览';
    thumb.addEventListener('click', () => {
      els.previewImg.src = p.dataUrl;
      els.previewModal.classList.remove('hidden');
    });

    const info = document.createElement('div');
    info.className = 'page-info';

    const headerLine = document.createElement('div');
    headerLine.className = 'page-header-line';

    const label = document.createElement('span');
    label.className = 'page-label';
    label.textContent = p.label;

    const badge = document.createElement('span');
    badge.className = `page-badge ${
      p.status === 'done' ? 'ok' : p.status === 'manual' ? 'warn' : ''
    }`;
    badge.textContent = p.statusText;

    headerLine.appendChild(label);
    headerLine.appendChild(badge);

    // 题目下拉选择框
    const select = document.createElement('select');
    select.className = 'target-select';

    const skipOpt = document.createElement('option');
    skipOpt.value = '';
    skipOpt.textContent = targetQs.length ? '-- 跳过此页不上传 --' : '-- 未检测到学习通题目（仅复制）--';
    select.appendChild(skipOpt);

    targetQs.forEach((q) => {
      const opt = document.createElement('option');
      opt.value = q.cxId;
      const shortTitle = q.title.length > 20 ? q.title.slice(0, 20) + '…' : q.title;
      opt.textContent = `第 ${q.index} 题：${shortTitle}`;
      if (q.cxId === p.targetCxId) opt.selected = true;
      select.appendChild(opt);
    });

    select.addEventListener('change', () => {
      p.targetCxId = select.value;
      updateUploadAllButton();
      // 选定题号时在左侧学习通页面滚动高亮该题，方便核对
      if (p.targetCxId && state.tabId) {
        chrome.tabs
          .sendMessage(
            state.tabId,
            { type: 'HIGHLIGHT_QUESTION', cxId: p.targetCxId },
            { frameId: state.frameId }
          )
          .catch(() => {});
      }
    });

    const actions = document.createElement('div');
    actions.className = 'page-actions';

    const uploadBtn = document.createElement('button');
    uploadBtn.className = 'btn-mini accent';
    uploadBtn.textContent = '上传此题';
    uploadBtn.disabled = !p.targetCxId || !state.allQuestions.length;
    uploadBtn.addEventListener('click', () => uploadSinglePage(p));

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-mini';
    copyBtn.textContent = '复制图';
    copyBtn.addEventListener('click', () => copyPageImage(p));

    actions.appendChild(uploadBtn);
    if (p.status === 'done') {
      const undoBtn = document.createElement('button');
      undoBtn.className = 'btn-mini danger';
      undoBtn.textContent = '撤回';
      undoBtn.title = '撤回刚才插入到该题输入框的内容';
      undoBtn.addEventListener('click', () => undoSinglePage(p));
      actions.appendChild(undoBtn);
    }
    actions.appendChild(copyBtn);

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn-mini';
    saveBtn.textContent = '存图';
    saveBtn.title = '下载为 PNG 图片（适用于禁粘贴、需手动点工具栏选图的题目）';
    saveBtn.addEventListener('click', () => downloadPageImage(p));
    actions.appendChild(saveBtn);

    const splitBtn = document.createElement('button');
    splitBtn.className = 'btn-mini';
    splitBtn.textContent = '切分';
    splitBtn.title = '一页写了多道题时，点此手动点击画线切开';
    splitBtn.addEventListener('click', () => openSplitModal(idx));
    actions.appendChild(splitBtn);

    const autoSplitBtn = document.createElement('button');
    autoSplitBtn.className = 'btn-mini';
    autoSplitBtn.textContent = '自动拆';
    autoSplitBtn.title = '按大块空白自动把一页拆成多道题';
    autoSplitBtn.addEventListener('click', () => autoSplitPageByWhitespace(idx));
    actions.appendChild(autoSplitBtn);

    if (idx < state.pages.length - 1) {
      const mergeBtn = document.createElement('button');
      mergeBtn.className = 'btn-mini';
      mergeBtn.textContent = '合并下页';
      mergeBtn.title = '如果这道大题写了 2 页，点此拼成一张长图';
      mergeBtn.addEventListener('click', () => mergeWithNextPage(idx));
      actions.appendChild(mergeBtn);
    }

    info.appendChild(headerLine);
    info.appendChild(select);
    info.appendChild(actions);

    top.appendChild(thumb);
    top.appendChild(info);
    item.appendChild(top);
    els.pageList.appendChild(item);
  });
}

/**
 * 把 Canvas 压缩成适合 AI 视觉分析的 Base64 JPEG（最大边 1400px，兼顾清晰度与速度）
 */
function canvasToAiJpegBase64(srcCanvas) {
  const maxDim = 1400;
  let w = srcCanvas.width;
  let h = srcCanvas.height;
  if (w > maxDim || h > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const ctx = tmp.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(srcCanvas, 0, 0, w, h);
  return tmp.toDataURL('image/jpeg', 0.85).split(',')[1];
}

/**
 * 按坐标 box_2d = [ymin, xmin, ymax, xmax] 从高清 Canvas 裁切区域
 * 自动兼容 0~1000 归一化坐标与绝对像素坐标（适配 Gemini 与国内 Qwen-VL / GLM-4V）
 */
function cropCanvasByBox2d(srcCanvas, box2d) {
  const nums = box2d.map((v) => Number(v) || 0);
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const maxVal = Math.max(...nums);

  let x0, y0, x1, y1;
  if (maxVal <= 1000) {
    // 0~1000 归一化坐标
    const [ymin, xmin, ymax, xmax] = nums.map((v) => Math.max(0, Math.min(1000, v)));
    if (ymax <= ymin || xmax <= xmin) return null;
    x0 = Math.floor((xmin / 1000) * w);
    y0 = Math.floor((ymin / 1000) * h);
    x1 = Math.ceil((xmax / 1000) * w);
    y1 = Math.ceil((ymax / 1000) * h);
  } else {
    // 部分模型返回基于压缩图（最大边 1400）的像素坐标，按比例映射回高清 Canvas
    const maxDim = 1400;
    const scaleBack = Math.max(w, h) > maxDim ? Math.max(w, h) / maxDim : 1;
    const [ymin, xmin, ymax, xmax] = nums;
    if (ymax <= ymin || xmax <= xmin) return null;
    x0 = Math.floor(xmin * scaleBack);
    y0 = Math.floor(ymin * scaleBack);
    x1 = Math.ceil(xmax * scaleBack);
    y1 = Math.ceil(ymax * scaleBack);
  }

  const pad = 18;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w, x1 + pad);
  y1 = Math.min(h, y1 + pad);
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 20 || ch < 20) return null;

  const out = document.createElement('canvas');
  out.width = cw;
  out.height = ch;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(srcCanvas, x0, y0, cw, ch, 0, 0, cw, ch);
  return out;
}

/**
 * 垂直拼接多张 Canvas（用于同一道题跨页自动合并）
 */
function stackCanvasesVertically(canvases) {
  if (canvases.length === 1) return canvases[0];
  const gap = 16;
  const width = Math.max(...canvases.map((c) => c.width));
  const height = canvases.reduce((sum, c) => sum + c.height, 0) + gap * (canvases.length - 1);

  const merged = document.createElement('canvas');
  merged.width = width;
  merged.height = height;
  const ctx = merged.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  let y = 0;
  for (const c of canvases) {
    ctx.drawImage(c, Math.floor((width - c.width) / 2), y);
    y += c.height + gap;
  }
  return merged;
}

const AI_PROVIDER_PRESETS = {
  gemini: {
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1/interactions',
    defaultModel: 'gemini-3.5-flash-lite',
    keyUrl: 'https://aistudio.google.com/apikey'
  },
  zhipu: {
    name: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    defaultModel: 'glm-4.6v-flash',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  },
  dashscope: {
    name: '百炼',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultModel: 'qwen-vl-plus',
    keyUrl: 'https://bailian.console.aliyun.com/'
  },
  siliconflow: {
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1/chat/completions',
    defaultModel: 'Qwen/Qwen3-VL-8B-Instruct',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak'
  },
  openai_custom: {
    name: '自定义',
    baseUrl: '',
    defaultModel: '',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  }
};

// 内存缓存各平台独立配置：{ [provider]: { apiKey, model, baseUrl, verified } }
let aiProfiles = {};

function getProviderProfile(provider) {
  const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.zhipu;
  const saved = aiProfiles[provider] || {};
  let model = (saved.model || preset.defaultModel || '').trim();
  if (provider === 'gemini' && (!model || model === 'gemini-4-argon')) {
    model = preset.defaultModel;
  }
  if (provider === 'zhipu' && (!model || /^glm-4-flash$/i.test(model))) {
    model = preset.defaultModel;
  }
  const baseUrl = (saved.baseUrl !== undefined ? saved.baseUrl : preset.baseUrl).trim();
  return {
    provider,
    apiKey: (saved.apiKey || '').trim(),
    model,
    baseUrl,
    verified: !!saved.verified
  };
}

async function saveProviderProfile(provider, patch) {
  const cur = getProviderProfile(provider);
  const next = {
    apiKey: patch.apiKey !== undefined ? String(patch.apiKey).trim() : cur.apiKey,
    model: patch.model !== undefined ? String(patch.model).trim() : cur.model,
    baseUrl: patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : cur.baseUrl,
    verified: patch.verified !== undefined ? !!patch.verified : cur.verified
  };
  aiProfiles[provider] = next;
  await chrome.storage.local.set({
    cx_ai_provider: provider,
    cx_ai_profiles: aiProfiles
  });
  return { provider, ...next };
}

function loadProviderIntoUi(provider) {
  const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini;
  const prof = getProviderProfile(provider);
  const isGemini = provider === 'gemini';

  els.aiProviderSelect.value = provider;
  els.geminiKeyInput.value = prof.apiKey;
  els.geminiModelSelect.classList.toggle('hidden', !isGemini);
  els.openaiModelInput.classList.toggle('hidden', isGemini);
  els.fetchModelsBtn.classList.toggle('hidden', isGemini);
  els.customEndpointRow.classList.toggle('hidden', isGemini);
  els.apiKeyLink.href = preset.keyUrl;

  if (isGemini) {
    els.geminiModelSelect.value = prof.model || preset.defaultModel;
  } else {
    els.openaiModelInput.value = prof.model || preset.defaultModel;
    els.aiBaseUrlInput.value = prof.baseUrl || preset.baseUrl;
  }

  updateAiButtonBadge(provider, !!prof.apiKey, prof.verified);
}

function getCurrentAiConfigFromInputs() {
  const provider = els.aiProviderSelect.value || 'gemini';
  const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini;
  const apiKey = els.geminiKeyInput.value.trim();
  const isGemini = provider === 'gemini';
  const model = isGemini
    ? els.geminiModelSelect.value || preset.defaultModel
    : els.openaiModelInput.value.trim() || preset.defaultModel;
  const baseUrl = isGemini
    ? preset.baseUrl
    : els.aiBaseUrlInput.value.trim() || preset.baseUrl;
  return { provider, apiKey, model, baseUrl };
}

/**
 * 调用当前选中平台（Gemini 或国内 OpenAI 兼容视觉接口）进行手写作业视觉定位、跨页归组与题号匹配
 */
async function handleAiSplitAndMatch() {
  if (!state.pages.length) {
    showToast('请先拖入 PDF 文件');
    return;
  }

  const { provider, apiKey, model: preferredModel, baseUrl } = getCurrentAiConfigFromInputs();
  const isGemini = provider === 'gemini';

  // 免费层可用模型自动回退队列（仅 Gemini 使用）
  const fallbackQueue = [
    preferredModel,
    'gemini-3.5-flash-lite',
    'gemini-4-hydrogen',
    'gemma-4-31b-it'
  ].filter((v, i, arr) => v && v !== 'gemini-4-argon' && arr.indexOf(v) === i);

  if (!apiKey) {
    const pName = (AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini).name;
    els.aiConfigBox.classList.remove('hidden');
    els.geminiKeyInput.focus();
    showToast(`请先在顶部「AI 设置」填入 ${pName} 的 API Key`, 3200);
    return;
  }

  const targetQs = getTargetQuestions();
  const qDescList = targetQs.length
    ? targetQs.map((q) => `- 第 ${q.index} 题：${q.title}`).join('\n')
    : '（当前未连接学习通页面，请仅根据手写题号 1, 2, 3... 分组）';

  const promptText = `你是一个精准的手写作业切图与题号匹配助手。
用户上传了 ${state.pages.length} 张手写作业页面图片（按顺序编号 page_index 为 0 到 ${state.pages.length - 1}）。

学习通当前作业的题目列表如下：
${qDescList}

请你仔细识别每一张图片中的所有手写答题区域，并输出严格合法的 JSON（不要输出任何额外解释或 markdown 标记），格式如下：
{
  "segments": [
    {
      "page_index": 0,
      "question_index": 1,
      "box_2d": [ymin, xmin, ymax, xmax]
    }
  ]
}

规则要求：
1. box_2d 必须是 [ymin, xmin, ymax, xmax] 四个 0~1000 之间的整数归一化坐标，完整框住该道题的题号、所有手写步骤、公式和图形，尽量不要切掉字迹，也不要包含下一题的内容。
2. question_index 是这道手写解答对应的题目序号（正整数，优先对应上面学习通列表里的“第 X 题”；如果某道题跨页书写，请输出两个 segment，且它们的 question_index 相同）。
3. 如果同一页写了多道题，请分别输出多个 segment。
4. 只返回 JSON 对象本身。`;

  els.aiSplitMatchBtn.disabled = true;
  const origBtnText = els.aiSplitMatchBtn.textContent;
  els.aiSplitMatchBtn.textContent = '✨ AI 正在看图抠题与匹配题号...';

  try {
    let rawText = '';

    if (isGemini) {
      const inputItems = [{ type: 'text', text: promptText }];
      state.pages.forEach((p, idx) => {
        inputItems.push({ type: 'text', text: `[图片 page_index=${idx}（${p.label}）]` });
        inputItems.push({
          type: 'image',
          mime_type: 'image/jpeg',
          data: canvasToAiJpegBase64(p.rawCanvas)
        });
      });

      let data = null;
      let lastErr = null;
      for (const candidateModel of fallbackQueue) {
        els.aiSplitMatchBtn.textContent = `✨ 正在用 ${candidateModel} 看图抠题...`;
        const resp = await fetch('https://generativelanguage.googleapis.com/v1/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Api-Revision': '2026-05-20'
          },
          body: JSON.stringify({
            model: candidateModel,
            store: false,
            input: [{ type: 'user_input', content: inputItems }]
          })
        });

        const body = await resp.json().catch(() => ({}));
        if (resp.ok) {
          data = body;
          break;
        }
        const errMsg = body?.error?.message || `HTTP ${resp.status}`;
        lastErr = new Error(errMsg);
        if (/high demand|overloaded|unavailable|503|429|temporar/i.test(errMsg)) {
          continue;
        }
        throw lastErr;
      }

      if (!data) {
        throw lastErr || new Error('所有备用模型当前均较拥堵，请稍后再试');
      }

      if (Array.isArray(data.steps)) {
        for (const step of data.steps) {
          if (step.type === 'model_output' && Array.isArray(step.content)) {
            for (const part of step.content) {
              if (part.type === 'text' && part.text) rawText += part.text;
            }
          }
        }
      } else if (Array.isArray(data.outputs)) {
        for (const out of data.outputs) {
          if (out.type === 'text' && out.text) rawText += out.text;
        }
      }
    } else {
      // OpenAI 兼容多模态接口（智谱 GLM-4.6V/4V-Flash / 通义千问 Qwen-VL / 硅基流动 / 自定义）
      if (!baseUrl || !preferredModel) {
        throw new Error('请在「AI 设置」中填写完整的接口地址和模型名');
      }

      const callOpenAiVision = async (parts) => {
        const resp = await fetch(baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model: preferredModel,
            messages: [{ role: 'user', content: parts }],
            temperature: 0.1
          })
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(body?.error?.message || body?.message || `HTTP ${resp.status}`);
        }
        const msgContent = body?.choices?.[0]?.message?.content;
        if (typeof msgContent === 'string') return msgContent;
        if (Array.isArray(msgContent)) return msgContent.map((c) => c.text || '').join('');
        return '';
      };

      // 初代 glm-4v-flash 仅支持单张图片输入：多页时自动逐页识别并汇总 segments
      const isSingleImageModel = /^glm-4v-flash$/i.test(preferredModel);
      if (isSingleImageModel && state.pages.length > 1) {
        const mergedSegments = [];
        for (let idx = 0; idx < state.pages.length; idx++) {
          const p = state.pages[idx];
          els.aiSplitMatchBtn.textContent = `✨ 正在用 ${preferredModel} 逐页抠题 (${idx + 1}/${state.pages.length})...`;
          const singlePrompt = `你是一个精准的手写作业切图与题号匹配助手。
当前提供的是第 ${idx + 1} 张手写作业页面图片（请将输出中的 page_index 固定填为 ${idx}）。
学习通当前作业题目列表：
${qDescList}

请识别这张图片中的所有手写答题区域，只返回严格合法的 JSON：
{"segments":[{"page_index":${idx},"question_index":1,"box_2d":[ymin,xmin,ymax,xmax]}]}
规则：box_2d 为 0~1000 归一化坐标，完整框住该题手写内容；question_index 为对应题号。`;

          const pageText = await callOpenAiVision([
            { type: 'text', text: singlePrompt },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${canvasToAiJpegBase64(p.rawCanvas)}` }
            }
          ]);
          const m = pageText.replace(/```json|```/gi, '').match(/\{[\s\S]*\}/);
          if (m) {
            const obj = JSON.parse(m[0]);
            if (Array.isArray(obj.segments)) {
              for (const s of obj.segments) {
                mergedSegments.push({ ...s, page_index: idx });
              }
            }
          }
        }
        rawText = JSON.stringify({ segments: mergedSegments });
      } else {
        els.aiSplitMatchBtn.textContent = `✨ 正在用 ${preferredModel} 看图抠题...`;
        const contentParts = [{ type: 'text', text: promptText }];
        state.pages.forEach((p, idx) => {
          contentParts.push({ type: 'text', text: `[图片 page_index=${idx}（${p.label}）]` });
          contentParts.push({
            type: 'image_url',
            image_url: {
              url: `data:image/jpeg;base64,${canvasToAiJpegBase64(p.rawCanvas)}`
            }
          });
        });
        rawText = await callOpenAiVision(contentParts);
      }
    }

    const jsonMatch = rawText.replace(/```json|```/gi, '').match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('AI 未返回标准 JSON，请重试');
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const segments = Array.isArray(parsed.segments) ? parsed.segments : [];
    if (segments.length === 0) {
      throw new Error('AI 未在页面中识别到手写题目区域');
    }

    // 按 question_index 分组，自动完成高清抠图 + 跨页拼接
    const grouped = new Map();
    for (const seg of segments) {
      const pIdx = Number(seg.page_index);
      const qIdx = Number(seg.question_index);
      const srcPage = state.pages[pIdx];
      if (!srcPage || !Array.isArray(seg.box_2d) || seg.box_2d.length !== 4) continue;

      const cropped = cropCanvasByBox2d(srcPage.rawCanvas, seg.box_2d);
      if (!cropped) continue;

      const key = Number.isFinite(qIdx) && qIdx > 0 ? qIdx : 999;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ pageLabel: srcPage.label, canvas: cropped });
    }

    if (grouped.size === 0) {
      throw new Error('AI 返回的坐标无效，请重试或使用手动切分');
    }

    const sortedKeys = Array.from(grouped.keys()).sort((a, b) => a - b);
    const shouldCrop = els.autoCropCheck.checked;
    const newPages = [];

    for (const qIdx of sortedKeys) {
      const parts = grouped.get(qIdx);
      const stacked = stackCanvasesVertically(parts.map((x) => x.canvas));
      const displayCanvas = shouldCrop ? cropCanvasWhitespace(stacked) : stacked;

      // 尝试在学习通题目列表中精准匹配 question_index
      const matchedQ =
        targetQs.find((q) => q.index === qIdx) ||
        state.allQuestions.find((q) => q.index === qIdx) ||
        null;

      const fromLabels = [...new Set(parts.map((x) => x.pageLabel))].join('+');
      newPages.push({
        id: `ai_${Date.now()}_${qIdx}`,
        label: `AI 第 ${qIdx} 题（来自 ${fromLabels}）`,
        rawCanvas: stacked,
        displayCanvas,
        dataUrl: displayCanvas.toDataURL('image/png'),
        targetCxId: matchedQ ? matchedQ.cxId : '',
        status: 'pending',
        statusText: matchedQ ? 'AI 已匹配' : '待选题目'
      });
    }

    state.pages = newPages;
    renderPageList();
    updatePdfSummary();
    updateUploadAllButton();
    showToast(`✨ AI 抠题完成！共识别并匹配 ${newPages.length} 道题`, 3200);
  } catch (err) {
    console.error('[CX-Helper AI]', err);
    showToast(`AI 识别失败：${err.message || err}`, 4000);
  } finally {
    els.aiSplitMatchBtn.disabled = false;
    els.aiSplitMatchBtn.textContent = origBtnText;
  }
}

function updateAiButtonBadge(provider, hasKey, verified) {
  const pName = (AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini).name;
  if (verified) {
    els.toggleAiConfigBtn.textContent = `${pName} 已连接 ✓`;
    els.toggleAiConfigBtn.classList.add('ai-ready');
  } else if (hasKey) {
    els.toggleAiConfigBtn.textContent = `${pName} 待测试`;
    els.toggleAiConfigBtn.classList.remove('ai-ready');
  } else {
    els.toggleAiConfigBtn.textContent = `${pName} 未配置`;
    els.toggleAiConfigBtn.classList.remove('ai-ready');
  }
}

function diagnoseAiError(errMsg, provider = 'gemini') {
  const msg = String(errMsg || '');
  const isGemini = provider === 'gemini';
  if (/failed to fetch|networkerror|err_connection/i.test(msg)) {
    return isGemini
      ? '无法连接 Google API：请确认浏览器已开启代理 / 科学上网，或切换为国内免梯子平台（智谱 / 百炼 / 硅基流动）。'
      : '无法连接到接口地址：请检查网络连接和 API 地址是否填写正确。';
  }
  if (/api key|unauthorized|401|permission_denied|403|invalid_api_key/i.test(msg)) {
    return `API Key 无效或无权限（${msg}）。请检查当前所选平台与 Key 是否匹配、有没有多余空格。`;
  }
  if (/取值范围.*text|content\.type.*非法|does not support image/i.test(msg)) {
    return `当前填写的是纯文本模型，不支持看图！请改为视觉模型（如智谱填 glm-4.6v-flash 或 glm-4v-flash，注意必须带字母 v；百炼填 qwen-vl-plus）。`;
  }
  if (/model.*not.*exist|not found|404|not supported|invalid.*model/i.test(msg)) {
    return isGemini
      ? `当前账号暂不可用该模型（${msg}）。请在上方“模型”下拉框切换另一个模型再试。`
      : `模型名不存在或未开通（${msg}）。请点上方「查模型」自动拉取当前平台可用视觉模型名。`;
  }
  if (/429|quota|rate limit/i.test(msg)) {
    return isGemini
      ? `触发频率或额度限制（${msg}），请稍等几十秒或切换到 gemini-3.5-flash-lite。`
      : `触发平台频率或额度限制（${msg}），请稍等片刻或检查平台账户余额/免费额度。`;
  }
  return `连接失败：${msg}`;
}

async function fetchAvailableVisionModels(baseUrl, apiKey) {
  if (!baseUrl || !apiKey) return [];
  const modelsUrl = baseUrl.replace(/\/chat\/completions\/?$/i, '/models');
  const resp = await fetch(modelsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !Array.isArray(data?.data)) return [];
  const allIds = data.data.map((m) => m.id).filter(Boolean);
  const visionIds = allIds.filter(
    (id) =>
      /vl|vision|4v|4o/i.test(id) &&
      !/ocr|omni|audio|tts|embed|rerank|wanx|video|edit/i.test(id)
  );
  // 优先把主流通用视觉模型排前面
  visionIds.sort((a, b) => {
    const score = (s) =>
      /qwen3-vl-plus|qwen-vl-max|qwen-vl-plus|glm-4\.6v-flash|glm-4v-flash|qwen3-vl-8b/i.test(s)
        ? 0
        : /latest|plus|max|flash/i.test(s)
          ? 1
          : 2;
    return score(a) - score(b);
  });
  // 绝不回退到纯文本模型，避免误填导致看图报错
  return visionIds.slice(0, 8);
}

async function handleFetchModelsClick() {
  const { provider, apiKey, baseUrl } = getCurrentAiConfigFromInputs();
  if (!apiKey || !baseUrl) {
    showToast('请先填好 API Key 和接口地址');
    return;
  }
  els.fetchModelsBtn.disabled = true;
  els.aiTestResult.className = 'ai-test-result loading';
  els.aiTestResult.textContent = '正在实时拉取该平台可用的视觉模型列表...';
  els.aiTestResult.classList.remove('hidden');

  try {
    const models = await fetchAvailableVisionModels(baseUrl, apiKey);
    if (models.length === 0) {
      els.aiTestResult.className = 'ai-test-result err';
      els.aiTestResult.textContent = '该接口未返回模型列表，请直接去平台控制台复制视觉模型名填入。';
      return;
    }
    // 自动把第一个可用的视觉模型填进输入框并保存到当前平台配置
    els.openaiModelInput.value = models[0];
    await saveProviderProfile(provider, { apiKey, model: models[0], baseUrl, verified: false });
    updateAiButtonBadge(provider, true, false);
    els.aiTestResult.className = 'ai-test-result ok';
    els.aiTestResult.textContent = `已自动填入并保存：${models[0]}。其他可用模型：${models.slice(1).join(' / ') || '无'}（点「测试连接」即可验证）`;
  } catch (err) {
    els.aiTestResult.className = 'ai-test-result err';
    els.aiTestResult.textContent = `拉取模型列表失败：${err.message || err}`;
  } finally {
    els.fetchModelsBtn.disabled = false;
  }
}

async function testGeminiConnection() {
  const { provider, apiKey, model, baseUrl } = getCurrentAiConfigFromInputs();
  if (!apiKey) {
    els.aiTestResult.className = 'ai-test-result err';
    els.aiTestResult.textContent = '请先粘贴当前平台的 API Key 再测试。';
    els.aiTestResult.classList.remove('hidden');
    return;
  }

  // 先自动保存当前平台的独立配置
  await saveProviderProfile(provider, { apiKey, model, baseUrl, verified: false });

  els.testAiConnBtn.disabled = true;
  els.aiTestResult.className = 'ai-test-result loading';
  els.aiTestResult.textContent = `正在连接 ${model} ...`;
  els.aiTestResult.classList.remove('hidden');

  // 用 Canvas 生成合法的 32x32 白色 JPEG（满足 Qwen-VL / GLM-4V 最小分辨率 >= 28px 要求）
  const tinyCanvas = document.createElement('canvas');
  tinyCanvas.width = 32;
  tinyCanvas.height = 32;
  const tinyCtx = tinyCanvas.getContext('2d');
  tinyCtx.fillStyle = '#ffffff';
  tinyCtx.fillRect(0, 0, 32, 32);
  const TINY_TEST_JPEG = tinyCanvas.toDataURL('image/jpeg', 0.8);

  const t0 = Date.now();
  try {
    let resp;
    if (provider === 'gemini') {
      resp = await fetch('https://generativelanguage.googleapis.com/v1/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
          'Api-Revision': '2026-05-20'
        },
        body: JSON.stringify({
          model,
          store: false,
          input: 'Reply OK'
        })
      });
    } else {
      if (!baseUrl || !model) {
        throw new Error('请填写完整的 API 地址和模型名');
      }
      resp = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Reply OK' },
                { type: 'image_url', image_url: { url: TINY_TEST_JPEG } }
              ]
            }
          ],
          max_tokens: 16
        })
      });
    }

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error?.message || data?.message || `HTTP ${resp.status}`);
    }
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    await saveProviderProfile(provider, { apiKey, model, baseUrl, verified: true });
    updateAiButtonBadge(provider, true, true);
    els.aiTestResult.className = 'ai-test-result ok';
    els.aiTestResult.textContent = `✅ 连接成功！模型 ${model} 可正常看图（耗时 ${sec}s）。`;
  } catch (err) {
    await saveProviderProfile(provider, { apiKey, model, baseUrl, verified: false });
    updateAiButtonBadge(provider, true, false);
    els.aiTestResult.className = 'ai-test-result err';
    const rawErr = err?.message || String(err);
    els.aiTestResult.textContent = `❌ ${diagnoseAiError(rawErr, provider)}`;
  } finally {
    els.testAiConnBtn.disabled = false;
  }
}

async function initAiConfig() {
  const stored = await chrome.storage.local.get([
    'cx_ai_provider',
    'cx_ai_profiles',
    'cx_gemini_key',
    'cx_gemini_model',
    'cx_openai_model',
    'cx_ai_base_url',
    'cx_gemini_verified',
    'cx_saved_download_ids'
  ]);
  if (Array.isArray(stored.cx_saved_download_ids) && stored.cx_saved_download_ids.length > 0) {
    state.savedDownloadIds = stored.cx_saved_download_ids;
    updateBatchFileBar();
  }

  const provider = stored.cx_ai_provider || 'zhipu';
  aiProfiles =
    stored.cx_ai_profiles && typeof stored.cx_ai_profiles === 'object'
      ? { ...stored.cx_ai_profiles }
      : {};

  // 向下兼容迁移：把旧版单 Key 配置自动迁移到对应平台，不丢已有 Key
  if (stored.cx_gemini_key && !aiProfiles[provider]?.apiKey) {
    const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini;
    aiProfiles[provider] = {
      apiKey: stored.cx_gemini_key,
      model:
        provider === 'gemini'
          ? stored.cx_gemini_model && stored.cx_gemini_model !== 'gemini-4-argon'
            ? stored.cx_gemini_model
            : preset.defaultModel
          : stored.cx_openai_model || preset.defaultModel,
      baseUrl: provider === 'gemini' ? preset.baseUrl : stored.cx_ai_base_url || preset.baseUrl,
      verified: !!stored.cx_gemini_verified
    };
    await chrome.storage.local.set({ cx_ai_profiles: aiProfiles });
  }

  loadProviderIntoUi(provider);
}

// 事件绑定
els.aiProviderSelect.addEventListener('change', async () => {
  const newProvider = els.aiProviderSelect.value;
  await chrome.storage.local.set({ cx_ai_provider: newProvider });
  loadProviderIntoUi(newProvider);
  els.aiTestResult.classList.add('hidden');
});
els.toggleAiConfigBtn.addEventListener('click', () => {
  els.aiConfigBox.classList.toggle('hidden');
});
els.saveAiConfigBtn.addEventListener('click', async () => {
  const { provider, apiKey, model, baseUrl } = getCurrentAiConfigFromInputs();
  await saveProviderProfile(provider, { apiKey, model, baseUrl, verified: false });
  updateAiButtonBadge(provider, !!apiKey, false);
  if (apiKey) {
    // 保存后顺便自动测一次连通性，立刻看到是否接上
    testGeminiConnection();
  } else {
    els.aiTestResult.classList.add('hidden');
    const pName = (AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.gemini).name;
    showToast(`已清空 ${pName} 的 API Key`);
  }
});
els.testAiConnBtn.addEventListener('click', testGeminiConnection);
els.fetchModelsBtn.addEventListener('click', handleFetchModelsClick);
els.aiSplitMatchBtn.addEventListener('click', handleAiSplitAndMatch);
els.rescanBtn.addEventListener('click', scanActiveTab);
els.exportWorksheetBtn.addEventListener('click', handleExportWorksheet);
els.uploadAllBtn.addEventListener('click', handleUploadAll);
els.undoAllBtn.addEventListener('click', handleUndoAll);
els.saveAllBtn.addEventListener('click', handleSaveAllImages);
els.cleanSavedBtn.addEventListener('click', handleCleanSavedImages);
els.autoCropCheck.addEventListener('change', rebuildDisplayImages);
els.onlySubjectiveCheck.addEventListener('change', () => {
  autoAssignQuestions();
  renderPageList();
  updateUploadAllButton();
});
els.applyRangeBtn.addEventListener('click', () => {
  const s = parseInt(els.startPageInput.value, 10) || 1;
  const e = parseInt(els.endPageInput.value, 10) || state.totalPages;
  renderPdfRange(s, e);
});

els.dropZone.addEventListener('click', () => els.pdfInput.click());
els.pdfInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handlePdfFile(file);
  e.target.value = '';
});

els.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropZone.classList.add('drag-over');
});
els.dropZone.addEventListener('dragleave', () => {
  els.dropZone.classList.remove('drag-over');
});
els.dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropZone.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (file) handlePdfFile(file);
});

els.closeModalBtn.addEventListener('click', () => els.previewModal.classList.add('hidden'));
els.previewModal.querySelector('.modal-backdrop').addEventListener('click', () => {
  els.previewModal.classList.add('hidden');
});

// 手动切分弹窗事件
els.splitStage.addEventListener('click', (e) => {
  const rect = els.splitStage.getBoundingClientRect();
  if (rect.height <= 0) return;
  const ratio = (e.clientY - rect.top) / rect.height;
  if (ratio > 0.02 && ratio < 0.98) {
    splitState.ratios.push(ratio);
    renderSplitLines();
  }
});
els.splitUndoBtn.addEventListener('click', () => {
  splitState.ratios.pop();
  renderSplitLines();
});
els.splitClearBtn.addEventListener('click', () => {
  splitState.ratios = [];
  renderSplitLines();
});
const closeSplitModal = () => {
  els.splitModal.classList.add('hidden');
  splitState.pageIndex = -1;
  splitState.ratios = [];
};
els.splitCancelBtn.addEventListener('click', closeSplitModal);
els.splitModal.querySelector('.modal-backdrop').addEventListener('click', closeSplitModal);
els.splitConfirmBtn.addEventListener('click', () => {
  const idx = splitState.pageIndex;
  const p = state.pages[idx];
  if (p && splitState.ratios.length > 0) {
    const parts = sliceCanvasByRatios(p.displayCanvas, splitState.ratios);
    if (parts.length > 1) {
      applySplitParts(idx, parts);
      showToast(`已切分为 ${parts.length} 张图，题号已顺延`);
    }
  }
  closeSplitModal();
});

// 切换标签页或页面加载完成时自动重新扫描
chrome.tabs.onActivated.addListener(() => scanActiveTab());
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === state.tabId && changeInfo.status === 'complete') {
    scanActiveTab();
  }
});

// 初始化
initAiConfig();
scanActiveTab();
