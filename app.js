'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STORAGE_KEY = 'maxem_state_v1';
const DEFAULT_ADMIN_PASS = 'maxem-admin';

let abortExtractFlag = false;
let mapScale = 1;

const defaultState = () => ({
  theme: 'auto',
  extractedText: '',
  lessons: [],
  currentLessonIdx: 0,
  archive: [],
  sessions: [],
  stats: {
    analyzedCount: 0,
    minutesCount: 0,
    adminOpens: 0
  },
  admin: {
    passHash: '',
    unlocked: false,
    provider: 'smart-local',
    workerUrl: '',
    geminiKey: ''
  },
  quiz: {
    active: false,
    items: [],
    index: 0,
    score: 0,
    hearts: 3
  }
});

let appState = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    return {
      ...defaultState(),
      ...parsed,
      stats: { ...defaultState().stats, ...(parsed.stats || {}) },
      admin: { ...defaultState().admin, ...(parsed.admin || {}) },
      quiz: { ...defaultState().quiz, ...(parsed.quiz || {}) }
    };
  } catch {
    return defaultState();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch {
    // تجاهل امتلاء التخزين المحلي
  }
}

async function sha256Hex(text) {
  const buf = new TextEncoder().encode(text);
  const hashBuf = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hashBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function computeRank(lessonsCount, minutesCount) {
  const points = lessonsCount * 25 + minutesCount;
  if (points >= 400) return 'S';
  if (points >= 220) return 'A';
  if (points >= 110) return 'B';
  if (points >= 45) return 'C';
  if (points >= 15) return 'D';
  return 'E';
}

function renderMetrics() {
  $('#metricLessons').textContent = appState.stats.analyzedCount;
  $('#metricArchive').textContent = appState.archive.length;
  $('#metricMinutes').textContent = appState.stats.minutesCount;
  $('#metricRank').textContent = computeRank(appState.stats.analyzedCount, appState.stats.minutesCount);

  $('#adminOpenCount').textContent = appState.stats.adminOpens;
  $('#adminAnalyzedCount').textContent = appState.stats.analyzedCount;
  $('#adminKeyState').textContent = appState.admin.geminiKey ? 'محفوظ محلياً' : 'غير مضبوط';
}

function applyTheme(mode) {
  appState.theme = ['auto', 'light', 'dark'].includes(mode) ? mode : 'auto';
  saveState();
  if (appState.theme === 'auto') {
    document.documentElement.removeAttribute('data-theme');
    $('#themeBtn').textContent = 'تلقائي';
  } else {
    document.documentElement.setAttribute('data-theme', appState.theme);
    $('#themeBtn').textContent = appState.theme === 'dark' ? 'داكن' : 'فاتح';
  }
}

function positionDockIndicator() {
  const activeBtn = $('.dock-item.active');
  const pill = $('#dockPill');
  const dock = $('.dock');
  if (!activeBtn || !pill || !dock) return;
  const dockRect = dock.getBoundingClientRect();
  const btnRect = activeBtn.getBoundingClientRect();
  pill.style.width = `${btnRect.width}px`;
  pill.style.transform = `translate3d(${btnRect.left - dockRect.left - 6}px, 0, 0)`;
}

function goToPage(pageName) {
  const target = $(`#page-${pageName}`);
  if (!target) return;
  $$('.page').forEach(p => p.classList.remove('active'));
  target.classList.add('active');

  $$('.dock-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.page === pageName);
  });

  requestAnimationFrame(positionDockIndicator);
}

function initSpotlight() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  $$('.glass').forEach(el => {
    el.addEventListener('pointermove', e => {
      const r = el.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * 100;
      const y = ((e.clientY - r.top) / r.height) * 100;
      el.style.setProperty('--spot-x', `${x.toFixed(1)}%`);
      el.style.setProperty('--spot-y', `${y.toFixed(1)}%`);
    });
  });
}

function normalizeDriveUrl(raw) {
  const m = raw.match(/drive\.google\.com\/file\/d\/([^/]+)/);
  return m ? `https://drive.google.com/uc?export=download&id=${m[1]}` : raw;
}

