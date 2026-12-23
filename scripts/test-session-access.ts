import 'dotenv/config'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import jwt from 'jsonwebtoken'
import pg from 'pg'
import { openMediaBrowser } from './test-media-browser.js'

const [audioFile, videoFile, browserExecutable] = process.argv.slice(2)
if (!audioFile || !videoFile) throw new Error('Pass paths to existing test audio (.wav) and video (.webm or .mp4) files.')
const videoMime = ({ '.webm': 'video/webm', '.mp4': 'video/mp4' } as Record<string, string>)[path.extname(videoFile).toLowerCase()]
assert.ok(path.extname(audioFile).toLowerCase() === '.wav' && videoMime, 'Unsupported fixture extension.')
const audio = new File([await readFile(audioFile)], path.basename(audioFile), { type: 'audio/wav' })
const video = new File([await readFile(videoFile)], path.basename(videoFile), { type: videoMime })
const captions = new File(['WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nTest media\n'], 'test.vtt', { type: 'text/vtt' })

const adminUrl = new URL(process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(adminUrl.hostname)) throw new Error('Use a local PostgreSQL server for this test.')
adminUrl.search = ''
adminUrl.pathname = '/postgres'
const databaseName = `scisense_access_test_${process.pid}_${Date.now()}`
const testUrl = new URL(adminUrl)
testUrl.pathname = `/${databaseName}`
const admin = new pg.Pool({ connectionString: adminUrl.toString() })
const testDb = new pg.Pool({ connectionString: testUrl.toString() })
const mediaRoot = await mkdtemp(path.join(tmpdir(), 'scisense-access-'))
const secret = 'local-session-access-test-secret-longer-than-32'
let server: ChildProcess | undefined
let browser: Awaited<ReturnType<typeof openMediaBrowser>> | undefined
let created = false

