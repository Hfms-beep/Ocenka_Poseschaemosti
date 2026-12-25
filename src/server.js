import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { qrSvg } from './qr.js';
import { attendanceWorkbook } from './attendance-workbook.js';
import { newStore, statusLabels } from './store.js';
import { beaconRoomId, matchesRoomBeacon, roomBeacon } from './beacon.js';

const QR_INTERVAL = 30_000;
const BLUETOOTH_WINDOW = 45_000;
const SESSION_AGE = 8 * 60 * 60 * 1000;
const teacher = 'demo-teacher';
const apkFile = new URL('../android/build/attendance-mvp.apk', import.meta.url);
const apkDownloads = new Map([
  ['/android.apk', apkFile],
  ['/beacon-scan.apk', new URL('../android/build/beacon-scan.apk', import.meta.url)],
]);
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/student', ['student.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
].map(([route, [name, type]]) => [route, [readFileSync(new URL('../public/' + name, import.meta.url)), type]]));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assert(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request) {
  assert(request.headers['content-type']?.split(';')[0] === 'application/json', 415, 'Ожидается JSON.');
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    assert(length <= 8192, 413, 'Запрос слишком большой.');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert(data && typeof data === 'object' && !Array.isArray(data), 400, 'Ожидается объект JSON.');
    return data;
  } catch {
    throw new HttpError(400, 'Некорректный запрос.');
  }
}