function setProgress(pct, text) {
  const box = $('#progressBox');
  box.classList.remove('hidden');
  const safePct = Math.max(0, Math.min(100, Math.round(pct)));
  $('#progressFill').style.width = `${safePct}%`;
  $('#progressPct').textContent = `${safePct}%`;
  if (text) $('#progressText').textContent = text;
}

function hideProgress() {
  $('#progressBox').classList.add('hidden');
  $('#progressFill').style.width = '0%';
  $('#progressPct').textContent = '0%';
}

function preprocessCanvasForOcr(canvas, enhance) {
  if (!enhance) return canvas;
  const out = document.createElement('canvas');
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext('2d');
  ctx.filter = 'grayscale(100%) contrast(135%) brightness(105%)';
  ctx.drawImage(canvas, 0, 0);
  return out;
}

async function recognizeImageWithOcr(sourceCanvasOrFile, lang = 'ara+eng') {
  if (typeof Tesseract === 'undefined') {
    throw new Error('مكتبة Tesseract غير متاحة حالياً.');
  }
  const res = await Tesseract.recognize(sourceCanvasOrFile, lang);
  return (res?.data?.text || '').trim();
}

async function processPdfBuffer(arrayBuffer) {
  if (typeof pdfjsLib === 'undefined') {
    throw new Error('مكتبة PDF.js غير متاحة حالياً.');
  }
  if (pdfjsLib.GlobalWorkerOptions) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  abortExtractFlag = false;
  $('#stopExtractBtn').disabled = false;

  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const totalPages = pdf.numPages;
  const fromPage = Math.max(1, Number($('#pageFromInput').value) || 1);
  const rawTo = Number($('#pageToInput').value) || 0;
  const toPage = rawTo > 0 ? Math.min(totalPages, rawTo) : totalPages;

  const forceOcr = $('#preferOcrToggle').checked;
  const enhance = $('#enhanceContrastToggle').checked;

  const editor = $('#extractedEditor');
  let combined = editor.value.trim();
  const spanCount = Math.max(1, toPage - fromPage + 1);

  for (let p = fromPage; p <= toPage; p++) {
    if (abortExtractFlag) {
      $('#readerNotice').textContent = `تم إيقاف المعالجة عند الصفحة ${p}.`;
      break;
    }

    const stepIndex = p - fromPage + 1;
    setProgress((stepIndex / spanCount) * 100, `فحص الصفحة ${p} من ${toPage}...`);

    const page = await pdf.getPage(p);
    let pageText = '';

    if (!forceOcr) {
      const content = await page.getTextContent();
      pageText = content.items.map(item => item.str).join(' ').replace(/\s+/g, ' ').trim();
    }

    // إذا كانت الصفحة مصورة (نص قليل أو فارغ) أو تم اختيار OCR
    if (pageText.length < 25 || forceOcr) {
      setProgress(((stepIndex - 0.5) / spanCount) * 100, `قراءة الصفحة المصورة ${p} عبر OCR...`);
      const viewport = page.getViewport({ scale: 1.7 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const prepared = preprocessCanvasForOcr(canvas, enhance);
      pageText = await recognizeImageWithOcr(prepared, 'ara+eng');
    }

    if (pageText) {
      combined += `${combined ? '

' : ''}--- صفحة ${p} ---
${pageText}`;
      editor.value = combined;
      editor.dispatchEvent(new Event('input'));
    }
  }

  $('#stopExtractBtn').disabled = true;
  if (!abortExtractFlag) {
    $('#readerNotice').textContent = `اكتملت معالجة الصفحات (${fromPage} إلى ${toPage} من أصل ${totalPages}).`;
  }
}

async function processImageFiles(files) {
  abortExtractFlag = false;
  $('#stopExtractBtn').disabled = false;
  const enhance = $('#enhanceContrastToggle').checked;
  const editor = $('#extractedEditor');
  let combined = editor.value.trim();

  for (let i = 0; i < files.length; i++) {
    if (abortExtractFlag) {
      $('#readerNotice').textContent = `تم إيقاف قراءة الصور عند الصورة ${i + 1}.`;
      break;
    }
    setProgress(((i + 0.5) / files.length) * 100, `قراءة الصورة ${i + 1} من ${files.length}...`);
    let inputForOcr = files[i];

    if (enhance) {
      const bitmap = await createImageBitmap(files[i]);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      inputForOcr = preprocessCanvasForOcr(canvas, true);
    }

    const txt = await recognizeImageWithOcr(inputForOcr, 'ara+eng');
    setProgress(((i + 1) / files.length) * 100, `اكتملت الصورة ${i + 1} من ${files.length}`);

    if (txt) {
      combined += `${combined ? '

' : ''}--- صورة ${i + 1} ---
${txt}`;
      editor.value = combined;
      editor.dispatchEvent(new Event('input'));
    }
  }

  $('#stopExtractBtn').disabled = true;
  if (!abortExtractFlag) {
    $('#readerNotice').textContent = `تمت قراءة ${files.length} صورة بنجاح.`;
  }
}

function splitTextIntoLessons(rawText) {
  const cleaned = rawText.replace(/
/g, '
').trim();
  if (!cleaned) return [];

  const headingRegex = /^(?:الدرس(?:\s+(?:الأول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\d+))?|الفصل(?:\s+(?:الأول|الثاني|الثالث|الرابع|الخامس|\d+))?|الباب(?:\s+\d+)?|الوحدة(?:\s+\d+)?|Lesson\s+\d+|Chapter\s+\d+)[^
]*/gim;

  const matches = [...cleaned.matchAll(headingRegex)];
  if (matches.length >= 2) {
    const lessons = [];
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : cleaned.length;
      const chunk = cleaned.slice(start, end).trim();
      const firstLine = chunk.split('
')[0].trim();
      const body = chunk.split('
').slice(1).join('
').trim() || chunk;
      if (body.length >= 20) {
        lessons.push({
          id: `lesson_${Date.now()}_${i}`,
          title: firstLine.slice(0, 80) || `الدرس ${i + 1}`,
          text: body
        });
      }
    }
    if (lessons.length > 0) return lessons;
  }

  // تقسيم حسب الفقرات الطويلة إذا لم توجد عناوين دروس صريحة
  const maxChunkLen = 2600;
  if (cleaned.length <= maxChunkLen) {
    return [{
      id: `lesson_${Date.now()}_0`,
      title: 'الدرس الأول',
      text: cleaned
    }];
  }

  const paragraphs = cleaned.split(/
{2,}/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const para of paragraphs) {
    if ((current + '

' + para).length > maxChunkLen && current.trim().length > 200) {
      chunks.push(current.trim());
      current = para;
    } else {
      current += (current ? '

' : '') + para;
    }
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks.map((txt, idx) => ({
    id: `lesson_${Date.now()}_${idx}`,
    title: `الجزء ${idx + 1}`,
    text: txt
  }));
}

function buildSmartLocalAnalysis(lesson) {
  const sentences = lesson.text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?؟،؛
])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 18);

  const keyPoints = sentences.slice(0, 6).map((s, i) => ({
    title: `محور ${i + 1}`,
    detail: s.slice(0, 180)
  }));

  if (keyPoints.length === 0) {
    keyPoints.push({
      title: 'المحتوى الأساسي',
      detail: lesson.text.slice(0, 180)
    });
  }

  const summary = sentences.slice(0, 4).join(' ') || lesson.text.slice(0, 450);

  const branches = keyPoints.map((kp, idx) => ({
    id: `b_${idx}`,
    label: kp.title,
    summary: kp.detail
  }));

  const questions = keyPoints.slice(0, 3).map((kp, idx) => {
    const distractors = [
      'معلومة غير واردة في نص الدرس الحالي',
      'عكس المفهوم المذكور في الفقرة الأساسية',
      'عنوان لدرس آخر خارج هذا النطاق'
    ];
    const options = [kp.detail, ...distractors].slice(0, 4);
    return {
      question: `أي عبارة تعبّر بدقة عن (${kp.title}) في درس «${lesson.title}»؟`,
      options,
      answerIndex: 0,
      explanation: `ورد هذا المعنى مباشرة في محتوى الدرس: ${kp.detail}`
    };
  });

  return {
    summary,
    keyPoints: keyPoints.map(k => k.detail),
    branches,
    questions
  };
}

async function analyzeLessonWithAiIfConfigured(lesson) {
  const { provider, workerUrl, geminiKey } = appState.admin;
  const prompt = `حلل الدرس التالي باللغة العربية وأرجع JSON فقط بالمفاتيح التالية:
{"summary":"ملخص واضح","keyPoints":["نقطة 1","نقطة 2"],"branches":[{"label":"فرع","summary":"شرح الفرع"}],"questions":[{"question":"سؤال","options":["خيار 1","خيار 2","خيار 3","خيار 4"],"answerIndex":0,"explanation":"توضيح"}]}

عنوان الدرس: ${lesson.title}
النص:
${lesson.text.slice(0, 6000)}`;

  if (provider === 'worker' && workerUrl) {
    const endpoint = workerUrl.replace(/\/+$/, '') + '/api/lesson';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: lesson.title, text: lesson.text.slice(0, 6000), prompt })
    });
    if (!res.ok) throw new Error('فشل الاتصال بـ Worker');
    const data = await res.json();
    const rawText = typeof data.result === 'string' ? data.result : JSON.stringify(data.result || data);
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  }

  if (provider === 'gemini' && geminiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    if (!res.ok) throw new Error('فشل طلب Gemini API');
    const data = await res.json();
    const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (txt) return JSON.parse(txt);
  }

  return buildSmartLocalAnalysis(lesson);
}

