import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const statusLabels = {
  present: 'Присутствует',
  late: 'Опоздал',
  absent: 'Отсутствует',
};

const groups = JSON.parse(readFileSync(new URL('../fixtures/demo-roster.json', import.meta.url), 'utf8'));

export function newStore(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS rooms (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS students (
      id INTEGER PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id),
      name TEXT NOT NULL,
      student_number TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lessons (
      id INTEGER PRIMARY KEY,
      subject TEXT NOT NULL,
      room_id INTEGER NOT NULL REFERENCES rooms(id),
      group_id INTEGER NOT NULL REFERENCES groups(id),
      owner TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      late_after INTEGER NOT NULL,
      closed_at INTEGER,
      require_beacon INTEGER NOT NULL DEFAULT 0 CHECK(require_beacon IN (0, 1))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_room ON lessons(room_id) WHERE closed_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS active_group ON lessons(group_id) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS lesson_report_subject ON lessons(owner, group_id, subject, started_at);
    DROP INDEX IF EXISTS lesson_report_dates;
    CREATE TABLE IF NOT EXISTS attendance (
      lesson_id INTEGER NOT NULL REFERENCES lessons(id),
      student_id INTEGER NOT NULL REFERENCES students(id),
      status TEXT NOT NULL CHECK(status IN ('present', 'late', 'absent')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (lesson_id, student_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_devices (
      lesson_id INTEGER NOT NULL,
      device_key TEXT NOT NULL,
      student_id INTEGER NOT NULL,
      PRIMARY KEY (lesson_id, device_key),
      FOREIGN KEY (lesson_id, student_id) REFERENCES attendance(lesson_id, student_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_audit (
      id INTEGER PRIMARY KEY,
      lesson_id INTEGER NOT NULL REFERENCES lessons(id),
      student_id INTEGER NOT NULL REFERENCES students(id),
      before_status TEXT,
      after_status TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);

  if (!db.prepare('PRAGMA table_info(lessons)').all().some((column) => column.name === 'require_beacon')) {
    db.exec('ALTER TABLE lessons ADD COLUMN require_beacon INTEGER NOT NULL DEFAULT 0 CHECK(require_beacon IN (0, 1))');
  }
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    const columns = db.prepare('PRAGMA table_info(attendance)').all();
    if (columns.some(({ name }) => name === 'method')) db.exec('ALTER TABLE attendance DROP COLUMN method');
    if (columns.some(({ name }) => name === 'ble_rssi')) db.exec('ALTER TABLE attendance DROP COLUMN ble_rssi');
    const addRoom = db.prepare('INSERT OR IGNORE INTO rooms VALUES (?, ?)');
    addRoom.run(1, 'Аудитория 201');
    addRoom.run(2, 'Аудитория 205');
    const saveGroup = db.prepare(`
      INSERT INTO groups (id, name) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name WHERE groups.name <> excluded.name
    `);
    const studentColumns = db.prepare('PRAGMA table_info(students)').all();
    if (!studentColumns.some(({ name }) => name === 'student_number')) {
      db.exec("ALTER TABLE students ADD COLUMN student_number TEXT NOT NULL DEFAULT ''");
    }
    const saveStudent = db.prepare(`
      INSERT INTO students (id, group_id, name, student_number) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET student_number = excluded.student_number
      WHERE students.student_number = ''
    `);
    for (const { id, name, students } of groups) {
      saveGroup.run(id, name);
      for (const { id: studentId, name: fullName, number } of students) {
        saveStudent.run(studentId, id, fullName, number);
      }
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS students_number ON students(student_number)');
  });

  const lessonSelect = `
    SELECT l.*, g.name AS group_name, r.name AS room_name
    FROM lessons l JOIN groups g ON l.group_id = g.id JOIN rooms r ON l.room_id = r.id
  `;
  const lesson = db.prepare(lessonSelect + ' WHERE l.id = ?');
  const roster = db.prepare(`
    SELECT s.id, s.name, s.student_number, a.status, a.updated_at
    FROM students s
    LEFT JOIN attendance a ON a.lesson_id = ? AND a.student_id = s.id
    WHERE s.group_id = ? ORDER BY s.id
  `);
  const reportAttendance = db.prepare(`
    SELECT l.id AS lesson_id, l.started_at, l.closed_at, l.group_id, l.subject, g.name AS group_name,
           s.id AS student_id, s.name, a.status
    FROM lessons l
    JOIN groups g ON g.id = l.group_id
    JOIN students s ON s.group_id = l.group_id
    LEFT JOIN attendance a ON a.lesson_id = l.id AND a.student_id = s.id
    WHERE l.owner = $owner AND ($groupId IS NULL OR l.group_id = $groupId)
      AND ($subject IS NULL OR l.subject = $subject)
    ORDER BY l.group_id, l.subject COLLATE NOCASE, l.subject, l.started_at, l.id, s.id
  `);
  const student = db.prepare('SELECT id, name FROM students WHERE id = ? AND group_id = ?');
  const studentByNumber = db.prepare('SELECT id, name, group_id FROM students WHERE student_number = ?');
  const current = db.prepare('SELECT status, updated_at FROM attendance WHERE lesson_id = ? AND student_id = ?');
  const update = db.prepare(`
    INSERT INTO attendance (lesson_id, student_id, status, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(lesson_id, student_id) DO UPDATE SET
      status = excluded.status, updated_at = excluded.updated_at
  `);
  const audit = db.prepare('INSERT INTO attendance_audit VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)');
  const deviceMark = db.prepare('SELECT student_id FROM attendance_devices WHERE lesson_id = ? AND device_key = ?');
  const saveDevice = db.prepare('INSERT INTO attendance_devices (lesson_id, device_key, student_id) VALUES (?, ?, ?)');

  return {
    close: () => db.close(),
    groups: () => db.prepare('SELECT * FROM groups ORDER BY id').all(),
    rooms: () => db.prepare('SELECT * FROM rooms ORDER BY id').all(),
    lesson: (id) => lesson.get(id),
    lessons: (owner) => db.prepare(lessonSelect + ' WHERE l.owner = ? ORDER BY l.id DESC').all(owner),
    roster: (session) => roster.all(session.id, session.group_id),
    attendanceForReport: (owner, groupId, subject) => reportAttendance.all({ owner, groupId, subject }),
    audit: (session) => db.prepare(`
      SELECT a.before_status, a.after_status, a.actor,
             CASE WHEN a.actor = 'Преподаватель' THEN a.reason ELSE 'Отметка принята' END AS reason,
             a.created_at, s.name AS student
      FROM attendance_audit a JOIN students s ON a.student_id = s.id
      WHERE a.lesson_id = ? ORDER BY a.id DESC
    `).all(session.id),
    start({ subject, roomId, groupId, owner, lateMinutes, now }) {
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM rooms WHERE id = ?').get(roomId) ||
            !db.prepare('SELECT 1 FROM groups WHERE id = ?').get(groupId)) return { invalid: true };
        if (db.prepare('SELECT 1 FROM lessons WHERE closed_at IS NULL AND (room_id = ? OR group_id = ?)').get(roomId, groupId)) {
          return { busy: true };
        }
        const { lastInsertRowid } = db.prepare(`
          INSERT INTO lessons(subject, room_id, group_id, owner, started_at, late_after, require_beacon)
          VALUES (?, ?, ?, ?, ?, ?, 1)
        `).run(subject, roomId, groupId, owner, now, now + lateMinutes * 60_000);
        return { lesson: lesson.get(lastInsertRowid) };
      });
    },
    finish(session, now) {
      db.prepare('UPDATE lessons SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now, session.id);
      return lesson.get(session.id);
    },
    mark({ session, studentNumber, deviceKey, now }) {
      return transaction(() => {
        const active = lesson.get(session.id);
        if (active.closed_at !== null) return { closed: true };
        const person = studentByNumber.get(studentNumber) ?? studentByNumber.get(studentNumber.toLowerCase());
        if (!person || person.group_id !== active.group_id) return { invalid: true };
        const studentId = person.id;
        const existingDevice = deviceMark.get(active.id, deviceKey);
        if (existingDevice && existingDevice.student_id !== studentId) return { deviceAlreadyUsed: true };
        const previous = current.get(session.id, studentId);
        if (previous) return { ...previous, student: person, already: true };
        const status = now >= active.late_after ? 'late' : 'present';
        update.run(session.id, studentId, status, now);
        saveDevice.run(session.id, deviceKey, studentId);
        audit.run(session.id, studentId, null, status, person.name, 'Отметка принята', now);
        return { status, updated_at: now, student: person };
      });
    },
    correct({ session, studentId, status, reason, now }) {
      return transaction(() => {
        if (!student.get(studentId, session.group_id)) return { invalid: true };
        const previous = current.get(session.id, studentId);
        update.run(session.id, studentId, status, now);
        audit.run(session.id, studentId, previous?.status ?? null, status, 'Преподаватель', reason, now);
        return { ok: true };
      });
    },
  };
}