try {
  await admin.query(`create database "${databaseName}"`)
  created = true
  for (const file of ['database/001_initial.sql', 'database/002_scisense.sql', 'database/003_assessment_versions.sql']) {
    await testDb.query(await readFile(file, 'utf8'))
  }

  const { rows: [teacher] } = await testDb.query(`insert into users(email,password_hash,full_name,role,teacher_authorized)
    values('session-teacher@example.invalid','fixture','Session Teacher','teacher',true) returning id`)
  const teacherCookie = `agham_session=${jwt.sign({ sub: teacher.id, role: 'teacher' }, secret)}`
  const { rows: [version] } = await testDb.query(`insert into content_versions(source_name,source_file,source_version,status)
    values('Session access fixtures','fixture.json','access-1','published') returning id`)
  const { rows: sessions } = await testDb.query('select id from learning_sessions order by session_number limit 3')

  async function addAssessment(kind: 'pretest' | 'session', sessionId: string | null, count: number) {
    const { rows: [item] } = await testDb.query(`insert into assessments(kind,session_id,title,content_version_id)
      values($1,$2,'Access test',$3) returning id`, [kind, sessionId, version.id])
    const { rows: questions } = await testDb.query(`insert into assessment_questions(assessment_id,position,prompt,options,correct_option,source_locator)
      select $1,n,'Question ' || n,'["A","B","C","D"]',0,'Session access fixture'
      from generate_series(1,$2) n returning id`, [item.id, count])
    return { id: item.id, answers: questions.map(question => ({ questionId: question.id, selectedOption: 1 })) }
  }

  const pretest = await addAssessment('pretest', null, 30)
  const firstQuiz = await addAssessment('session', sessions[0].id, 5)
  const secondQuiz = await addAssessment('session', sessions[1].id, 5)
  const { rows: parts } = await testDb.query(`insert into lesson_parts(session_id,mode,part_number,title,body,source_locator)
    values($1,'A',1,'Read','Official story fixture','fixture'),($1,'B',1,'Listen','Audio production outline','fixture'),
      ($1,'C',1,'Watch','Video production outline','fixture'),($2,'A',1,'Read again','Second story','fixture'),
      ($1,'B',2,'Listen again','Second audio production outline','fixture')
    returning id,mode,part_number`, [sessions[0].id, sessions[1].id])
  const { rows: [check] } = await testDb.query(`insert into story_checks(session_id,position,prompt,source_locator)
    values($1,1,'Explain the story.','fixture') returning id`, [sessions[0].id])

  const probe = createServer()
  await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  await new Promise<void>(resolve => probe.close(() => resolve()))
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, DATABASE_URL: testUrl.toString(), DATABASE_SSL: 'false', JWT_SECRET: secret, MEDIA_ROOT: mediaRoot, PORT: String(address.port), NODE_ENV: browserExecutable ? 'production' : 'development' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let logs = ''
  server.stdout?.on('data', chunk => { logs += chunk })
  server.stderr?.on('data', chunk => { logs += chunk })
  let healthy = false
  for (let attempt = 0; attempt < 160 && server.exitCode === null; attempt++) {
    healthy = await fetch(`${base}/api/health`).then(response => response.ok).catch(() => false)
    if (healthy) break
    await setTimeout(50)
  }
  assert.ok(healthy, logs)

  async function api(route: string, cookie: string, status = 200, method = 'GET', body?: object) {
    const multipart = body instanceof FormData
    const response = await fetch(`${base}/api${route}`, {
      method, headers: { Cookie: cookie, ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}) },
      body: multipart ? body : body ? JSON.stringify(body) : undefined
    })
    const payload = await response.json()
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(payload)}`)
    return { payload, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
  }

  const dashboard = async (cookie: string) => (await api('/student/dashboard', cookie)).payload
  const detail = async (cookie: string, number = 1) => (await api(`/student/sessions/${number}`, cookie)).payload
  const submit = (cookie: string, assessment: typeof pretest, status = 200) => api(`/student/assessments/${assessment.id}/submit`, cookie, status, 'POST', { answers: assessment.answers })
  const complete = (cookie: string, partId: string, status = 200) => api(`/student/parts/${partId}/complete`, cookie, status, 'POST', { playbackSeconds: 1 })
  const progressSnapshot = async (studentId: string) => (await testDb.query(`select
    (select jsonb_agg(to_jsonb(p) order by p.lesson_part_id) from lesson_part_progress p where p.student_id=$1) as parts,
    (select jsonb_agg(to_jsonb(p) order by p.session_id) from session_progress p where p.student_id=$1) as sessions,
    (select jsonb_agg(to_jsonb(a) order by a.id) from assessment_attempts a where a.student_id=$1) as attempts,
    (select jsonb_agg(to_jsonb(a) order by a.id) from assessment_answers a join assessment_attempts t on t.id=a.attempt_id where t.student_id=$1) as answers`, [studentId])).rows[0]
  const replayCompletion = (cookie: string, partId: string, playbackSeconds: number) =>
    api(`/student/parts/${partId}/complete`, cookie, 200, 'POST', { playbackSeconds })

  await api('/teacher/sessions/1/publish', teacherCookie, 409, 'POST')
  for (const assessment of [firstQuiz, secondQuiz]) await api(`/teacher/assessments/${assessment.id}/publish`, teacherCookie, 200, 'POST')
  await api('/teacher/sessions/1/publish', teacherCookie, 200, 'POST')
  await api('/teacher/sessions/2/publish', teacherCookie, 200, 'POST')

  const students = new Map<string, string>()
  for (const mode of ['A', 'B', 'C']) {
    const student = await api('/auth/register', '', 201, 'POST', {
      email: `mode-${mode.toLowerCase()}@example.invalid`, fullName: `Mode ${mode} Student`, gradeLevel: 'Grade 10', section: 'Test', password: 'Regression-pass-2026'
    })
    const { cookie } = student
    students.set(mode, cookie)
    const unassigned = await dashboard(cookie)
    assert.equal(unassigned.profile.learning_mode, null)
    assert.match(unassigned.sessions[0].lockedReason, /assigned/)
    await api(`/student/assessments/${pretest.id}`, cookie, 409)
    await api('/student/sessions/1', cookie, 409)
    if (mode !== 'A') {
      await api(`/teacher/students/${student.payload.profile.id}/mode`, teacherCookie, 200, 'PATCH', { mode: 'A' })
      assert.equal((await dashboard(cookie)).profile.learning_mode, 'A')
    }
    await api(`/teacher/students/${student.payload.profile.id}/mode`, teacherCookie, 200, 'PATCH', { mode })
    if (mode === 'A') {
      const draft = await dashboard(cookie)
      assert.equal(draft.pretest, undefined)
      await api(`/student/assessments/${pretest.id}`, cookie, 409)
      await submit(cookie, pretest, 409)
      await api('/student/sessions/1', cookie, 403)
      await api(`/teacher/assessments/${pretest.id}/publish`, teacherCookie, 200, 'POST')
    }
    await testDb.query(`insert into assessment_attempts(student_id,assessment_id,official,submitted_at)
      values($1,$2,false,now())`, [student.payload.profile.id, pretest.id])
    const before = await dashboard(cookie)
    assert.equal(before.profile.learning_mode, mode)
    assert.equal(before.sessions.length, 8)
    assert.equal(before.sessions[0].status, 'published')
    assert.equal(before.sessions[0].accessStatus, 'locked')
    assert.match(before.sessions[0].lockedReason, /Pre-Test/)
    assert.equal((await api(`/student/assessments/${pretest.id}`, cookie)).payload.questions.length, 30)
    await api('/student/sessions/1', cookie, 403)
    const result = await submit(cookie, pretest)
    assert.equal(result.payload.score, 0)
    const after = await dashboard(cookie)
    assert.equal(after.sessions[0].lockedReason, null)
    assert.equal(after.sessions[0].accessStatus, mode === 'A' ? 'available' : 'content_unavailable')
    assert.match(after.sessions[1].lockedReason, /Session 1/)
    assert.match(after.sessions[2].lockedReason, /published/)
    await api('/student/sessions/2', cookie, 403)
    await api('/student/sessions/3', cookie, 409)
    const lesson = await detail(cookie)
    assert.equal(lesson.mode, mode)
    assert.equal(lesson.sessionCompleted, false)
    const ownPart = parts.find(part => part.mode === mode)
    const assignedParts = mode === 'B' ? [ownPart.id, parts[4].id] : [ownPart.id]
    assert.deepEqual(lesson.parts.map((part: { id: string }) => part.id), assignedParts)
    assert.equal(lesson.storyChecks.length, mode === 'A' ? 1 : 0)
    if (mode === 'A') {
      assert.equal(lesson.parts[0].body, 'Official story fixture')
      assert.equal(after.sessions[0].contentUnavailableReason, null)
    } else {
      assert.equal(lesson.parts[0].body, null)
      assert.match(after.sessions[0].contentUnavailableReason, mode === 'B' ? /audio/ : /video/)
      assert.equal(lesson.contentUnavailableReason, after.sessions[0].contentUnavailableReason)
      await complete(cookie, ownPart.id, 409)
      await api(`/student/story-checks/${check.id}`, cookie, 403, 'POST', { response: 'Outside assigned mode' })
      await complete(cookie, parts[0].id, 403)
    }
    await submit(cookie, firstQuiz, 409)
  }

  const upload = (file: File, route: string, status = 201) => {
    const form = new FormData()
    form.append('file', file)
    return api(route, teacherCookie, status, 'POST', form)
  }
  for (const [mode, file] of [['B', audio], ['C', video]] as const) {
    const cookie = students.get(mode)!
    const part = parts.find(part => part.mode === mode)
    const { payload: { asset } } = await upload(file, `/teacher/parts/${part.id}/media`)
    const { rows: [stored] } = await testDb.query('select storage_path from media_assets where id=$1', [asset.id])
    const mediaUrl = `${base}/media/${stored.storage_path}`
    assert.equal((await fetch(mediaUrl, { headers: { Cookie: cookie } })).status, 404)
    await complete(cookie, part.id, 409)
    if (mode === 'C') {
      await api(`/teacher/media/${asset.id}/publish`, teacherCookie, 409, 'POST')
      const unavailableVideo = await detail(cookie)
      assert.deepEqual(unavailableVideo.missingParts, [{ part_number: 1, title: 'Watch', reason: 'WebVTT captions are missing or unavailable.' }])
      await upload(captions, `/teacher/media/${asset.id}/caption`, 200)
    }
    await api(`/teacher/media/${asset.id}/publish`, teacherCookie, 200, 'POST')
    // Existing records can belong to a lesson part without the redundant session ID.
    await testDb.query('update media_assets set session_id=null where id=$1', [asset.id])
    const teacherMedia = (await api('/teacher/sessions/1/media', teacherCookie)).payload
    assert.equal(teacherMedia.parts.find((item: { asset_id: string }) => item.asset_id === asset.id).status, 'published')
    const lesson = await detail(cookie)
    assert.equal(lesson.parts[0].storage_path, stored.storage_path)
    await api(`/student/parts/${part.id}/complete`, cookie, 409, 'POST', { playbackSeconds: 0 })
    if (mode === 'B') {
      assert.match(lesson.contentUnavailableReason, /audio/)
      assert.equal(lesson.parts[1].available, false)
      assert.deepEqual(lesson.missingParts, [{ part_number: 2, title: 'Listen again', reason: 'Audio has not been uploaded.' }])
      const partial = (await dashboard(cookie)).sessions[0]
      assert.equal(partial.unlocked, true)
      assert.equal(partial.accessStatus, 'content_unavailable')
      assert.deepEqual(partial.missingParts, lesson.missingParts)
      await complete(cookie, part.id)
      await complete(cookie, parts[4].id, 409)
      await submit(cookie, firstQuiz, 409)
      await api('/student/sessions/2', cookie, 403)
    } else {
      assert.equal(lesson.contentUnavailableReason, null)
      assert.equal((await dashboard(cookie)).sessions[0].contentUnavailableReason, null)
    }
    const stream = await fetch(mediaUrl, { headers: { Cookie: cookie, Range: 'bytes=0-15' } })
    assert.equal(stream.status, 206)
    assert.equal(stream.headers.get('content-type'), file.type)
    assert.deepEqual(await stream.bytes(), new Uint8Array(await file.slice(0, 16).arrayBuffer()))
    assert.equal((await fetch(mediaUrl)).status, 401)
    assert.equal((await fetch(mediaUrl, { headers: { Cookie: students.get('A')! } })).status, 404)
    assert.equal((await fetch(mediaUrl, { headers: { Cookie: students.get(mode === 'B' ? 'C' : 'B')! } })).status, 404)
    const { rows: [beforePretest] } = await testDb.query(`insert into users(email,password_hash,full_name,role,grade_level,section,learning_mode)
      values($1,'fixture','Before Pretest','student','Grade 10','Test',$2) returning id`, [`before-${mode.toLowerCase()}@example.invalid`, mode])
    const beforePretestCookie = `agham_session=${jwt.sign({ sub: beforePretest.id, role: 'student' }, secret)}`
    assert.equal((await fetch(mediaUrl, { headers: { Cookie: beforePretestCookie } })).status, 404)
    await complete(beforePretestCookie, part.id, 403)
    if (mode === 'C') {
      const track = await fetch(`${base}/media/${lesson.parts[0].caption_path}`, { headers: { Cookie: cookie } })
      assert.equal(track.status, 200)
      assert.match(await track.text(), /^WEBVTT/)
      const captionFile = path.join(mediaRoot, lesson.parts[0].caption_path)
      const recordedCaptions = await readFile(captionFile)
      await unlink(captionFile)
      assert.deepEqual((await detail(cookie)).missingParts, [{ part_number: 1, title: 'Watch', reason: 'WebVTT captions are missing or unavailable.' }])
      await complete(cookie, part.id, 409)
      assert.equal((await fetch(mediaUrl, { headers: { Cookie: cookie } })).status, 404)
      await writeFile(captionFile, recordedCaptions)
    }
  }

  const secondAudio = await upload(audio, `/teacher/parts/${parts[4].id}/media`)
  await api(`/teacher/media/${secondAudio.payload.asset.id}/publish`, teacherCookie, 200, 'POST')
  assert.equal((await dashboard(students.get('B')!)).sessions[0].accessStatus, 'available')
  if (browserExecutable) {
    browser = await openMediaBrowser(browserExecutable, base)
    await browser.verifyPlayback(students.get('B')!, 'B', false)
    await browser.verifyPlayback(students.get('C')!, 'C', false)
  }
  await complete(students.get('B')!, parts[4].id)
  const readiness = (await api('/teacher/content-readiness', teacherCookie)).payload.sessions[0]
  assert.deepEqual([readiness.read_parts, readiness.audio_assets, readiness.video_assets], [1, 2, 1])
  for (const [mode, cookie] of students) {
    const ownPart = parts.find(part => part.mode === mode)
    await complete(cookie, ownPart.id)
    if (mode === 'A') {
      await submit(cookie, firstQuiz, 409)
      await api(`/student/story-checks/${check.id}`, cookie, 200, 'POST', { response: 'Story response' })
    } else {
      const studentId = (await dashboard(cookie)).profile.id
      const before = await progressSnapshot(studentId)
      await Promise.all([replayCompletion(cookie, ownPart.id, 3), replayCompletion(cookie, ownPart.id, 5)])
      assert.deepEqual(await progressSnapshot(studentId), before, 'Replaying a completed part must preserve learning progress before the assessment.')
      await api('/student/sessions/2', cookie, 403)
    }
    const assessment = await api(`/student/assessments/${firstQuiz.id}`, cookie)
    assert.equal(assessment.payload.questions.length, 5)
    assert.equal((await submit(cookie, firstQuiz)).payload.score, 0)
    const summary = await dashboard(cookie)
    await api(`/teacher/students/${summary.profile.id}/mode`, teacherCookie, 409, 'PATCH', { mode: mode === 'A' ? 'B' : 'A' })
    assert.equal(summary.sessions[0].progress_status, 'completed')
    assert.equal(summary.sessions[1].lockedReason, null)
    if (mode !== 'A') {
      const before = await progressSnapshot(summary.profile.id)
      const results = (await api('/student/results', cookie)).payload
      const review = await detail(cookie)
      assert.equal(review.sessionCompleted, true)
      if (browser && (mode === 'B' || mode === 'C')) await browser.verifyPlayback(cookie, mode, true)
      for (let replay = 0; replay < 3; replay++) {
        for (const part of review.parts) {
          assert.ok(part.completed_at)
          const url = `${base}/media/${part.storage_path}`
          const response = await fetch(url, { headers: { Cookie: cookie, Range: 'bytes=0-15' } })
          assert.equal(response.status, 206)
          assert.equal(response.headers.get('cache-control'), 'private, no-store')
          await response.arrayBuffer()
          await replayCompletion(cookie, part.id, 10 + replay)
        }
      }
      await submit(cookie, firstQuiz, 409)
      assert.deepEqual(await detail(cookie), review)
      assert.deepEqual((await api('/student/results', cookie)).payload, results)
      assert.deepEqual(await progressSnapshot(summary.profile.id), before, 'Review must preserve every original progress and assessment record.')
      assert.deepEqual(await dashboard(cookie), summary)

      await testDb.query("update media_assets set status='draft' where lesson_part_id=$1", [ownPart.id])
      const url = `${base}/media/${review.parts[0].storage_path}`
      assert.equal((await fetch(url, { headers: { Cookie: cookie } })).status, 404)
      await complete(cookie, ownPart.id, 409)
      await testDb.query("update media_assets set status='published' where lesson_part_id=$1", [ownPart.id])
      await testDb.query("update learning_sessions set status='draft' where id=$1", [sessions[0].id])
      await api('/student/sessions/1', cookie, 409)
      assert.equal((await fetch(url, { headers: { Cookie: cookie } })).status, 404)
      await complete(cookie, ownPart.id, 403)
      await testDb.query("update learning_sessions set status='published' where id=$1", [sessions[0].id])
      assert.deepEqual(await progressSnapshot(summary.profile.id), before)
    }
    const next = await detail(cookie, 2)
    assert.equal(next.parts.length, mode === 'A' ? 1 : 0)
    assert.equal(Boolean(next.contentUnavailableReason), mode !== 'A')
    await api('/student/sessions/3', cookie, 409)
  }

  const { rows: [storage] } = await testDb.query("select storage_path from media_assets where lesson_part_id=$1", [parts[1].id])
  await unlink(path.join(mediaRoot, storage.storage_path))
  const listener = students.get('B')!
  assert.match((await dashboard(listener)).sessions[0].contentUnavailableReason, /audio/)
  const missingAudio = await detail(listener)
  assert.equal(missingAudio.parts[0].storage_path, null)
  assert.deepEqual(missingAudio.missingParts, [{ part_number: 1, title: 'Listen', reason: 'Audio file is missing or unavailable.' }])
  assert.equal((await dashboard(listener)).sessions[0].progress_status, 'completed')
  const reader = students.get('A')!
  await complete(reader, parts[3].id)
  await testDb.query("update learning_sessions set status='draft' where id=$1", [sessions[1].id])
  await api('/student/sessions/2', reader, 409)
  await complete(reader, parts[3].id, 403)
  await api(`/student/assessments/${secondQuiz.id}`, reader, 409)
  await submit(reader, secondQuiz, 409)
  const thirdQuiz = await addAssessment('session', sessions[2].id, 5)
  const { rows: [audioOnlyPart] } = await testDb.query(`insert into lesson_parts(session_id,mode,part_number,title,body,source_locator)
    values($1,'B',1,'Audio-only session','Audio production outline','fixture') returning id`, [sessions[2].id])
  await api(`/teacher/assessments/${thirdQuiz.id}/publish`, teacherCookie, 200, 'POST')
  await api('/teacher/sessions/3/publish', teacherCookie, 409, 'POST')
  const uploaded = await upload(audio, `/teacher/parts/${audioOnlyPart.id}/media`)
  await api(`/teacher/media/${uploaded.payload.asset.id}/publish`, teacherCookie, 200, 'POST')
  await api('/teacher/sessions/3/publish', teacherCookie, 200, 'POST')
  const listenerDashboard = await dashboard(listener)
  assert.equal(listenerDashboard.sessions[2].status, 'published')
  assert.equal(listenerDashboard.sessions[2].contentUnavailableReason, null)
  assert.match(listenerDashboard.sessions[2].lockedReason, /Session 2/)
  const { rows: [lockedMedia] } = await testDb.query('select storage_path from media_assets where lesson_part_id=$1', [audioOnlyPart.id])
  assert.equal((await fetch(`${base}/media/${lockedMedia.storage_path}`, { headers: { Cookie: listener } })).status, 404)
  await complete(listener, audioOnlyPart.id, 403)
  console.log('Session access and unlimited replay passed for Mode A, Mode B, and Mode C using isolated accounts and test recordings.')
} finally {
  await browser?.close()
  if (server?.exitCode === null) server.kill()
  await testDb.end()
  if (created) await admin.query(`drop database "${databaseName}" with (force)`)
  await admin.end()
  for (const name of await readdir(mediaRoot)) await unlink(path.join(mediaRoot, name))
  await rmdir(mediaRoot)
}