function renderDetectedLessons() {
  const card = $('#lessonsPreviewCard');
  const list = $('#detectedLessonsList');
  $('#detectedLessonsCount').textContent = `${appState.lessons.length} دروس`;

  if (!appState.lessons.length) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  list.innerHTML = '';

  appState.lessons.forEach((ls, idx) => {
    const row = document.createElement('div');
    row.className = 'lesson-item';
    const titleSpan = document.createElement('strong');
    titleSpan.textContent = `${idx + 1}. ${ls.title}`;

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'pill-btn small primary';
    openBtn.textContent = 'فتح في الاستوديو';
    openBtn.addEventListener('click', () => openLessonInStudio(idx));

    row.append(titleSpan, openBtn);
    list.append(row);
  });
}

function renderMindMap(lessonTitle, branches) {
  const canvas = $('#mapCanvas');
  canvas.innerHTML = '';

  const root = document.createElement('div');
  root.className = 'map-root';
  root.textContent = lessonTitle;

  const grid = document.createElement('div');
  grid.className = 'map-branches';

  branches.forEach(br => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'branch-node';

    const strong = document.createElement('strong');
    strong.textContent = br.label;

    const small = document.createElement('small');
    small.textContent = br.summary;

    btn.append(strong, small);
    btn.addEventListener('click', () => {
      $('#branchDetail').textContent = `${br.label}: ${br.summary}`;
    });
    grid.append(btn);
  });

  canvas.append(root, grid);
}

