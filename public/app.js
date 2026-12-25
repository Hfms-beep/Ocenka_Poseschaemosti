const $ = (id) => document.getElementById(id);
const labels = { present: 'Присутствует', late: 'Опоздал', absent: 'Отсутствует' };
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const dateTime = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' });

let lessons = [];
let currentId;
let tab = 'lessons';
let qr;
let qrLoading = false;
let refreshTimer;
let qrTimer;
let correctionTarget;
let lastLiveRoster = '';

async function api(path, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  };
  const response = await fetch('/api/' + path, options);
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'sign-in') showSignIn();
    throw new Error(result.error);
  }
  return result;
}

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function fillOptions(select, items, label, value = select.value) {
  select.replaceChildren(...items.map((item) => new Option(label(item), item.id)));
  if (items.some((item) => String(item.id) === String(value))) select.value = value;
}

function lessonLabel(lesson) {
  return lesson.subject + ' · ' + lesson.group_name + ' · ' + dateTime.format(lesson.started_at);
}

function showSignIn() {
  clearInterval(refreshTimer);
  clearInterval(qrTimer);
  clearQr();
  if ($('correction').open) $('correction').close();
  $('dashboard').hidden = true;
  $('sign-out').hidden = true;
  $('sign-in').hidden = false;
}

async function dashboard() {
  const result = await api('dashboard');
  lessons = result.lessons;
  fillOptions($('group'), result.groups, (group) => group.name);
  const reportGroupIds = new Set(lessons.map((lesson) => lesson.group_id));
  const reportGroups = result.groups.filter((group) => reportGroupIds.has(group.id));
  fillOptions($('report-group'), [{ id: '', name: 'Все группы' }, ...reportGroups], (group) => group.name);
  updateReportSubjects();
  $('attendance-report').hidden = lessons.length === 0;
  fillOptions($('room'), result.rooms.filter((room) => room.beaconConfigured), (room) => room.name);
  const active = lessons.filter((lesson) => lesson.closed_at === null);
  const nextId = active.find((lesson) => lesson.id === currentId)?.id ?? active[0]?.id;
  if (currentId !== nextId) clearQr();
  currentId = nextId;
  fillOptions($('active-lesson'), active, lessonLabel, currentId);
  fillOptions($('journal-lesson'), lessons, lessonLabel);
  $('switch-label').hidden = active.length < 2;
  $('lesson-setup').hidden = currentId !== undefined;
  $('live').hidden = currentId === undefined;
  $('empty-journal').hidden = lessons.length > 0;
  $('journal-data').hidden = lessons.length === 0;
  $('journal-lesson').disabled = lessons.length === 0;
  $('dashboard').hidden = false;
  $('sign-out').hidden = false;
  $('sign-in').hidden = true;
  await refresh();
}

function showNotice(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
}

function correction(lesson, student) {
  correctionTarget = { lessonId: lesson.id, studentId: student.id };
  $('correction-student').textContent = student.name;
  $('status').value = student.status ?? 'present';
  $('reason').value = '';
  $('correction-error').textContent = '';
  $('correction').showModal();
}

function tableWithHeaders(headers) {
  const table = node('table');
  const heading = table.createTHead().insertRow();
  for (const header of headers) {
    const cell = node('th', header);
    cell.scope = 'col';
    heading.append(cell);
  }
  return { table, body: table.createTBody() };
}

function renderRoster(container, lesson, roster) {
  const { table, body } = tableWithHeaders(['Студент', 'Статус', 'Действие']);
  for (const student of roster) {
    const row = body.insertRow();
    const person = row.insertCell();
    person.textContent = student.name;
    person.append(node('small', student.student_number, 'table-meta'));
    const state = row.insertCell();
    const status = student.status ?? (lesson.closed_at === null ? 'waiting' : 'absent');
    state.textContent = labels[status] ?? 'В ожидании';
    if (student.updated_at) {
      state.append(node('small', time.format(student.updated_at), 'table-meta'));
    }
    const button = node('button', 'Изменить');
    button.type = 'button';
    button.setAttribute('aria-label', 'Изменить отметку: ' + student.name);
    button.addEventListener('click', () => correction(lesson, student));
    row.insertCell().append(button);
  }
  container.replaceChildren(table);
}

function clearQr() {
  if (qr) URL.revokeObjectURL(qr.image);
  qr = null;
  $('qr-image').hidden = true;
  $('qr-image').removeAttribute('src');
  $('qr-seconds').textContent = '…';
  $('qr-address').hidden = true;
}

async function refreshQr() {
  const id = currentId;
  if (!id || tab !== 'lessons' || $('dashboard').hidden) return;
  const remaining = qr ? qr.expiresAt - performance.now() : 0;
  $('qr-seconds').textContent = remaining > 0 ? Math.ceil(remaining / 1000) + ' с' : '…';
  if (remaining > 0 || qrLoading) return;
  clearQr();
  qrLoading = true;
  try {
    const code = await api('lessons/' + id + '/qr');
    if (currentId !== id || $('dashboard').hidden) return;
    const image = URL.createObjectURL(new Blob([code.svg], { type: 'image/svg+xml' }));
    qr = { image, expiresAt: performance.now() + code.validUntil - code.serverTime };
    $('qr-image').src = image;
    $('qr-image').hidden = false;
    $('qr-address').textContent = 'Адрес для телефона ' + new URL(code.url).origin;
    $('qr-address').hidden = false;
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    qrLoading = false;
  }
}

