(() => {
  if (window.__CX_HELPER_LOADED__) return;
  window.__CX_HELPER_LOADED__ = true;

  // 记录每道题上传前的编辑器快照，用于精准撤回（cxId -> Array<{ html, textareaVal }>）
  const undoStacks = new Map();

  function getEditorParts(qEl) {
    const ueditorIframe = qEl.querySelector('.edui-editor-iframeholder iframe, iframe[id^="ueditor_"]');
    const editableBody =
      (ueditorIframe && ueditorIframe.contentDocument?.body) ||
      qEl.querySelector('[contenteditable="true"]');
    const textarea = qEl.querySelector('textarea');
    return { ueditorIframe, editableBody, textarea };
  }

  function saveSnapshot(cxId, qEl) {
    const { editableBody, textarea } = getEditorParts(qEl);
    if (!editableBody && !textarea) return;
    if (!undoStacks.has(cxId)) undoStacks.set(cxId, []);
    undoStacks.get(cxId).push({
      html: editableBody ? editableBody.innerHTML : null,
      textareaVal: textarea ? textarea.value : null
    });
  }

  function undoQuestionUpload(cxId) {
    const qEl = document.querySelector(`[data-cx-helper-id="${cxId}"]`);
    if (!qEl) return { ok: false, error: '未找到该题目元素' };

    const stack = undoStacks.get(cxId);
    if (!stack || stack.length === 0) {
      return { ok: false, error: '该题没有可撤回的上传记录' };
    }

    const snap = stack.pop();
    const { ueditorIframe, editableBody, textarea } = getEditorParts(qEl);
    highlightElement(qEl);

    if (editableBody && snap.html !== null) {
      editableBody.innerHTML = snap.html;
      editableBody.dispatchEvent(new Event('input', { bubbles: true }));
      editableBody.dispatchEvent(new Event('keyup', { bubbles: true }));
      editableBody.dispatchEvent(new Event('blur', { bubbles: true }));
      try {
        ueditorIframe?.contentWindow?.dispatchEvent(new Event('blur'));
      } catch (_) {}
    }

    if (textarea && snap.textareaVal !== null) {
      textarea.value = snap.textareaVal;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new Event('change', { bubbles: true }));
    }

    return { ok: true, remaining: stack.length };
  }

  // 注入轻量高亮样式
  const style = document.createElement('style');
  style.textContent = `
    .cx-helper-highlight {
      outline: 3px solid #2563eb !important;
      outline-offset: 4px !important;
      border-radius: 8px !important;
      transition: outline-color 0.3s ease !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);

  /**
   * 尝试识别当前 frame 中的学习通题目列表（兼容新旧两版学习通）
   */
  function findQuestionElements() {
    const selectors = [
      '.questionLi',
      'div[id^="sigleQuestionDiv_"]',
      '.singleQuesId',
      '.TiMu'
    ];

    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel));
      // 过滤掉嵌套在另一个已匹配容器内部的子节点
      const topLevel = nodes.filter(
        (el) => !nodes.some((other) => other !== el && other.contains(el))
      );
      if (topLevel.length > 0) {
        return topLevel;
      }
    }

    // 兜底策略：通过页面中存在的 UEditor 向上回溯题目容器
    const editors = Array.from(document.querySelectorAll('.edui-editor'));
    if (editors.length > 0) {
      const containers = [];
      for (const ed of editors) {
        let cur = ed.parentElement;
        while (cur && cur !== document.body) {
          const textLen = (cur.innerText || '').trim().length;
          if (textLen > 10 && cur.querySelectorAll('.edui-editor').length === 1) {
            if (!containers.includes(cur)) containers.push(cur);
            break;
          }
          cur = cur.parentElement;
        }
      }
      if (containers.length > 0) return containers;
    }

    return [];
  }

  /**
   * 检测单个题目容器内是否有可上传图片/手写回答的主观题编辑器
   */
  function detectEditorInfo(qEl) {
    const ueditorHolder = qEl.querySelector('.edui-editor-iframeholder iframe, iframe[id^="ueditor_"]');
    const simpleUploadInput = findFileInputInElement(qEl);
    const textarea = qEl.querySelector('textarea:not([style*="display: none"])');
    const contentEditable = qEl.querySelector('[contenteditable="true"]');
    const hasEdUi = !!qEl.querySelector('.edui-editor');

    const hasEditor = !!(ueditorHolder || simpleUploadInput || textarea || contentEditable || hasEdUi);
    return {
      hasEditor,
      hasFileInput: !!simpleUploadInput,
      hasUeditor: !!(ueditorHolder || hasEdUi)
    };
  }

  /**
   * 查找题目容器内的文件上传 input（包含工具栏内任意同源 iframe 及相邻上传区）
   */
  function findFileInputInElement(qEl) {
    // 1. 优先查题目容器内所有非编辑区同源 iframe（涵盖 UEditor simpleupload / 自定义上传按钮）
    const iframes = qEl.querySelectorAll('iframe');
    for (const ifr of iframes) {
      if (ifr.closest('.edui-editor-iframeholder')) continue;
      try {
        const doc = ifr.contentDocument || ifr.contentWindow?.document;
        if (!doc) continue;
        const inp =
          doc.querySelector('input[type="file"][accept*="image"]') ||
          doc.querySelector('input[type="file"]');
        if (inp) return inp;
      } catch (_) {
        // 跨域 iframe 忽略
      }
    }

    // 2. 直接查找容器内的图片上传 input
    const imgInput = qEl.querySelector('input[type="file"][accept*="image"]');
    if (imgInput) return imgInput;

    // 3. 任意 file input
    const anyInput = qEl.querySelector('input[type="file"]');
    if (anyInput) return anyInput;

    // 4. 检查紧邻兄弟元素中的独立附件/图片上传区
    const nextEl = qEl.nextElementSibling;
    if (nextEl && !nextEl.matches('.questionLi, .TiMu, .singleQuesId')) {
      const siblingInput =
        nextEl.querySelector('input[type="file"][accept*="image"]') ||
        nextEl.querySelector('input[type="file"]');
      if (siblingInput) return siblingInput;
    }

    return null;
  }

  /**
   * 提取干净的题干 HTML 与纯文本摘要
   */
  function extractStem(qEl, index) {
    const stemSelectors = [
      '.mark_name',
      '.qtContent',
      '.Zy_TItle .clearfix',
      '.Zy_TItle',
      'h3'
    ];

    let stemEl = null;
    for (const sel of stemSelectors) {
      const found = qEl.querySelector(sel);
      if (found && (found.innerText || '').trim().length > 0) {
        stemEl = found;
        break;
      }
    }

    let cleanHtml = '';
    let plainText = '';

    if (stemEl) {
      const clone = stemEl.cloneNode(true);
      // 移除干扰元素（音频按钮、编辑器、输入框等）
      clone
        .querySelectorAll('script, style, button, input, textarea, .edui-editor, .audio, .readBtn')
        .forEach((n) => n.remove());

      // 把所有图片相对路径转为绝对路径，确保打印页能正常显示
      const origImgs = stemEl.querySelectorAll('img');
      const cloneImgs = clone.querySelectorAll('img');
      cloneImgs.forEach((img, idx) => {
        const absSrc = origImgs[idx]?.src || img.getAttribute('src') || '';
        if (absSrc) img.setAttribute('src', absSrc);
        img.style.maxWidth = '100%';
        img.style.height = 'auto';
      });

      cleanHtml = clone.innerHTML.trim();
      plainText = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
    } else {
      // 兜底：从整个题目容器里剔除编辑器部分
      const clone = qEl.cloneNode(true);
      clone
        .querySelectorAll('.edui-editor, textarea, input, script, style, .stem_answer, .answerBg')
        .forEach((n) => n.remove());
      cleanHtml = clone.innerHTML.trim();
      plainText = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
    }

    // 提取题型标签（如“简答题”“计算题”）
    const typeEl = qEl.querySelector('.colorShallow, .newZy_TItle, .type_tit');
    const typeText = typeEl ? (typeEl.innerText || '').trim() : '';

    return {
      title: plainText ? plainText.slice(0, 60) : `第 ${index + 1} 题`,
      typeText,
      stemHtml: cleanHtml || `<p>第 ${index + 1} 题</p>`
    };
  }

  /**
   * 提取作业标题
   */
  function extractAssignmentTitle() {
    const titleSelectors = [
      '.mark_title',
      '.ZyTop h1',
      '.ZyTop h2',
      '.ceyan_name h3',
      'h2.mark_title',
      'h1',
      'h2'
    ];
    for (const sel of titleSelectors) {
      const el = document.querySelector(sel);
      const txt = (el?.innerText || '').trim();
      if (txt && txt.length >= 2 && txt.length <= 80) {
        return txt;
      }
    }
    return document.title || '学习通作业';
  }

  /**
   * 暴露给 background.js scripting.executeScript 调用的扫描入口
   */
  window.__CX_HELPER_SCAN__ = function () {
    const qEls = findQuestionElements();
    const questions = qEls.map((el, idx) => {
      const cxId = `cx_q_${idx}`;
      el.setAttribute('data-cx-helper-id', cxId);
      const editorInfo = detectEditorInfo(el);
      const stem = extractStem(el, idx);
      return {
        cxId,
        index: idx + 1,
        title: stem.title,
        typeText: stem.typeText,
        stemHtml: stem.stemHtml,
        hasEditor: editorInfo.hasEditor,
        hasFileInput: editorInfo.hasFileInput,
        hasUeditor: editorInfo.hasUeditor
      };
    });

    return {
      url: location.href,
      assignmentTitle: extractAssignmentTitle(),
      questions
    };
  };

  function highlightElement(el) {
    if (!el) return;
    document.querySelectorAll('.cx-helper-highlight').forEach((n) => {
      n.classList.remove('cx-helper-highlight');
    });
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('cx-helper-highlight');
    setTimeout(() => {
      el.classList.remove('cx-helper-highlight');
    }, 2600);
  }

  async function dataUrlToFile(dataUrl, fileName) {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return new File([blob], fileName, { type: blob.type || 'image/png' });
  }

  /**
   * 核心：将图片自动上传/粘贴到指定题目的输入框
   */
  async function uploadImageToQuestion(cxId, dataUrl, fileName) {
    const qEl = document.querySelector(`[data-cx-helper-id="${cxId}"]`);
    if (!qEl) {
      return { ok: false, error: '未找到该题目元素，请点击“重新扫描页面”后重试。' };
    }

    highlightElement(qEl);

    // 上传前保存编辑器快照，支持一键精准撤回
    saveSnapshot(cxId, qEl);

    const file = await dataUrlToFile(dataUrl, fileName || 'answer.png');

    // 先定位 UEditor 内容 iframe，方便聚焦和验证是否插入了图片
    const ueditorIframe = qEl.querySelector('.edui-editor-iframeholder iframe, iframe[id^="ueditor_"]');
    const getImgCount = () => {
      try {
        const body = ueditorIframe?.contentDocument?.body;
        return body ? body.querySelectorAll('img').length : -1;
      } catch (_) {
        return -1;
      }
    };
    const beforeImgCount = getImgCount();

    // 聚焦编辑器（UEditor simpleupload 往往需要当前编辑器处于激活状态才能准确插入光标处）
    if (ueditorIframe) {
      try {
        ueditorIframe.contentWindow?.focus();
        const body = ueditorIframe.contentDocument?.body;
        if (body) {
          body.focus();
          const range = ueditorIframe.contentDocument.createRange();
          range.selectNodeContents(body);
          range.collapse(false);
          const sel = ueditorIframe.contentWindow.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      } catch (_) {}
    }

    // 策略 1：触发 UEditor 原生单图上传 input[type="file"]（最稳定，直接走超星官方图床）
    const fileInput = findFileInputInElement(qEl);
    if (fileInput) {
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));

        // 等待短暂时间观察编辑器图片数是否增加
        await new Promise((r) => setTimeout(r, 600));
        const afterImgCount = getImgCount();
        return {
          ok: true,
          method: 'file_input',
          verified: beforeImgCount >= 0 && afterImgCount > beforeImgCount,
          message: '已触发学习通图片上传'
        };
      } catch (err) {
        console.warn('[CX-Helper] fileInput 上传失败，尝试粘贴策略:', err);
      }
    }

    // 策略 2：模拟 ClipboardEvent('paste') 粘贴图片到 UEditor iframe 或 contenteditable
    const editableTarget =
      (ueditorIframe && ueditorIframe.contentDocument?.body) ||
      qEl.querySelector('[contenteditable="true"]');

    if (editableTarget) {
      try {
        editableTarget.focus();
        const dt = new DataTransfer();
        dt.items.add(file);
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt
        });
        editableTarget.dispatchEvent(pasteEvt);

        await new Promise((r) => setTimeout(r, 700));
        const afterImgCount = getImgCount();
        if (beforeImgCount >= 0 && afterImgCount > beforeImgCount) {
          return {
            ok: true,
            method: 'paste_event',
            verified: true,
            message: '已通过粘贴事件自动上传'
          };
        }
        return {
          ok: false,
          needFileUpload: true,
          error: '该题可能禁用了粘贴且未暴露直传控件，请点卡片上的「存图」后用工具栏上传图片。'
        };
      } catch (err) {
        console.warn('[CX-Helper] paste 事件失败:', err);
      }
    }

    // 策略 3：无法自动上传，聚焦输入框并交由侧边栏复制到剪贴板
    const fallbackInput = qEl.querySelector('textarea, [contenteditable="true"]');
    if (fallbackInput) fallbackInput.focus();

    return {
      ok: false,
      needManualPaste: true,
      error: '该题未检测到原生图片上传控件，已为你自动复制图片，请在输入框直接按 Ctrl+V。'
    };
  }

  // 监听来自侧边栏/后台的消息
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'HIGHLIGHT_QUESTION') {
      const qEl = document.querySelector(`[data-cx-helper-id="${msg.cxId}"]`);
      if (qEl) {
        highlightElement(qEl);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: '未找到题目' });
      }
      return true;
    }

    if (msg.type === 'UPLOAD_IMAGE') {
      uploadImageToQuestion(msg.cxId, msg.dataUrl, msg.fileName).then(sendResponse);
      return true;
    }

    if (msg.type === 'UNDO_UPLOAD') {
      sendResponse(undoQuestionUpload(msg.cxId));
      return true;
    }
  });
})();