async function openLessonInStudio(idx) {
  if (!appState.lessons.length) return;
  appState.currentLessonIdx = Math.max(0, Math.min(appState.lessons.length - 1, idx));
  const lesson = appState.lessons[appState.currentLessonIdx];

  $('#studioLessonTitle').textContent = lesson.title;
  $('#studioLessonMeta').textContent = `طول نص الدرس: ${lesson.text.length.toLocaleString('ar-EG')} حرف`;
  $('#lessonIndexPill').textContent = `${appState.currentLessonIdx + 1} / ${appState.lessons.length}`;

  $('#prevLessonBtn').disabled = appState.currentLessonIdx <= 0;
  $('#nextLessonBtn').disabled = appState.currentLessonIdx >= appState.lessons.length - 1;
  $('#reanalyzeLessonBtn').disabled = false;
  $('#archiveLessonBtn').disabled = false;
  $('#exportPdfBtn').disabled = false;
  $('#startQuizBtn')?.removeAttribute('disabled');
  $('#toggleQuizBtn').disabled = false;

  $('#lessonSummaryBox').textContent = 'جاري تحليل الدرس...';
  goToPage('studio');

  let pack = lesson.analysis;
  if (!pack) {
    try {
      pack = await analyzeLessonWithAiIfConfigured(lesson);
    } catch {
      pack = buildSmartLocalAnalysis(lesson);
    }
    lesson.analysis = pack;
    appState.stats.analyzedCount += 1;
    saveState();
    renderMetrics();
  }

  $('#lessonSummaryBox').textContent = pack.summary || '';

  const pointsUl = $('#lessonPointsList');
  pointsUl.innerHTML = '';
  (pack.keyPoints || []).forEach(pt => {
    const li = document.createElement('li');
    li.textContent = pt;
    pointsUl.append(li);
  });

  renderMindMap(lesson.title, pack.branches || []);

  const qaBox = $('#lessonQuestionsBox');
  qaBox.innerHTML = '';
  (pack.questions || []).forEach((q, qIdx) => {
    const div = document.createElement('div');
    div.className = 'qa-item';
    const strong = document.createElement('strong');
    strong.textContent = `${qIdx + 1}. ${q.question}`;
    const ans = document.createElement('span');
    ans.className = 'muted';
    ans.textContent = `الإجابة النموذجية: ${q.options?.[q.answerIndex ?? 0] || ''}`;
    div.append(strong, ans);
    qaBox.append(div);
  });
}