async function refresh() {
  if ($('dashboard').hidden) return;
  if (tab === 'lessons' && currentId) {
    const id = currentId;
    const { lesson, roster } = await api('lessons/' + id);
    if (currentId !== id || tab !== 'lessons') return;
    if (lesson.closed_at !== null) return dashboard();
    $('live-subject').textContent = lesson.subject;
    const meta = [lesson.group_name, lesson.room_name, time.format(lesson.started_at)];
    $('live-meta').textContent = meta.join(' · ');
    const marked = roster.filter((person) => person.status === 'present' || person.status === 'late').length;
    $('live-count').textContent = marked + ' / ' + roster.length + ' отмечено';
    const fingerprint = JSON.stringify([lesson.id, roster]);
    if (fingerprint !== lastLiveRoster) {
      lastLiveRoster = fingerprint;
      renderRoster($('live-roster'), lesson, roster);
    }
    await refreshQr();
  }
}

async function journal() {
  const id = $('journal-lesson').value;
  if (!id) return;
  const [{ lesson, roster }, audit] = await Promise.all([
    api('lessons/' + id), api('lessons/' + id + '/audit'),
  ]);
  if ($('journal-lesson').value !== id) return;
  renderRoster($('journal-roster'), lesson, roster);
  if (!audit.length) {
    $('journal-audit').replaceChildren(node('p', 'Изменений пока нет.', 'muted'));
    return;
  }
  const { table, body } = tableWithHeaders(['Время', 'Студент', 'Статус', 'Причина']);
  for (const entry of audit) {
    const row = body.insertRow();
    const change = entry.before_status ? labels[entry.before_status] + ' → ' + labels[entry.after_status] : labels[entry.after_status];
    row.insertCell().textContent = dateTime.format(entry.created_at);
    row.insertCell().textContent = entry.student;
    row.insertCell().textContent = change;
    const reason = row.insertCell();
    reason.textContent = entry.reason;
    reason.append(node('small', entry.actor, 'table-meta'));
  }
  $('journal-audit').replaceChildren(table);
}

function showError(error) {
  showNotice(error.message, true);
}

function updateReportSubjects() {
  const groupId = Number($('report-group').value);
  const subjects = [...new Set(lessons.filter((lesson) => !groupId || lesson.group_id === groupId).map((lesson) => lesson.subject))];
  subjects.sort((first, second) => first.localeCompare(second, 'ru'));
  const options = [{ id: '', name: 'Все предметы' }, ...subjects.map((subject) => ({ id: subject, name: subject }))];
  fillOptions($('report-subject'), options, (subject) => subject.name);
}

async function switchTab(next) {
  tab = next;
  $('lessons-tab').setAttribute('aria-pressed', String(tab === 'lessons'));
  $('journal-tab').setAttribute('aria-pressed', String(tab === 'journal'));
  $('lesson-page').hidden = tab !== 'lessons';
  $('journal').hidden = tab !== 'journal';
  showNotice('');
  if (tab === 'journal') await journal();
  else await refresh();
}

function startTimers() {
  clearInterval(refreshTimer);
  clearInterval(qrTimer);
  refreshTimer = setInterval(() => refresh().catch(showError), 1800);
  qrTimer = setInterval(() => refreshQr(), 250);
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  $('login-error').textContent = '';
  try {
    await api('sign-in', { pin: $('pin').value });
    $('login-form').reset();
    await dashboard();
    await switchTab('lessons');
    startTimers();
  } catch (error) {
    $('login-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('sign-out').addEventListener('click', () => api('sign-out', {}).then(showSignIn).catch(showError));
$('lessons-tab').addEventListener('click', () => switchTab('lessons').catch(showError));
$('journal-tab').addEventListener('click', () => switchTab('journal').catch(showError));
$('journal-lesson').addEventListener('change', () => journal().catch(showError));
$('report-group').addEventListener('change', updateReportSubjects);
$('active-lesson').addEventListener('change', () => {
  currentId = Number($('active-lesson').value);
  clearQr();
  refresh().catch(showError);
});

$('lesson-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  showNotice('');
  try {
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const lesson = await api('lessons', {
      subject: data.subject,
      roomId: Number(data.roomId),
      groupId: Number(data.groupId),
      lateMinutes: Number(data.lateMinutes),
    });
    currentId = lesson.id;
    $('subject').value = '';
    await dashboard();
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
});

$('finish').addEventListener('click', async () => {
  const id = currentId;
  $('finish').disabled = true;
  try {
    await api('lessons/' + id + '/finish', {});
    await dashboard();
    $('journal-lesson').value = id;
    await switchTab('journal');
    showNotice('Занятие завершено. Отметки сохранены в журнале.');
  } catch (error) {
    showError(error);
  } finally {
    $('finish').disabled = false;
  }
});

$('cancel-correction').addEventListener('click', () => $('correction').close());
$('correction-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  $('correction-error').textContent = '';
  try {
    const { lessonId, studentId } = correctionTarget;
    await api('lessons/' + lessonId + '/correct', { studentId, status: $('status').value, reason: $('reason').value });
    $('correction').close();
    if (tab === 'journal') await journal();
    else await refresh();
    showNotice('Изменение сохранено.');
  } catch (error) {
    $('correction-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

dashboard().then(startTimers).catch((error) => {
  if (!$('sign-in').hidden && error.message !== 'Войдите как преподаватель.') {
    $('login-error').textContent = error.message;
  }
});