export function attendanceServer({ database, pin, origin, now = Date.now }) {
  const store = newStore(database);
  const secret = randomBytes(32);
  const signIn = new Map();
  const attempts = new Map();
  const pinHash = createHash('sha256').update(pin).digest();

  function sign(payload) {
    const mac = createHmac('sha256', secret).update(payload).digest().subarray(0, 16);
    return payload + '.' + mac.toString('base64url');
  }

  function pass(id, slot) {
    return sign(id.toString(36) + '.' + slot.toString(36));
  }

  function windowFor(lesson, at) {
    const slot = Math.max(0, Math.floor((at - lesson.started_at) / QR_INTERVAL));
    return { slot, validUntil: lesson.started_at + (slot + 1) * QR_INTERVAL };
  }

  function openPass(code, at) {
    const match = /^(b\.)?([a-z0-9]{1,10})\.([a-z0-9]{1,10})\.([\w-]{22})$/.exec(code);
    assert(match, 400, 'Код не распознан. Отсканируйте QR на экране преподавателя.');
    const native = Boolean(match[1]);
    const id = Number.parseInt(match[2], 36);
    const value = Number.parseInt(match[3], 36);
    const expected = sign(code.slice(0, code.lastIndexOf('.')));
    assert(timingSafeEqual(Buffer.from(expected), Buffer.from(code)),
      403, 'Этот QR недействителен. Отсканируйте новый код.');
    const lesson = store.lesson(id);
    assert(lesson && lesson.closed_at === null, 410, 'Преподаватель завершил занятие.');
    if (native) {
      assert(at < value, 410, 'Время на проверку маячка истекло. Отсканируйте QR ещё раз.');
      return { lesson, native, validUntil: value };
    }
    const window = windowFor(lesson, at);
    assert(value === window.slot, 410, 'Срок действия QR истёк. Отсканируйте новый код.');
    return { lesson, native, validUntil: window.validUntil };
  }

  function teacherSession(request, at) {
    const cookie = request.headers.cookie?.match(/(?:^|; *)teacher=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!cookie) return null;
    const expiry = signIn.get(cookie);
    if (expiry > at) return cookie;
    signIn.delete(cookie);
    return null;
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const { method } = request;
    assert(request.url?.startsWith('/') && !request.url.startsWith('//'), 400, 'Неверный адрес.');
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    const at = now();
    assert(method === 'GET' || method === 'POST', 405, 'Метод не поддерживается.');
    if (method === 'POST' && request.headers.origin) {
      const { host, origin: caller } = request.headers;
      assert(caller === 'http://' + host || caller === 'https://' + host, 403, 'Откройте страницу на сервере посещаемости.');
    }

    const checkIn = /^\/api\/check-in\/([^/]+)$/.exec(pathname);
    if (checkIn) {
      const input = method === 'POST' ? await body(request) : null;
      const time = now();
      const { lesson, native, validUntil } = openPass(checkIn[1], time);
      assert(lesson.room_id === beaconRoomId, 403, 'В этой аудитории не настроен маячок.');
      if (method === 'GET') {
        const bluetoothCode = native ? null
          : sign('b.' + lesson.id.toString(36) + '.' + (time + BLUETOOTH_WINDOW).toString(36));
        return json(response, 200, {
          lessonId: lesson.id,
          subject: lesson.subject,
          group: lesson.group_name,
          room: lesson.room_name,
          beacon: roomBeacon,
          bluetoothCode,
          apkAvailable: existsSync(apkFile),
          validUntil,
          serverTime: time,
        });
      }
      const studentNumber = typeof input.studentNumber === 'string' ? input.studentNumber.trim() : '';
      assert(studentNumber, 400, 'Введите идентификатор студента в актуальной версии приложения.');
      assert(typeof input.deviceKey === 'string' && /^[a-f0-9]{64}$/.test(input.deviceKey), 400,
        'Откройте свежий QR в актуальной версии приложения «Отметка КГУ».');
      assert(matchesRoomBeacon(input.beacon), 403, 'Для отметки нужен сигнал маячка аудитории.');
      const result = store.mark({
        session: lesson, studentNumber, deviceKey: input.deviceKey, now: time,
      });
      assert(!result.closed, 410, 'Преподаватель завершил занятие.');
      assert(!result.invalid, 403, 'Студент с таким идентификатором не найден в группе этого занятия.');
      assert(!result.deviceAlreadyUsed, 409, 'С этого телефона уже отметились на этой паре.');
      return json(response, 200, result);
    }

    if (method === 'GET' && (assets.has(pathname) || /^\/m\/[\w.-]+$/.test(pathname))) {
      const [asset, type] = assets.get(pathname) ?? assets.get('/student');
      response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return response.end(asset);
    }
    if (method === 'GET' && apkDownloads.has(pathname)) {
      const file = apkDownloads.get(pathname);
      assert(existsSync(file), 404, 'APK ещё не собран.');
      const filename = file.pathname.split('/').at(-1);
      response.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': 'attachment; filename="' + filename + '"',
      });
      return response.end(readFileSync(file));
    }
    if (pathname === '/favicon.ico' && method === 'GET') {
      response.writeHead(204);
      return response.end();
    }

    if (method === 'POST' && pathname === '/api/sign-in') {
      const { pin: inputPin } = await body(request);
      const ip = request.socket.remoteAddress;
      for (const [address, entry] of attempts) {
        if (entry.until <= at) attempts.delete(address);
      }
      const entry = attempts.get(ip) ?? { count: 0, until: at + 60_000 };
      assert(entry.count < 6, 429, 'Слишком много попыток. Попробуйте через минуту.');
      const hash = createHash('sha256').update(String(inputPin ?? '')).digest();
      if (!timingSafeEqual(hash, pinHash)) {
        entry.count++;
        attempts.set(ip, entry);
        throw new HttpError(401, 'Неверный код доступа.');
      }
      attempts.delete(ip);
      for (const [session, expiry] of signIn) {
        if (expiry <= at) signIn.delete(session);
      }
      const token = randomBytes(32).toString('hex');
      signIn.set(token, at + SESSION_AGE);
      response.setHeader('Set-Cookie', 'teacher=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800' +
        (request.headers.origin?.startsWith('https:') ? '; Secure' : ''));
      return json(response, 200, { ok: true });
    }

    assert(pathname.startsWith('/api/'), 404, 'Страница не найдена.');
    const token = teacherSession(request, at);
    assert(token, 401, 'Войдите как преподаватель.');

    if (method === 'GET' && pathname === '/api/dashboard') {
      const rooms = store.rooms().map((room) => ({ ...room, beaconConfigured: room.id === beaconRoomId }));
      return json(response, 200, { groups: store.groups(), rooms, lessons: store.lessons(teacher) });
    }
    if (method === 'GET' && pathname === '/api/attendance.xlsx') {
      const groupCode = searchParams.get('groupId')?.trim() ?? '';
      const groupId = groupCode ? Number(groupCode) : null;
      const subject = searchParams.get('subject')?.trim() || null;
      assert(groupId === null || (Number.isSafeInteger(groupId) && groupId > 0), 400, 'Выберите группу из списка.');
      assert(subject === null || (subject.length >= 2 && subject.length <= 100), 400, 'Выберите предмет из списка.');
      const entries = store.attendanceForReport(teacher, groupId, subject);
      assert(entries.length, 404, 'По выбранным группе и предмету занятий пока нет.');
      const file = attendanceWorkbook(entries);
      response.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="attendance.xlsx"',
      });
      return response.end(file);
    }
    if (method === 'POST' && pathname === '/api/sign-out') {
      signIn.delete(token);
      response.setHeader('Set-Cookie', 'teacher=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
      return json(response, 200, { ok: true });
    }
    if (method === 'POST' && pathname === '/api/lessons') {
      const data = await body(request);
      const subject = typeof data.subject === 'string' ? data.subject.trim() : '';
      assert(subject.length >= 2 && subject.length <= 100, 400, 'Укажите дисциплину (от 2 до 100 символов).');
      assert(Number.isSafeInteger(data.roomId) && Number.isSafeInteger(data.groupId), 400, 'Выберите аудиторию и группу.');
      assert(Number.isSafeInteger(data.lateMinutes) && data.lateMinutes >= 1 && data.lateMinutes <= 90, 400, 'Укажите, через сколько минут начинается опоздание.');
      assert(data.roomId === beaconRoomId, 400, 'Выберите аудиторию с настроенным маячком.');
      const result = store.start({ ...data, subject, owner: teacher, now: now() });
      assert(!result.invalid, 404, 'Аудитория или группа не найдена.');
      assert(!result.busy, 409, 'В этой аудитории или у этой группы уже идёт занятие.');
      return json(response, 201, result.lesson);
    }

    const lessonRoute = /^\/api\/lessons\/(\d+)(?:\/(qr|finish|correct|audit))?$/.exec(pathname);
    assert(lessonRoute, 404, 'Действие не найдено.');
    const session = store.lesson(Number(lessonRoute[1]));
    assert(session?.owner === teacher, 404, 'Занятие не найдено.');
    const action = lessonRoute[2];
    if (method === 'GET' && !action) return json(response, 200, { lesson: session, roster: store.roster(session) });
    if (method === 'GET' && action === 'qr') {
      assert(session.closed_at === null, 410, 'Занятие завершено.');
      assert(session.room_id === beaconRoomId, 403, 'В этой аудитории не настроен маячок.');
      const { slot, validUntil } = windowFor(session, at);
      const localAddress = request.socket.localAddress;
      const localHost = localAddress + ':' + request.socket.localPort;
      const panelOnLan = request.headers.host === localHost
        && Object.values(networkInterfaces()).flat().some((address) =>
          address.family === 'IPv4' && !address.internal && address.address === localAddress);
      const qrOrigin = panelOnLan ? 'http://' + localHost : origin();
      const url = qrOrigin + '/m/' + pass(session.id, slot);
      return json(response, 200, { url, svg: qrSvg(url), validUntil, serverTime: at });
    }
    if (method === 'POST' && action === 'finish') return json(response, 200, store.finish(session, now()));
    if (method === 'POST' && action === 'correct') {
      const { studentId, status, reason = '' } = await body(request);
      assert(Number.isSafeInteger(studentId) && Object.hasOwn(statusLabels, status), 400, 'Выберите студента и статус.');
      assert(typeof reason === 'string' && reason.length <= 250, 400, 'Причина должна содержать не более 250 символов.');
      const result = store.correct({ session, studentId, status, reason: reason.trim(), now: now() });
      assert(!result.invalid, 404, 'Студент не входит в группу.');
      return json(response, 200, result);
    }
    if (method === 'GET' && action === 'audit') return json(response, 200, store.audit(session));
    throw new HttpError(405, 'Действие не поддерживается.');
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent || response.destroyed) return response.destroy();
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      console.error(error);
      return json(response, 500, { error: 'Ошибка сервера. Попробуйте ещё раз.' });
    });
  });
  server.on('close', () => store.close());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const lan = process.argv.includes('--lan');
  const port = Number(process.env.PORT ?? 3000);
  const pin = process.env.ATTENDANCE_TEACHER_PIN ?? String(randomInt(100000, 1000000));
  const ipv4 = Object.values(networkInterfaces()).flat().find((address) => address.family === 'IPv4' && !address.internal)?.address;
  const database = process.env.ATTENDANCE_DB ?? fileURLToPath(new URL('../data/attendance.db', import.meta.url));
  let publicOrigin;
  const server = attendanceServer({ database, pin, origin: () => publicOrigin });
  server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
    const boundPort = server.address().port;
    publicOrigin = process.env.ATTENDANCE_URL?.replace(/\/$/, '') ??
      'http://' + (lan && ipv4 ? ipv4 : '127.0.0.1') + ':' + boundPort;
    if (!/^https?:\/\/[^/]+$/.test(publicOrigin) || Buffer.byteLength(publicOrigin) > 60) {
      console.error('ATTENDANCE_URL должен быть корневым URL длиной до 60 байт.');
      server.close(() => { process.exitCode = 1; });
      return;
    }
    console.log('Панель: http://127.0.0.1:' + boundPort);
    if (lan) {
      console.log('Адрес для телефонов: ' + publicOrigin);
      console.log('Проверка с телефона: ' + publicOrigin + '/student');
    }
    if (!process.env.ATTENDANCE_TEACHER_PIN) console.log('Код доступа преподавателя: ' + pin);
  });
}