function startLessonQuiz() {
  const lesson = appState.lessons[appState.currentLessonIdx];
  const items = lesson?.analysis?.questions || [];
  if (!items.length) return;

  appState.quiz = {
    active: true,
    items,
    index: 0,
    score: 0,
    hearts: 3
  };
  $('#quizCard').classList.remove('hidden');
  renderQuizQuestion();
}

function renderQuizQuestion() {
  const { items, index, score, hearts } = appState.quiz;
  const item = items[index];
  if (!item) {
    $('#quizQuestionText').textContent = `انتهى الاختبار! نتيجتك النهائية: ${score} نقطة.`;
    $('#quizChoicesBox').innerHTML = '';
    $('#nextQuizBtn').classList.add('hidden');
    return;
  }

  $('#quizProgressTag').textContent = `سؤال ${index + 1} / ${items.length}`;
  $('#quizHeartsTag').textContent = '♥ '.repeat(Math.max(0, hearts)).trim() || '0';
  $('#quizScoreTag').textContent = `النقاط: ${score}`;
  $('#quizQuestionText').textContent = item.question;
  $('#quizExplanationBox').classList.add('hidden');
  $('#nextQuizBtn').classList.add('hidden');

  const choicesBox = $('#quizChoicesBox');
  choicesBox.innerHTML = '';

  (item.options || []).forEach((opt, optIdx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice-btn';
    btn.textContent = opt;
    btn.addEventListener('click', () => {
      $$('.choice-btn', choicesBox).forEach(b => (b.disabled = true));
      const isRight = optIdx === (item.answerIndex ?? 0);
      if (isRight) {
        btn.classList.add('correct');
        appState.quiz.score += 10;
      } else {
        btn.classList.add('wrong');
        appState.quiz.hearts = Math.max(0, appState.quiz.hearts - 1);
      }
      $('#quizScoreTag').textContent = `النقاط: ${appState.quiz.score}`;
      $('#quizHeartsTag').textContent = '♥ '.repeat(appState.quiz.hearts).trim() || '0';
      $('#quizExplanationBox').textContent = item.explanation || '';
      $('#quizExplanationBox').classList.remove('hidden');
      $('#nextQuizBtn').classList.remove('hidden');
    });
    choicesBox.append(btn);
  });
}

