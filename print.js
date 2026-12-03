let exportData = null;

async function init() {
  const stored = await chrome.storage.local.get('cx_export_payload');
  exportData = stored.cx_export_payload || null;

  if (!exportData || !Array.isArray(exportData.questions) || exportData.questions.length === 0) {
    document.getElementById('pagesContainer').innerHTML =
      '<div class="empty-msg">未找到可导出的题目数据，请回到学习通作业页面重新点击“导出 GoodNotes 答题纸”。</div>';
    return;
  }

  document.title = `${exportData.assignmentTitle || '学习通作业'} - GoodNotes 答题纸`;
  document.getElementById('docTitle').textContent = exportData.assignmentTitle || 'GoodNotes 答题纸预览';

  // 如果全部题目里没有检测到主观题，则自动取消“仅导出主观题”勾选
  const hasAnySubjective = exportData.questions.some((q) => q.hasEditor);
  if (!hasAnySubjective) {
    document.getElementById('onlySubjective').checked = false;
  }

  render();
}

function render() {
  if (!exportData) return;
  const bgClass = document.getElementById('bgSelect').value;
  const layout = document.getElementById('layoutSelect').value;
  const onlySubj = document.getElementById('onlySubjective').checked;

  const list = onlySubj
    ? exportData.questions.filter((q) => q.hasEditor)
    : exportData.questions;

  const container = document.getElementById('pagesContainer');
  container.innerHTML = '';

  if (list.length === 0) {
    container.innerHTML =
      '<div class="empty-msg">当前筛选下没有题目，请取消勾选“仅导出主观题/大题”查看全部题目。</div>';
    return;
  }

  list.forEach((q, idx) => {
    const sheet = document.createElement('section');
    sheet.className = `sheet ${layout === 'compact' ? 'compact' : ''}`;

    const header = document.createElement('div');
    header.className = 'sheet-header';
    const badge = document.createElement('span');
    badge.className = 'q-badge';
    badge.textContent = `第 ${q.index} 题${q.typeText ? ' · ' + q.typeText : ''}`;

    const meta = document.createElement('span');
    meta.textContent = `${exportData.assignmentTitle || '作业'}  (${idx + 1}/${list.length})`;

    header.appendChild(badge);
    header.appendChild(meta);

    const stem = document.createElement('div');
    stem.className = 'stem';
    stem.innerHTML = q.stemHtml;

    const area = document.createElement('div');
    area.className = `answer-area ${bgClass}`;

    sheet.appendChild(header);
    sheet.appendChild(stem);
    sheet.appendChild(area);
    container.appendChild(sheet);
  });
}

document.getElementById('bgSelect').addEventListener('change', render);
document.getElementById('layoutSelect').addEventListener('change', render);
document.getElementById('onlySubjective').addEventListener('change', render);
document.getElementById('printBtn').addEventListener('click', () => window.print());

init();
