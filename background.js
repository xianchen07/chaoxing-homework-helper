// 点击工具栏图标时直接打开侧边栏
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error('setPanelBehavior error:', err));

// 统一转发消息：支持扫描当前标签页的所有 frame，或向指定 frameId 发送指令
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'SCAN_ALL_FRAMES') {
    handleScanAllFrames(message.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === 'SEND_TO_FRAME') {
    chrome.tabs.sendMessage(
      message.tabId,
      message.payload,
      { frameId: message.frameId ?? 0 },
      (resp) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse(resp || { ok: false, error: '目标页面未返回响应' });
        }
      }
    );
    return true;
  }
});

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label}超时（>${ms}ms）`)), ms)
    )
  ]);
}

async function handleScanAllFrames(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = tab?.url || '';

    // 浏览器系统页 / 扩展页直接跳过，不卡住
    if (!/^https?:\/\//i.test(url)) {
      return {
        ok: false,
        isSystemPage: true,
        error: '当前是浏览器系统页，请切换到学习通作业标签页后点“刷新页面”（不影响你测试 AI 或拖入 PDF）。'
      };
    }

    // 动态确保 content.js 已注入（解决刷新扩展后没刷新学习通页面导致断联的问题）
    try {
      await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content.js']
        }),
        3500,
        '注入脚本'
      );
    } catch (_) {
      // 某些受限子 frame 注入失败不影响主 frame，继续扫描
    }

    const results = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          if (typeof window.__CX_HELPER_SCAN__ === 'function') {
            return window.__CX_HELPER_SCAN__();
          }
          return null;
        }
      }),
      4000,
      '扫描题目'
    );

    const frames = [];
    for (const r of results || []) {
      if (r && r.result && r.result.questions && r.result.questions.length > 0) {
        frames.push({
          frameId: r.frameId,
          ...r.result
        });
      }
    }

    // 优先选择包含主观题/题目数量最多的 frame
    frames.sort((a, b) => {
      const aSubj = a.questions.filter((q) => q.hasEditor).length;
      const bSubj = b.questions.filter((q) => q.hasEditor).length;
      if (bSubj !== aSubj) return bSubj - aSubj;
      return b.questions.length - a.questions.length;
    });

    return { ok: true, frames };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || '无法读取当前页面，请确认已打开学习通作业页面并刷新重试。'
    };
  }
}