function renderArchiveAndSessions() {
  const archBox = $('#archiveList');
  archBox.innerHTML = '';
  if (!appState.archive.length) {
    archBox.innerHTML = '<p class="muted">لا توجد دروس محفوظة في الأرشيف بعد.</p>';
  } else {
    appState.archive.forEach((entry, idx) => {
      const row = document.createElement('div');
      row.className = 'archive-item';
      const title = document.createElement('strong');
      title.textContent = entry.title;

      const actions = document.createElement('div');
      actions.className = 'inline-row';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'pill-btn small primary';
      loadBtn.textContent = 'فتح';
      loadBtn.addEventListener('click', () => {
        appState.lessons = [entry.lesson];
        openLessonInStudio(0);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'pill-btn small';
      delBtn.textContent = 'حذف';
      delBtn.addEventListener('click', () => {
        appState.archive.splice(idx, 1);
        saveState();
        renderArchiveAndSessions();
        renderMetrics();
      });

      actions.append(loadBtn, delBtn);
      row.append(title, actions);
      archBox.append(row);
    });
  }

  const sessBox = $('#sessionsList');
  sessBox.innerHTML = '';
  if (!appState.sessions.length) {
    sessBox.innerHTML = '<p class="muted">لم تُسجّل جلسات مذاكرة بعد.</p>';
  } else {
    appState.sessions.forEach(s => {
      const row = document.createElement('div');
      row.className = 'session-item';
      const topic = document.createElement('strong');
      topic.textContent = s.topic;
      const mins = document.createElement('span');
      mins.className = 'pill-tag';
      mins.textContent = `${s.minutes} دقيقة`;
      row.append(topic, mins);
      sessBox.append(row);
    });
  }
}

function initAdmin() {
  const syncAdminView = () => {
    const hasPass = Boolean(appState.admin.passHash);
    $('#adminSetupHint').classList.toggle('hidden', hasPass);
    $('#adminAuthSubmitBtn').textContent = hasPass ? 'فتح الغرفة' : 'تعيين كلمة المرور وفتح الغرفة';

    if (appState.admin.unlocked) {
      $('#adminLockStatus').textContent = 'مفتوح';
      $('#adminGatePanel').classList.add('hidden');
      $('#adminConsolePanel').classList.remove('hidden');
      $('#aiProviderSelect').value = appState.admin.provider || 'smart-local';
      $('#workerUrlInput').value = appState.admin.workerUrl || '';
      $('#geminiApiKeyInput').value = appState.admin.geminiKey || '';
    } else {
      $('#adminLockStatus').textContent = 'مغلق';
      $('#adminGatePanel').classList.remove('hidden');
      $('#adminConsolePanel').classList.add('hidden');
    }
    renderMetrics();
  };

  $('#openAdminBtn').addEventListener('click', () => {
    goToPage('admin');
    syncAdminView();
  });

  $('#adminAuthForm').addEventListener('submit', async e => {
    e.preventDefault();
    const inputPass = $('#adminPassInput').value;
    if (!inputPass) return;

    const hashed = await sha256Hex(inputPass);
    if (!appState.admin.passHash) {
      appState.admin.passHash = hashed;
      appState.admin.unlocked = true;
      appState.stats.adminOpens += 1;
      saveState();
      $('#adminPassInput').value = '';
      syncAdminView();
      return;
    }

    const defaultHash = await sha256Hex(DEFAULT_ADMIN_PASS);
    if (hashed === appState.admin.passHash || (!appState.admin.passHash && hashed === defaultHash)) {
      appState.admin.unlocked = true;
      appState.stats.adminOpens += 1;
      saveState();
      $('#adminPassInput').value = '';
      $('#adminAuthMsg').classList.add('hidden');
      syncAdminView();
    } else {
      $('#adminAuthMsg').textContent = 'كلمة المرور غير صحيحة.';
      $('#adminAuthMsg').classList.remove('hidden');
    }
  });

  $('#saveAdminConfigBtn').addEventListener('click', () => {
    appState.admin.provider = $('#aiProviderSelect').value;
    appState.admin.workerUrl = $('#workerUrlInput').value.trim();
    appState.admin.geminiKey = $('#geminiApiKeyInput').value.trim();
    saveState();
    $('#adminConfigNotice').textContent = 'تم حفظ إعدادات التحليل بنجاح.';
    renderMetrics();
  });

  $('#clearGeminiKeyBtn').addEventListener('click', () => {
    appState.admin.geminiKey = '';
    $('#geminiApiKeyInput').value = '';
    saveState();
    $('#adminConfigNotice').textContent = 'تم حذف مفتاح Gemini من التخزين المحلي.';
    renderMetrics();
  });

  $('#changeAdminPassBtn').addEventListener('click', async () => {
    const nextPass = prompt('أدخل كلمة المرور الجديدة للأدمن (6 أحرف على الأقل):');
    if (!nextPass || nextPass.trim().length < 6) {
      alert('يجب أن تكون كلمة المرور 6 أحرف على الأقل.');
      return;
    }
    appState.admin.passHash = await sha256Hex(nextPass.trim());
    saveState();
    $('#adminConfigNotice').textContent = 'تم تحديث كلمة مرور الأدمن.';
  });

  $('#lockAdminBtn').addEventListener('click', () => {
    appState.admin.unlocked = false;
    saveState();
    syncAdminView();
  });

  syncAdminView();
}

function initEvents() {
  $$('[data-go]').forEach(btn => btn.addEventListener('click', () => goToPage(btn.dataset.go)));
  $$('.dock-item').forEach(btn => btn.addEventListener('click', () => goToPage(btn.dataset.page)));

  $('#themeBtn').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(appState.theme) + 1) % order.length];
    applyTheme(next);
  });

  const editor = $('#extractedEditor');
  editor.value = appState.extractedText || '';
  const updateEditorMeta = () => {
    const len = editor.value.length;
    $('#charCounter').textContent = `${len.toLocaleString('ar-EG')} حرف`;
    const hasEnough = editor.value.trim().length >= 20;
    $('#splitAndAnalyzeBtn').disabled = !hasEnough;
    $('#addLessonBreakBtn').disabled = !hasEnough;
    appState.extractedText = editor.value;
    saveState();
  };
  editor.addEventListener('input', updateEditorMeta);
  updateEditorMeta();

  $('#addLessonBreakBtn').addEventListener('click', () => {
    const pos = editor.selectionEnd ?? editor.value.length;
    const insert = '

الدرس الجديد
';
    editor.value = editor.value.slice(0, pos) + insert + editor.value.slice(pos);
    editor.focus();
    updateEditorMeta();
  });

  $('#clearReaderBtn').addEventListener('click', () => {
    editor.value = '';
    appState.lessons = [];
    hideProgress();
    renderDetectedLessons();
    updateEditorMeta();
    $('#readerNotice').textContent = 'تم تفريغ المحرر.';
  });

  $('#stopExtractBtn').addEventListener('click', () => {
    abortExtractFlag = true;
  });

  $('#pdfFileInput').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    $('#readerNotice').textContent = `جاري فتح الملف: ${file.name}`;
    try {
      const buf = await file.arrayBuffer();
      await processPdfBuffer(buf);
    } catch (err) {
      $('#readerNotice').textContent = `تعذّر قراءة ملف PDF: ${err.message || err}`;
    } finally {
      e.target.value = '';
    }
  });

  $('#imagesInput').addEventListener('change', async e => {
    const files = [...(e.target.files || [])];
    if (!files.length) return;
    try {
      await processImageFiles(files);
    } catch (err) {
      $('#readerNotice').textContent = `تعذّر قراءة الصور: ${err.message || err}`;
    } finally {
      e.target.value = '';
    }
  });

  $('#fetchUrlBtn').addEventListener('click', async () => {
    const rawUrl = $('#pdfUrlInput').value.trim();
    if (!rawUrl) {
      $('#readerNotice').textContent = 'أدخل رابط ملف PDF أولاً.';
      return;
    }
    const targetUrl = normalizeDriveUrl(rawUrl);
    $('#readerNotice').textContent = 'جاري محاولة جلب الرابط...';
    try {
      const res = await fetch(targetUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      await processPdfBuffer(buf);
    } catch {
      $('#readerNotice').textContent =
        'تعذّر جلب الرابط مباشرة بسبب قيود CORS أو صلاحيات الرابط. يمكنك تنزيل الملف ورفعه من زر «اختيار ملف PDF» أو لصق النص مباشرة.';
    }
  });

  $('#splitAndAnalyzeBtn').addEventListener('click', () => {
    const lessons = splitTextIntoLessons(editor.value);
    if (!lessons.length) return;
    appState.lessons = lessons;
    saveState();
    renderDetectedLessons();
    openLessonInStudio(0);
  });

  $('#prevLessonBtn').addEventListener('click', () => openLessonInStudio(appState.currentLessonIdx - 1));
  $('#nextLessonBtn').addEventListener('click', () => openLessonInStudio(appState.currentLessonIdx + 1));

  $('#reanalyzeLessonBtn').addEventListener('click', () => {
    const current = appState.lessons[appState.currentLessonIdx];
    if (!current) return;
    delete current.analysis;
    openLessonInStudio(appState.currentLessonIdx);
  });

  $('#archiveLessonBtn').addEventListener('click', () => {
    const current = appState.lessons[appState.currentLessonIdx];
    if (!current) return;
    appState.archive.unshift({
      title: current.title,
      savedAt: new Date().toISOString(),
      lesson: current
    });
    saveState();
    renderArchiveAndSessions();
    renderMetrics();
    $('#studioLessonMeta').textContent = 'تم حفظ الدرس في الأرشيف المحلي.';
  });

  $('#exportPdfBtn').addEventListener('click', () => {
    window.print();
  });

  $('#toggleQuizBtn').addEventListener('click', startLessonQuiz);
  $('#nextQuizBtn').addEventListener('click', () => {
    appState.quiz.index += 1;
    renderQuizQuestion();
  });
  $('#closeQuizBtn').addEventListener('click', () => {
    $('#quizCard').classList.add('hidden');
  });

  $('#zoomInBtn').addEventListener('click', () => {
    mapScale = Math.min(1.5, Number((mapScale + 0.1).toFixed(2)));
    $('#mapCanvas').style.transform = `scale(${mapScale})`;
  });
  $('#zoomOutBtn').addEventListener('click', () => {
    mapScale = Math.max(0.75, Number((mapScale - 0.1).toFixed(2)));
    $('#mapCanvas').style.transform = `scale(${mapScale})`;
  });
  $('#resetMapBtn').addEventListener('click', () => {
    mapScale = 1;
    $('#mapCanvas').style.transform = 'scale(1)';
  });

  $('#addSessionBtn').addEventListener('click', () => {
    const topic = $('#sessionTopicInput').value.trim() || 'جلسة مذاكرة';
    const minutes = Math.max(5, Number($('#sessionMinutesInput').value) || 25);
    appState.sessions.unshift({ topic, minutes, date: new Date().toLocaleDateString('ar-EG') });
    appState.stats.minutesCount += minutes;
    $('#sessionTopicInput').value = '';
    saveState();
    renderArchiveAndSessions();
    renderMetrics();
  });

  $('#exportJsonBtn').addEventListener('click', () => {
    const safeExport = {
      ...appState,
      admin: {
        ...appState.admin,
        geminiKey: ''
      }
    };
    const blob = new Blob([JSON.stringify(safeExport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'maxem-backup.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  $('#importJsonInput').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const imported = JSON.parse(txt);
      appState = {
        ...defaultState(),
        ...imported,
        stats: { ...defaultState().stats, ...(imported.stats || {}) },
        admin: {
          ...defaultState().admin,
          ...(imported.admin || {}),
          geminiKey: appState.admin.geminiKey || ''
        }
      };
      saveState();
      applyTheme(appState.theme);
      renderMetrics();
      renderArchiveAndSessions();
      renderDetectedLessons();
      $('#readerNotice').textContent = 'تم استيراد النسخة الاحتياطية بنجاح.';
    } catch {
      $('#readerNotice').textContent = 'ملف JSON غير صالح.';
    } finally {
      e.target.value = '';
    }
  });

  window.addEventListener('resize', positionDockIndicator);
}

document.addEventListener('DOMContentLoaded', () => {
  applyTheme(appState.theme);
  initSpotlight();
  initAdmin();
  initEvents();
  renderMetrics();
  renderArchiveAndSessions();
  renderDetectedLessons();
  requestAnimationFrame(positionDockIndicator);
});
